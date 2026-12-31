/**
 * Consolidated Wave 23 + Wave 24 Mode B (`release-candidate`) Root-Fix Regression Suite (12/12 items):
 * - W23-DEFECT-01 [P2] (`work-blind.ts`): `keelbay_blind_adjudicate` rejects mismatched caller-supplied
 *   `originals[].digest` (`422 digest_mismatch`) and computes authoritative digests via `adjudicationDigest(o.text)`.
 * - W24-DEFECT-01 [P1] (`adjudication.ts`): `createAdjudicationSession` never silently drops missing/misnamed
 *   `requiredOriginals`; fails closed (`unknown_required_original:<id>`) both directly and via live `keelbay_blind_adjudicate`.
 * - W24-DEFECT-02 [P2] (`adjudication.ts`): `submitRanking` enforces complete candidate coverage, unique contiguous
 *   ranks `1..N`, no duplicate entries/ranks, and `winner === rank#1` entry.
 * - W24-DEFECT-03 [P2] (`work-inputs.ts`): `WorkInputs.validate` validates ALL `messageId` sources (including plain-text
 *   messages without `artifactId`), rejecting unavailable (`404 missing_input`) and duplicate (`422 duplicate_input`) refs.
 * - W24-DEFECT-04 [P2] (`verifier.ts`): `contractVersion` includes `step.effect` and `step.sources` in its digest.
 * - W24-DEFECT-05 [P2] (`verifier.ts`): `validateCheck` enforces runtime kind allowlist (`422 invalid_check`) and
 *   `inspect()` has a fail-closed `default:` branch returning `outcome: "failed"`.
 * - W24-DEFECT-06 [P2] (`adjudication.ts`): `recordDisagreements` validates all rows & candidate coverage into local
 *   sets BEFORE mutating `required` and recomputes `required = baseRequired ∪ newRowSources` on replacement.
 * - W24-DEFECT-07 [P2] (`adjudication.ts`): `AdjudicationSession` finalizes once a verdict is accepted (rejecting
 *   post-verdict `recordDisagreements`, `recordRead`, `submitRanking` with `session_finalized`) and deep-clones `state()`/`record`.
 * - W24-DEFECT-08 [P2] + W24-OBS-P3-01 [P3] (`work-revision.ts`): `prepareSteps` evaluates automatic-attempt invalidation
 *   via `nextRule?.automatic(nextWorkView)` across both module switches and rule removal (`w.rule && !rule`), and passes
 *   `nextWorkView` into `pendingContracts` (`contractVersion` & `dependencies`).
 * - W24-DEFECT-09 [P2] (`work-inputs.ts`): `WorkInputs.requireOwnerRead` checks `!bound.needsRecheck` for `release:`
 *   sources, failing closed (`410 publication_unavailable`) when a release grant requires recheck.
 * - W24-OBS-P3-02 [P3] (`work-inputs.ts`): `WorkInputs.preview` rejects empty `members` cleanly (`422 members_required`)
 *   instead of throwing an unhandled `TypeError`.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adjudicationDigest, createAdjudicationSession } from "./modules/adjudication.js";
import type { Host } from "./modules/host.js";
import type { Attempt, Check, Evidence, Rules, Step, StepSpec, Work } from "./modules/model.js";
import type { Publications } from "./modules/publications.js";
import { checksFor, contractVersion, validateCheck } from "./modules/verifier.js";
import { WorkInputs } from "./modules/work-inputs.js";
import type { WorkReleases } from "./modules/work-releases.js";
import { prepareSteps } from "./modules/work-revision.js";
import { startServer } from "./server.js";

describe("W23+W24 consolidated root fixes (release-candidate)", () => {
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

  it("W23-DEFECT-01 + W24-DEFECT-01 + W24-DEFECT-02: live keelbay_blind_adjudicate enforces authoritative original digests, fails closed on missing requiredOriginals, and validates full contiguous ranking with winner === rank#1", async () => {
    const { runtime } = await bootIsolatedDaemon("keelbay-v26-blind-adj-");
    const call = async (tool: string, args: Record<string, unknown>, actor = "user") =>
      runtime.modules.call(actor, tool, args);

    const origText = "AUTHORITATIVE_LEDGER_ROW_42";
    const realDigest = adjudicationDigest(origText);

    // W23-DEFECT-01: Forged caller-supplied originals[].digest MUST fail closed with 422 digest_mismatch
    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [{ id: "o1", text: origText, digest: "forged-caller-digest" }],
        disagreements: [{ question: "Which matches ledger?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: "forged-caller-digest" }],
        verdict: {
          winner: "cand_A",
          ranking: [
            { entry: "cand_A", rank: 1, supported: "matches", problems: "none" },
            { entry: "cand_B", rank: 2, supported: "partial", problems: "diff" },
          ],
          reasons: "cand_A matches",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "digest_mismatch" });

    // W24-DEFECT-01 [P1]: Missing requiredOriginal MUST NOT be silently dropped; must reject 422 unknown_required_original
    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [{ id: "o1", text: origText }],
        requiredOriginals: ["o1", "o2_missing"],
        disagreements: [{ question: "Which matches ledger?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: realDigest }],
        verdict: {
          winner: "cand_A",
          ranking: [
            { entry: "cand_A", rank: 1, supported: "matches", problems: "none" },
            { entry: "cand_B", rank: 2, supported: "partial", problems: "diff" },
          ],
          reasons: "cand_A matches",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "unknown_required_original:o2_missing" });

    // W24-DEFECT-02: Incomplete ranking / winner not rank#1 MUST reject 422
    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [{ id: "o1", text: origText }],
        disagreements: [{ question: "Which matches ledger?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: realDigest }],
        verdict: {
          winner: "cand_A",
          ranking: [{ entry: "cand_B", rank: 1, supported: "ok", problems: "none" }],
          reasons: "contradictory",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "ranking_incomplete:cand_A" });

    await expect(
      call("keelbay_blind_adjudicate", {
        candidates: ["cand_A", "cand_B"],
        originals: [{ id: "o1", text: origText }],
        disagreements: [{ question: "Which matches ledger?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
        reads: [{ originalId: "o1", contentDigest: realDigest }],
        verdict: {
          winner: "cand_A",
          ranking: [
            { entry: "cand_B", rank: 1, supported: "best", problems: "none" },
            { entry: "cand_A", rank: 2, supported: "ok", problems: "minor" },
          ],
          reasons: "winner mismatches rank#1",
        },
      }),
    ).rejects.toMatchObject({ status: 422, message: "winner_rank_mismatch:cand_A" });

    // Valid packet with matching optional digest succeeds and returns authoritative digest
    const ok = (await call("keelbay_blind_adjudicate", {
      candidates: ["cand_A", "cand_B"],
      originals: [{ id: "o1", text: origText, digest: realDigest }],
      requiredOriginals: ["o1"],
      disagreements: [{ question: "Which matches ledger?", entries: ["cand_A", "cand_B"], sources: ["o1"] }],
      reads: [{ originalId: "o1", contentDigest: realDigest }],
      verdict: {
        winner: "cand_A",
        ranking: [
          { entry: "cand_A", rank: 1, supported: "matches", problems: "none" },
          { entry: "cand_B", rank: 2, supported: "partial", problems: "diff" },
        ],
        reasons: "cand_A matches authoritative ledger",
      },
    })) as { verdict: { winner: string }; originalDigests: Record<string, string> };
    expect(ok.verdict.winner).toBe("cand_A");
    expect(ok.originalDigests.o1).toBe(realDigest);
  });

  it("W24-DEFECT-01/02/06/07: AdjudicationSession atomicity, matrix replacement, duplicate/invalid rank rejection, post-verdict finalization, and deep-cloned snapshots", () => {
    // 1) W24-DEFECT-01: missing requiredOriginal retained in state() and blocks both recordDisagreements & submitRanking
    const missingSess = createAdjudicationSession({
      candidates: ["A", "B"],
      originals: [{ id: "o1", text: "t1" }],
      requiredOriginals: ["o1", "o_missing"],
    });
    expect(missingSess.state().requiredOriginals).toContain("o_missing");
    expect(missingSess.recordDisagreements([{ question: "Q", entries: ["A", "B"], sources: ["o1"] }])).toEqual({
      ok: false,
      error: "unknown_required_original:o_missing",
    });
    expect(
      missingSess.submitRanking({
        winner: "A",
        ranking: [
          { entry: "A", rank: 1, supported: "s", problems: "p" },
          { entry: "B", rank: 2, supported: "s", problems: "p" },
        ],
        reasons: "r",
      }),
    ).toEqual({ ok: false, error: "unknown_required_original:o_missing" });

    // 2) W24-DEFECT-06: Failed recordDisagreements does NOT poison required; valid replacement drops stale matrix sources
    const sess = createAdjudicationSession({
      candidates: ["A", "B"],
      originals: [
        { id: "o1", text: "x" },
        { id: "o2", text: "y" },
        { id: "o3", text: "z" },
      ],
      requiredOriginals: ["o3"],
    });
    const badMatrix = sess.recordDisagreements([{ question: "q1", entries: ["A"], sources: ["o1"] }]);
    expect(badMatrix).toEqual({ ok: false, error: "candidate_uncovered:B" });
    expect(sess.state().requiredOriginals).toEqual(["o3"]);

    expect(sess.recordDisagreements([{ question: "q2", entries: ["A", "B"], sources: ["o1"] }]).ok).toBe(true);
    expect(new Set(sess.state().requiredOriginals)).toEqual(new Set(["o3", "o1"]));

    // Replace matrix with o2 -> o1 must NOT remain in required!
    expect(sess.recordDisagreements([{ question: "q3", entries: ["A", "B"], sources: ["o2"] }]).ok).toBe(true);
    expect(new Set(sess.state().requiredOriginals)).toEqual(new Set(["o3", "o2"]));

    expect(sess.recordRead("o2", adjudicationDigest("y")).ok).toBe(true);
    expect(sess.recordRead("o3", adjudicationDigest("z")).ok).toBe(true);

    // 3) W24-DEFECT-02: duplicate entries, out-of-range ranks, duplicate ranks, non-integer ranks rejected
    expect(
      sess.submitRanking({
        winner: "A",
        ranking: [
          { entry: "A", rank: 1, supported: "s", problems: "p" },
          { entry: "A", rank: 2, supported: "s", problems: "p" },
        ],
        reasons: "dup entry",
      }),
    ).toEqual({ ok: false, error: "duplicate_ranked_candidate:A" });

    expect(
      sess.submitRanking({
        winner: "A",
        ranking: [
          { entry: "A", rank: 1, supported: "s", problems: "p" },
          { entry: "B", rank: 1, supported: "s", problems: "p" },
        ],
        reasons: "dup rank",
      }),
    ).toEqual({ ok: false, error: "duplicate_rank:1" });

    expect(
      sess.submitRanking({
        winner: "A",
        ranking: [
          { entry: "A", rank: 1, supported: "s", problems: "p" },
          { entry: "B", rank: 3, supported: "s", problems: "p" },
        ],
        reasons: "gap rank",
      }),
    ).toEqual({ ok: false, error: "invalid_rank:3" });

    // Valid ranking succeeds without ever reading replaced/rejected o1
    const finalRes = sess.submitRanking({
      winner: "A",
      ranking: [
        { entry: "A", rank: 1, supported: "s", problems: "p" },
        { entry: "B", rank: 2, supported: "s", problems: "p" },
      ],
      reasons: "A clearly wins",
    });
    expect(finalRes.ok).toBe(true);

    // 4) W24-DEFECT-07: Session is finalized; further mutations rejected with session_finalized
    expect(sess.recordDisagreements([{ question: "q4", entries: ["A", "B"], sources: ["o1"] }])).toEqual({
      ok: false,
      error: "session_finalized",
    });
    expect(sess.recordRead("o1", adjudicationDigest("x"))).toEqual({
      ok: false,
      error: "session_finalized",
    });
    expect(
      sess.submitRanking({
        winner: "B",
        ranking: [
          { entry: "B", rank: 1, supported: "s", problems: "p" },
          { entry: "A", rank: 2, supported: "s", problems: "p" },
        ],
        reasons: "overwrite attempt",
      }),
    ).toEqual({ ok: false, error: "session_finalized" });

    // Deep-clone immutability: mutating state() or returned record does NOT mutate internal session state
    const st = sess.state();
    if (st.verdict) {
      (st.verdict as { winner: string }).winner = "TAMPERED";
      (st.verdict.ranking[0] as { entry: string }).entry = "TAMPERED";
    }
    (st.disagreements[0]!.entries as string[]).push("INJECTED");
    (st.readReceipts[0] as { digest: string }).digest = "CORRUPTED";

    const stAfter = sess.state();
    expect(stAfter.verdict?.winner).toBe("A");
    expect(stAfter.verdict?.ranking[0]?.entry).toBe("A");
    expect(stAfter.disagreements[0]?.entries).toEqual(["A", "B"]);
    expect(stAfter.readReceipts[0]?.digest).not.toBe("CORRUPTED");
  });

  it("W24-DEFECT-04 + W24-DEFECT-05: contractVersion binds step.sources & step.effect; validateCheck allowlists kinds and inspect() fails closed on unknown kind", () => {
    const baseStep: Step = {
      id: "s1",
      title: "Verify",
      assignee: { sessionId: "s_builder", epoch: 1, membershipEpoch: 1 },
      produces: ["out"],
      effect: "external",
      revision: 1,
      current: "att1",
      sources: [{ releaseId: "release:r1", check: { kind: "sha256", expectedHash: "a".repeat(64) } }],
    };
    const work: Work = {
      workId: "w_ver",
      revision: 1,
      roomId: "room_1",
      owner: "user",
      objective: "verify",
      steps: [baseStep],
      attempts: [
        {
          id: "att1",
          stepId: "s1",
          stepRevision: 1,
          revision: 1,
          createdAt: "2026-12-30T00:00:00.000Z",
          assignee: baseStep.assignee,
          automatic: false,
          inputs: [],
          items: [{ ref: "out:1", name: "out", kind: "text", text: "hello" }],
        },
      ],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };

    // W24-DEFECT-04: Changing effect or sources MUST change contractVersion digest
    const baseCv = contractVersion(baseStep, undefined, work);
    const localCv = contractVersion({ ...baseStep, effect: "local" }, undefined, work);
    const swappedSourceCv = contractVersion(
      { ...baseStep, sources: [{ releaseId: "release:r2", check: { kind: "readable" } }] },
      undefined,
      work,
    );
    expect(localCv).not.toBe(baseCv);
    expect(swappedSourceCv).not.toBe(baseCv);

    // W24-DEFECT-05: validateCheck rejects unknown kind with 422 invalid_check
    const bogusCheck = { kind: "bogus" } as unknown as Check;
    expect(() => validateCheck(bogusCheck)).toThrow("invalid_check");

    // Valid kinds pass validateCheck
    expect(() => validateCheck({ kind: "json" })).not.toThrow();
    expect(() => validateCheck({ kind: "sha256", expectedHash: "b".repeat(64) })).not.toThrow();

    // inspect() default branch fails closed with outcome: "failed" instead of undefined
    const bogusStep: Step = { ...baseStep, checks: [{ item: "out", check: bogusCheck }] };
    const bogusWork: Work = { ...work, steps: [bogusStep] };
    const results = checksFor(bogusWork, bogusStep, undefined, true);
    expect(results).toHaveLength(1);
    expect(results[0]?.outcome).toBe("failed");
    expect(results[0]?.reason).toContain("Unsupported check kind");
  });

  it("W24-DEFECT-08 + W24-OBS-P3-01: prepareSteps evaluates automatic-attempt invalidation via nextRule(nextWorkView) on module switch & rule removal and passes nextWorkView to pendingContracts", () => {
    const seenAutomaticPolicies: Array<string | undefined> = [];
    const seenDepPolicies: Array<string | undefined> = [];
    const makeRule = (autoVal: boolean): Rules => ({
      versions: [1],
      inputs: () => [],
      dependencies: (x) => {
        seenDepPolicies.push(x.completionPolicy);
        return [];
      },
      dependents: (_w, changed) => changed,
      automatic: (x) => {
        seenAutomaticPolicies.push(x.completionPolicy);
        return autoVal;
      },
      resolve: () => [],
    });
    const ruleA = makeRule(true);
    const ruleB = makeRule(false);
    const fakeHost = {
      service: <T>(name: string) => (name === "modA" ? ruleA : name === "modB" ? ruleB : undefined) as T | undefined,
      bind: (_roomId: string, sessionId: string) => ({ sessionId, epoch: 1, membershipEpoch: 1 }),
    } as unknown as Host;

    const oldStep: Step = {
      id: "s1",
      title: "Step 1",
      assignee: { sessionId: "s_builder", epoch: 1, membershipEpoch: 1 },
      produces: ["out"],
      effect: "local",
      criteria: ["old"],
      revision: 1,
      current: "att_auto_1",
    };
    const autoAttempt: Attempt = {
      id: "att_auto_1",
      stepId: "s1",
      stepRevision: 1,
      revision: 1,
      createdAt: "2026-12-30T00:00:00.000Z",
      assignee: oldStep.assignee,
      automatic: true,
      inputs: [],
    };
    const work: Work = {
      workId: "w_rev",
      revision: 1,
      roomId: "room_1",
      owner: "user",
      objective: "Same objective",
      completionPolicy: "legacy",
      rule: { module: "modA", version: 1, data: {} },
      steps: [oldStep],
      attempts: [autoAttempt],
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
      criteria: ["old"],
    };
    const access = {
      deliveryState: () => "queued",
      needsRelease: () => false,
      check: () => {},
    };

    // 1) Module switch modA (auto=true) -> modB (auto=false) marks step dirty and passes nextWorkView
    const switchRes = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      {
        objective: "Same objective",
        completionPolicy: "delivery",
        specs: [sameSpec],
        rule: { module: "modB", version: 1, data: {} },
      },
      access,
    );
    expect(switchRes.dirty.has("s1")).toBe(true);
    expect(seenAutomaticPolicies.at(-1)).toBe("delivery");

    // 2) Rule removal (w.rule set -> rule: undefined) marks queued automatic step dirty
    const removeRes = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      {
        objective: "Same objective",
        completionPolicy: "owner_acceptance",
        specs: [sameSpec],
        rule: undefined,
      },
      access,
    );
    expect(removeRes.dirty.has("s1")).toBe(true);

    // 3) W24-OBS-P3-01: pendingContracts passes nextWorkView (with updated completionPolicy) into dependencies
    seenDepPolicies.length = 0;
    const contractRes = prepareSteps(
      fakeHost,
      "user",
      work,
      ruleA,
      {
        objective: "Same objective",
        completionPolicy: "delivery",
        specs: [{ ...sameSpec, criteria: ["new"] }],
        rule: { module: "modA", version: 1, data: {} },
      },
      access,
    );
    expect(contractRes.pendingContracts.get("s1")).toBe("att_auto_1");
    expect(seenDepPolicies).toContain("delivery");
  });

  it("W24-DEFECT-03 + W24-DEFECT-09 + W24-OBS-P3-02: live WorkInputs validates plain-text message sources, fails closed on needsRecheck release reads, and guards empty preview members", async () => {
    const { wd, runtime, api } = await bootIsolatedDaemon("keelbay-v26-inputs-");
    const call = async (tool: string, args: Record<string, unknown>, actor = "user") =>
      runtime.modules.call(actor, tool, args);

    const sBuilder = await api<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v26-inputs-builder",
      displayName: "Builder",
      alias: "Builder",
      host: "terminal",
      workdir: wd,
    });
    const room = await api<{ id: string }>("/api/rooms", { title: "W24 Inputs Room" });
    await api(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
      participantId: "p_" + sBuilder.id.slice(2),
    });

    const msg = await runtime.bus.send({
      conversationId: room.id,
      senderId: "user",
      target: { kind: "room", id: room.id },
      text: "Plain text input message",
      idempotencyKey: "v26-msg-1",
    });

    // W24-DEFECT-03: Duplicate plain-text message source rejected with 422 duplicate_input
    await expect(
      call("keelbay_work_start", {
        roomId: room.id,
        assignee: sBuilder.id,
        objective: "Duplicate plain-text input",
        effect: "local",
        requiredItems: ["out"],
        inputs: [
          { messageId: msg.message.id, revision: msg.message.revision },
          { messageId: msg.message.id, revision: msg.message.revision },
        ],
        idempotencyKey: "v26-dup-plain",
      }),
    ).rejects.toMatchObject({ status: 422, message: "duplicate_input" });

    // W24-DEFECT-03: Nonexistent plain-text messageId on plan_set rejected with 404 missing_input
    await expect(
      call("keelbay_plan_set", {
        roomId: room.id,
        objective: "Nonexistent plain-text input",
        autoDispatch: false,
        steps: [
          {
            id: "s1",
            assignee: sBuilder.id,
            title: "Use missing msg",
            effect: "local",
            produces: ["out"],
            sources: [{ messageId: "msg_does_not_exist", revision: 1 }],
          },
        ],
        idempotencyKey: "v26-missing-plain",
      }),
    ).rejects.toMatchObject({ status: 404, message: "missing_input" });

    // Valid single plain-text message source still succeeds cleanly
    const validWork = (await call("keelbay_work_start", {
      roomId: room.id,
      assignee: sBuilder.id,
      objective: "Valid single plain-text input",
      effect: "local",
      requiredItems: ["out"],
      inputs: [{ messageId: msg.message.id, revision: msg.message.revision }],
      idempotencyKey: "v26-valid-plain",
    })) as { workId: string; attemptId: string };
    expect(validWork.workId).toBeTruthy();

    // W24-DEFECT-09: requireOwnerRead / requireApprovalReads MUST fail closed when release grant has needsRecheck: true
    let requireReadCalls = 0;
    let releaseNeedsRecheck = true;
    const stubReleases = {
      validate: () => {},
      input: () => ({
        item: {
          ref: "release:r_superseded",
          name: "doc.txt",
          text: "",
          kind: "file" as const,
          file: { name: "doc.txt", version: 1, byteSize: 4, mime: "text/plain" },
        },
        needsRecheck: releaseNeedsRecheck,
        current: !releaseNeedsRecheck,
        producer: "att_prod_1",
        original: { ref: "out:1", name: "doc.txt", text: "", kind: "file" as const },
      }),
    } as unknown as WorkReleases;
    const stubPubs = {
      requireRead: () => {
        requireReadCalls += 1;
      },
      reviewed: () => true,
    } as unknown as Publications;
    const workInputs = new WorkInputs({} as Host, stubPubs, stubReleases, () => "active");
    const sampleStep: Step = {
      id: "s1",
      title: "Use release",
      assignee: { sessionId: sBuilder.id, epoch: 1, membershipEpoch: 1 },
      produces: ["out"],
      effect: "local",
      revision: 1,
      sources: [{ releaseId: "release:r_superseded", requireCurrent: true }],
    };
    const sampleWork: Work = {
      workId: "w_recheck",
      revision: 1,
      roomId: room.id,
      owner: "user",
      objective: "recheck guard",
      steps: [sampleStep],
      attempts: [],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };
    const releaseEvidence: Evidence = {
      ref: "release:r_superseded",
      name: "doc.txt",
      text: "",
      kind: "file",
      file: { name: "doc.txt", version: 1, byteSize: 4, mime: "text/plain" },
    };

    expect(() => workInputs.requireApprovalReads(sampleWork, [releaseEvidence])).toThrow("publication_unavailable");
    expect(requireReadCalls).toBe(0);

    // When needsRecheck is false (current or requireCurrent: false), requireOwnerRead succeeds normally
    releaseNeedsRecheck = false;
    expect(() => workInputs.requireApprovalReads(sampleWork, [releaseEvidence])).not.toThrow();
    expect(requireReadCalls).toBe(1);

    // W24-OBS-P3-02: preview() with empty members array rejects cleanly with 422 members_required
    expect(() => workInputs.preview(room.id, [], [])).toThrow("members_required");
  });
});
