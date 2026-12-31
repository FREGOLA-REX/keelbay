/**
 * Wave 25 -> release-candidate Surgical 2-Module Hardening Regression Suite (5/5 W25 findings, strictly typed):
 * - W25-DEFECT-01 [LIVE P1] (`work-revision.ts`): Non-user coordinator cannot transition `completionPolicy`
 *   from `"delivery"` to `"legacy"` (`403 completion_policy_downgrade`), preventing live escalation bypass
 *   from `delivery -> owner_acceptance` into proxy-accept when adding `effect: "external"` steps.
 * - W25-DEFECT-02 [LIVE P1] (`adjudication.ts`): `recordDisagreements` rejects empty `sources: []` whenever
 *   originals exist (`disagreement_sources_required`) and `submitRanking` rejects empty `required` (`required_originals_empty`),
 *   closing live `keelbay_blind_adjudicate` zero-read-receipt bypass.
 * - W25-DEFECT-03 [LIVE P2] (`adjudication.ts`): Duplicate or empty original IDs fail closed (`duplicate_original:<id>`,
 *   `invalid_original_id`) across all methods, and eagerly snapshotted originals resist post-creation mutation.
 * - W25-DEFECT-04 [P2] (`adjudication.ts`): Empty/whitespace explicit `orig.digest` fails closed cleanly
 *   (`invalid_original_digest:<id>`) instead of deadlocking `recordRead`.
 * - W25-DEFECT-05 [P2] (`work-revision.ts`): `prepareSteps` marks active attempts dirty whenever a rule switch,
 *   rule removal, or rule data/policy change alters `contractVersion` or `rule.module`, while preserving the
 *   `pendingContracts` fast-path for local same-rule revisions.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adjudicationDigest, createAdjudicationSession } from "./modules/adjudication.js";
import type { Host } from "./modules/host.js";
import type { Attempt, Rules, Step, StepSpec, Work } from "./modules/model.js";
import { prepareSteps, resolveCompletionPolicy } from "./modules/work-revision.js";
import { startServer } from "./server.js";

describe("W25 -> release-candidate surgical 2-module hardening (work-revision.ts + adjudication.ts)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootIsolatedDaemon(prefix: string) {
    const home = mkdtempSync(join(tmpdir(), prefix));
    const wd = mkdtempSync(join(tmpdir(), `${prefix}wd-`));
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    });

    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: false, native: () => [] });
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      runtime.modules.close();
      runtime.store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const ownerAuth = `Bearer ${readFileSync(join(home, "control", "owner.key"), "utf8").trim()}`;
    const api = async <T>(path: string, body?: unknown, auth = ownerAuth): Promise<T> => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: auth },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${path} failed (${res.status}): ${text}`);
      return JSON.parse(text) as T;
    };

    return { home, wd, runtime, api };
  }

  it("W25-DEFECT-01 [LIVE P1]: non-user coordinator cannot downgrade delivery -> legacy when revising to external effect (or local), while user owner retains full authority", async () => {
    const { wd, runtime, api } = await bootIsolatedDaemon("keelbay-v27-policy-");
    const call = async (actor: string, tool: string, args: Record<string, unknown>) =>
      runtime.modules.call(actor, tool, args);

    const sLead = await api<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "v27-lead",
      displayName: "Lead",
      alias: "Lead",
      host: "terminal",
      workdir: wd,
    });
    const sBuilder = await api<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v27-builder",
      displayName: "Builder",
      alias: "Builder",
      host: "terminal",
      workdir: wd,
    });
    const room = await api<{ id: string }>("/api/rooms", { title: "V27 Policy Room" });
    for (const s of [sLead, sBuilder]) {
      await api(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
        participantId: "p_" + s.id.slice(2),
      });
    }
    runtime.modules.authorize({
      expectedRevision: runtime.modules.roomRevision(room.id),
      roomId: room.id,
      sessionId: sLead.id,
      delegate: true,
      auto: true,
      accept: true,
    });

    // Unit lattice check: non-user delivery -> legacy throws 403 completion_policy_downgrade (both external & local)
    expect(() =>
      resolveCompletionPolicy({
        actor: sLead.id,
        roomId: room.id,
        specs: [{ effect: "external" }],
        requested: "legacy",
        previous: { completionPolicy: "delivery" },
        roomAutoDefault: false,
      }),
    ).toThrow("completion_policy_downgrade");
    expect(() =>
      resolveCompletionPolicy({
        actor: sLead.id,
        roomId: room.id,
        specs: [{ effect: "local" }],
        requested: "legacy",
        previous: { completionPolicy: "delivery" },
        roomAutoDefault: false,
      }),
    ).toThrow("completion_policy_downgrade");

    // Human owner ("user") may still choose "legacy" explicitly
    expect(
      resolveCompletionPolicy({
        actor: "user",
        roomId: room.id,
        specs: [{ effect: "external" }],
        requested: "legacy",
        previous: { completionPolicy: "delivery" },
        roomAutoDefault: false,
      }),
    ).toBe("legacy");

    // Live daemon test: coordinator starts local delivery work, attempts revise -> external + completionPolicy='legacy' -> 403!
    const started = (await call(sLead.id, "keelbay_work_start", {
      roomId: room.id,
      assignee: sBuilder.id,
      objective: "Bounded local task",
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["out"],
      idempotencyKey: "v27-start-1",
    })) as { workId: string; revision: number };

    await expect(
      call(sLead.id, "keelbay_work_revise", {
        workId: started.workId,
        expectedRevision: started.revision,
        objective: "Try escaping to legacy on external",
        completionPolicy: "legacy",
        step: { id: "s1", title: "Ext", assignee: sBuilder.id, effect: "external", produces: ["out"] },
        idempotencyKey: "v27-rev-escape",
      }),
    ).rejects.toMatchObject({ status: 403, message: "completion_policy_downgrade" });

    // Omitting completionPolicy cleanly escalates delivery -> owner_acceptance
    await call(sLead.id, "keelbay_work_revise", {
      workId: started.workId,
      expectedRevision: started.revision,
      objective: "Honest escalation to owner_acceptance",
      step: { id: "s1", title: "Ext", assignee: sBuilder.id, effect: "external", produces: ["out"] },
      idempotencyKey: "v27-rev-honest",
    });
    const detail = (await call("user", "keelbay_work_get", { workId: started.workId })) as {
      completionPolicy?: string;
    };
    expect(detail.completionPolicy).toBe("owner_acceptance");
  });

  it("W25-DEFECT-02 + W25-DEFECT-03 + W25-DEFECT-04 [LIVE P1 + 2 P2]: live keelbay_blind_adjudicate and AdjudicationSession block empty sources/zero reads, duplicate originals, post-creation mutations, and empty digests", async () => {
    const { runtime } = await bootIsolatedDaemon("keelbay-v27-adj-");
    const call = async (tool: string, args: Record<string, unknown>, actor = "user") =>
      runtime.modules.call(actor, tool, args);

    // W25-DEFECT-02 [LIVE P1]: sources: [] + reads: [] MUST fail closed with 422 disagreement_sources_required!
    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [{ id: "o1", text: "AUTHORITATIVE_ORIGINAL" }],
        disagreements: [{ question: "Which wins?", entries: ["cand_A", "cand_B"], sources: [] }],
        reads: [],
        verdict: {
          winner: "cand_A",
          ranking: [
            { entry: "cand_A", rank: 1, supported: "guess", problems: "none" },
            { entry: "cand_B", rank: 2, supported: "guess", problems: "gap" },
          ],
          reasons: "zero reads attempt",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "disagreement_sources_required" });

    // W25-DEFECT-03 [LIVE P2]: Duplicate original IDs MUST fail closed with 422 duplicate_original:o1!
    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [
          { id: "o1", text: "FIRST_REAL_ORIGINAL" },
          { id: "o1", text: "SECOND_OVERWRITE" },
        ],
        requiredOriginals: ["o1"],
        disagreements: [{ question: "Q?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: adjudicationDigest("SECOND_OVERWRITE") }],
        verdict: {
          winner: "cand_A",
          ranking: [
            { entry: "cand_A", rank: 1, supported: "ok", problems: "none" },
            { entry: "cand_B", rank: 2, supported: "ok", problems: "gap" },
          ],
          reasons: "dup original attempt",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "duplicate_original:o1" });

    // W25-DEFECT-03 (direct session): post-creation mutation of caller object cannot alter expected digest
    const mutableOrig: { id: string; text: string; digest?: string } = { id: "o1", text: "IMMUTABLE_SOURCE" };
    const expectedReal = adjudicationDigest("IMMUTABLE_SOURCE");
    const sessMut = createAdjudicationSession({
      candidates: ["A", "B"],
      originals: [mutableOrig],
      requiredOriginals: ["o1"],
    });
    mutableOrig.text = "TAMPERED_AFTER_CREATION";
    mutableOrig.digest = "forged_after_creation";
    expect(sessMut.recordRead("o1", "forged_after_creation")).toEqual({ ok: false, error: "digest_mismatch" });
    expect(sessMut.recordRead("o1", expectedReal).ok).toBe(true);

    // W25-DEFECT-03: empty/whitespace original ID fails closed
    const sessBlankId = createAdjudicationSession({
      candidates: ["A", "B"],
      originals: [{ id: "   ", text: "x" }],
    });
    expect(sessBlankId.recordDisagreements([{ question: "Q", entries: ["A", "B"], sources: ["   "] }])).toEqual({
      ok: false,
      error: "invalid_original_id",
    });

    // W25-DEFECT-04: empty/whitespace explicit orig.digest fails closed cleanly with invalid_original_digest (no deadlock)
    const sessEmptyDigest = createAdjudicationSession({
      candidates: ["A", "B"],
      originals: [{ id: "o1", text: "abc", digest: "" }],
      requiredOriginals: ["o1"],
    });
    expect(sessEmptyDigest.recordRead("o1", "")).toEqual({ ok: false, error: "invalid_original_digest:o1" });
    expect(sessEmptyDigest.recordDisagreements([{ question: "Q", entries: ["A", "B"], sources: ["o1"] }])).toEqual({
      ok: false,
      error: "invalid_original_digest:o1",
    });
    expect(
      sessEmptyDigest.submitRanking({
        winner: "A",
        ranking: [
          { entry: "A", rank: 1, supported: "s", problems: "p" },
          { entry: "B", rank: 2, supported: "s", problems: "p" },
        ],
        reasons: "r",
      }),
    ).toEqual({ ok: false, error: "invalid_original_digest:o1" });
  });

  it("W25-DEFECT-05 [P2]: prepareSteps marks active submitted/non-automatic attempts dirty on rule switch/removal or contractVersion change while preserving same-rule local pendingContracts", () => {
    const makeRule = (inputItem: string): Rules => ({
      versions: [1],
      inputs: () => [{ stepId: "s0", item: inputItem }],
      dependencies: () => ["s0"],
      dependents: (_w, changed) => changed,
      automatic: () => false,
      resolve: () => [],
    });
    const ruleA = makeRule("item_a");
    const ruleB = makeRule("item_b");
    const ruleSameInputs = makeRule("item_a");

    const fakeHost = {
      service: <T>(name: string) =>
        (name === "modA" ? ruleA : name === "modB" ? ruleB : name === "modC" ? ruleSameInputs : undefined) as T | undefined,
      bind: (_roomId: string, sessionId: string) => ({ sessionId, epoch: 1, membershipEpoch: 1 }),
    } as unknown as Host;

    const oldStep: Step = {
      id: "s1",
      title: "Step 1",
      assignee: { sessionId: "s_builder", epoch: 1, membershipEpoch: 1 },
      produces: ["out"],
      effect: "local",
      criteria: ["v1"],
      revision: 1,
      current: "att_sub_1",
    };
    const submittedAttempt: Attempt = {
      id: "att_sub_1",
      stepId: "s1",
      stepRevision: 1,
      revision: 1,
      createdAt: "2026-12-30T00:00:00.000Z",
      assignee: oldStep.assignee,
      automatic: false,
      inputs: [],
      items: [{ ref: "out:1", name: "out", text: "already submitted" }],
    };
    const work: Work = {
      workId: "w_v27_rev",
      revision: 1,
      roomId: "room_1",
      owner: "user",
      objective: "Same objective",
      rule: { module: "modA", version: 1, data: {} },
      steps: [oldStep],
      attempts: [submittedAttempt],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };
    const sameSpec: StepSpec = {
      id: "s1",
      title: "Step 1",
      assignee: "s_builder",
      produces: ["out"],
      effect: "local",
      criteria: ["v1"],
    };
    const access = {
      deliveryState: () => "submitted",
      needsRelease: () => false,
      check: () => {},
    };

    // 1) Rule module switch changing rules.inputs (modA -> modB) marks submitted non-automatic step dirty!
    const switchDiff = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      { objective: "Same objective", specs: [sameSpec], rule: { module: "modB", version: 1, data: {} } },
      access,
    );
    expect(switchDiff.dirty.has("s1")).toBe(true);
    expect(switchDiff.pendingContracts.has("s1")).toBe(false);

    // 2) Rule module switch with identical inputs (modA -> modC) STILL marks dirty (different rule module!)
    const switchSameIn = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      { objective: "Same objective", specs: [sameSpec], rule: { module: "modC", version: 1, data: {} } },
      access,
    );
    expect(switchSameIn.dirty.has("s1")).toBe(true);
    expect(switchSameIn.pendingContracts.has("s1")).toBe(false);

    // 3) Rule removal (modA -> undefined) marks submitted step dirty!
    const removed = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      { objective: "Same objective", specs: [sameSpec], rule: undefined },
      access,
    );
    expect(removed.dirty.has("s1")).toBe(true);
    expect(removed.pendingContracts.has("s1")).toBe(false);

    // 4) Same-rule local criteria edit still preserves pendingContracts fast-path!
    const localCriteria = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      {
        objective: "Same objective",
        specs: [{ ...sameSpec, criteria: ["v2"] }],
        rule: { module: "modA", version: 1, data: {} },
      },
      access,
    );
    expect(localCriteria.dirty.has("s1")).toBe(true);
    expect(localCriteria.pendingContracts.get("s1")).toBe("att_sub_1");

    // 5) L2 -> L3 promotion (unruled -> rule) preserves active attempt if contractVersion is unchanged,
    //    but marks dirty if the promoted rule injects new inputs/dependencies into s1!
    const unruledWork: Work = { ...work, rule: undefined };
    const emptyRule: Rules = {
      versions: [1],
      inputs: () => [],
      dependencies: () => [],
      dependents: (_w, changed) => changed,
      automatic: () => false,
      resolve: () => [],
    };
    const l2Host = {
      service: <T>(name: string) => (name === "plan" ? emptyRule : name === "modA" ? ruleA : undefined) as T | undefined,
      bind: (_roomId: string, sessionId: string) => ({ sessionId, epoch: 1, membershipEpoch: 1 }),
    } as unknown as Host;
    const promotedUnchanged = prepareSteps(
      l2Host,
      "user",
      unruledWork,
      undefined,
      { objective: "Same objective", specs: [sameSpec], rule: { module: "plan", version: 1, data: {} } },
      access,
    );
    expect(promotedUnchanged.dirty.has("s1")).toBe(false);
    const promotedChanged = prepareSteps(
      l2Host,
      "user",
      unruledWork,
      undefined,
      { objective: "Same objective", specs: [sameSpec], rule: { module: "modA", version: 1, data: {} } },
      access,
    );
    expect(promotedChanged.dirty.has("s1")).toBe(true);
  });
});
