/**
 * Wave 28 -> release-candidate Surgical Boundary Hardening Regression Suite (strictly typed):
 * - Clause A (`work-boundary.ts:bindReviews`): Pure monotonic `reviewRank` (`blind=2 > independent=1 > self/unset=0`)
 *   iterating `previous?.steps` blocks direct downgrade, `mode="edit" remove=["review"]`, rename `"review"->"review-2"`,
 *   and `mode="replace"` dropping/renaming prior independent/blind review steps (`422 review_downgrade`), closing live
 *   unreviewed auto-delivery (`W28-DEFECT-01`).
 * - Clause B (`work-boundary.ts:bindReviews` — Anti-Input-Detachment Ratchet): Blocks keeping `id="review"` as
 *   `independent`/`blind` while repointing `review.inputs` onto a dummy step (or transferring a blind-reviewed producer
 *   edge to a weaker `independent` step) while the original producer step still produces the reviewed item (`422 review_downgrade`).
 * - Clause C (`work-commands.ts:define/commit`): Single-exit `result.defined` gate ensures every `define()` graph mutation
 *   passes through `bindReviews` rather than an action-name whitelist.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { runIsolated } from "@keelbay/adapters";
import type { UnitOfWork } from "@keelbay/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialPath } from "../../mcp/src/local.js";
import type { Host } from "./modules/host.js";
import type { Rules, Step, Work } from "./modules/model.js";
import { bindReviews } from "./modules/work-boundary.js";
import { startServer } from "./server.js";

vi.mock("@keelbay/adapters", async (original) => ({
  ...(await original<typeof import("@keelbay/adapters")>()),
  runIsolated: vi.fn(),
}));

const mockedRunIsolated = vi.mocked(runIsolated);

type RawResponse = {
  status: number;
  ok: boolean;
  text: string;
  json: Record<string, unknown> | null;
};

type WorkGetPayload = {
  workId: string;
  revision: number;
  state: string;
  deliveryId?: string;
  steps: Array<{
    id: string;
    reviewMode?: string;
    blindDraftId?: string;
    submission?: { arguments: Record<string, unknown> };
  }>;
};

describe("W28 -> release-candidate surgical boundary hardening (work-boundary.ts + work-commands.ts)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    mockedRunIsolated.mockReset();
    vi.restoreAllMocks();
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
      runtime.modules.close();
      runtime.store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const ownerAuth = `Bearer ${readFileSync(join(home, "control", "owner.key"), "utf8").trim()}`;
    const agentAuthFor = (sessionId: string): string => {
      const credFile = credentialPath(home, base, sessionId);
      if (!credFile) throw new Error(`Missing credential path for ${sessionId}`);
      const raw = readFileSync(credFile, "utf8").trim();
      const parsed = raw.startsWith("{") ? (JSON.parse(raw) as { token: string }).token : raw;
      return `Bearer ${parsed}`;
    };

    const apiRaw = async (path: string, body?: unknown, auth = ownerAuth): Promise<RawResponse> => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: auth },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { status: res.status, ok: res.ok, text, json };
    };

    const apiOk = async <T>(path: string, body?: unknown, auth = ownerAuth): Promise<T> => {
      const res = await apiRaw(path, body, auth);
      if (!res.ok) throw new Error(`${path} failed (${res.status}): ${res.text}`);
      return res.json as T;
    };

    return { home, wd, runtime, apiRaw, apiOk, agentAuthFor };
  }

  it("Clauses A & B [LIVE P1]: blocks direct downgrade, deletion, rename, replace, and input-detachment on independent review while allowing legitimate review-preserving edits", async () => {
    const { wd, runtime, apiRaw, apiOk, agentAuthFor } = await bootIsolatedDaemon("keelbay-v28-indep-");

    const sLead = await apiOk<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "v28-lead",
      displayName: "Lead",
      alias: "lead",
      host: "terminal",
      workdir: wd,
    });
    const sProd = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v28-prod",
      displayName: "Prod",
      alias: "prod",
      host: "terminal",
      workdir: wd,
    });
    const sRev = await apiOk<{ id: string }>("/api/sessions", {
      provider: "claude",
      nativeIdentity: "v28-rev",
      displayName: "Rev",
      alias: "rev",
      host: "terminal",
      workdir: wd,
    });
    const sRev2 = await apiOk<{ id: string }>("/api/sessions", {
      provider: "gemini",
      nativeIdentity: "v28-rev2",
      displayName: "Rev2",
      alias: "rev2",
      host: "terminal",
      workdir: wd,
    });
    const sDummy = await apiOk<{ id: string }>("/api/sessions", {
      provider: "cursor",
      nativeIdentity: "v28-dummy",
      displayName: "Dummy",
      alias: "dummy",
      host: "terminal",
      workdir: wd,
    });

    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V28 Boundary Hardening Room" });
    for (const s of [sLead, sProd, sRev, sRev2, sDummy]) {
      await apiOk(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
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

    const leadAuth = agentAuthFor(sLead.id);
    const prodAuth = agentAuthFor(sProd.id);
    const leadTool = (tool: string) => `/api/agent/${encodeURIComponent(sLead.id)}/tools/${tool}`;

    // Create delivery-policy plan with independent review step `review`
    const plan = await apiOk<{ workId: string; revision: number }>(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        title: "V28 Independent Review Plan",
        objective: "Deliver with mandatory independent review",
        completionPolicy: "delivery",
        autoDispatch: false,
        idempotencyKey: "v28-plan-create",
        steps: [
          { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] },
          {
            id: "review",
            title: "Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );

    // Producer submits UNREVIEWED_DRAFT
    const wg0 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    await apiOk(
      leadTool("keelbay_work_dispatch"),
      { workId: plan.workId, expectedRevision: wg0.revision, stepId: "p1", idempotencyKey: "v28-dispatch-p1" },
      leadAuth,
    );
    const gp1 = await apiOk<WorkGetPayload>(
      `/api/agent/${encodeURIComponent(sProd.id)}/tools/keelbay_work_get`,
      { workId: plan.workId },
      prodAuth,
    );
    const p1Sub = gp1.steps.find((s) => s.id === "p1")?.submission?.arguments;
    expect(p1Sub).toBeDefined();
    await apiOk(
      `/api/agent/${encodeURIComponent(sProd.id)}/tools/keelbay_work_submit`,
      { ...p1Sub, items: [{ name: "draft", text: "UNREVIEWED_DRAFT" }] },
      prodAuth,
    );

    const wgBefore = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const rev = wgBefore.revision;

    // (a1) Direct in-place downgrade to reviewMode="self" -> 422 review_downgrade
    const directSelf = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v28-a1-direct-self",
        steps: [
          {
            id: "review",
            title: "Review",
            effect: "local",
            assignee: sProd.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "self",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(directSelf.status).toBe(422);
    expect(directSelf.text).toContain("review_downgrade");

    // (a2) Direct in-place downgrade omitting reviewMode -> 422 review_downgrade
    const directOmit = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v28-a2-direct-omit",
        steps: [
          {
            id: "review",
            title: "Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(directOmit.status).toBe(422);
    expect(directOmit.text).toContain("review_downgrade");

    // (b) Direct deletion (`mode="edit"`, `remove=["review"]`) -> 422 review_downgrade & ZERO auto-delivery!
    const directDelete = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["review"],
        idempotencyKey: "v28-b-direct-delete",
        steps: [],
      },
      leadAuth,
    );
    expect(directDelete.status).toBe(422);
    expect(directDelete.text).toContain("review_downgrade");

    const stateAfterDeleteAttempt = await apiOk<WorkGetPayload>("/api/tools/keelbay_work_get", { workId: plan.workId });
    expect(stateAfterDeleteAttempt.state).not.toBe("delivered");
    expect(stateAfterDeleteAttempt.deliveryId).toBeUndefined();
    expect(stateAfterDeleteAttempt.revision).toBe(rev);

    // (c1) Rename bypass (`remove=["review"]` + add `"review-2"` with `reviewMode="self"`) -> 422 review_downgrade
    const renameSelf = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["review"],
        idempotencyKey: "v28-c1-rename-self",
        steps: [
          {
            id: "review-2",
            title: "Self Review",
            effect: "local",
            assignee: sProd.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "self",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(renameSelf.status).toBe(422);
    expect(renameSelf.text).toContain("review_downgrade");

    // (c2) Rename bypass keeping `reviewMode="independent"` under new id `"review-2"` -> 422 review_downgrade
    const renameIndep = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["review"],
        idempotencyKey: "v28-c2-rename-indep",
        steps: [
          {
            id: "review-2",
            title: "Renamed Independent Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(renameIndep.status).toBe(422);
    expect(renameIndep.text).toContain("review_downgrade");

    // (d) `mode="replace"` dropping `"review"` -> 422 review_downgrade
    const replaceDrop = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "replace",
        objective: "Deliver without review",
        completionPolicy: "delivery",
        autoDispatch: false,
        idempotencyKey: "v28-d-replace-drop",
        steps: [{ id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] }],
      },
      leadAuth,
    );
    expect(replaceDrop.status).toBe(422);
    expect(replaceDrop.text).toContain("review_downgrade");

    // (e) Clause B Anti-Input-Detachment bypass: keep `id="review"` with `reviewMode="independent"`
    // while pointing `review.inputs` onto a dummy step instead of surviving `p1/draft` -> 422 review_downgrade!
    const detachToDummy = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v28-e-detach-dummy",
        steps: [
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(detachToDummy.status).toBe(422);
    expect(detachToDummy.text).toContain("review_downgrade");

    // (f) Legitimate non-review step edit (editing `p1` title while preserving `review`) -> 200 OK
    const validNonReviewEdit = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v28-f-valid-p1-edit",
        steps: [{ id: "p1", title: "Produce (refined)", effect: "local", assignee: sProd.id, produces: ["draft"] }],
      },
      leadAuth,
    );
    expect(validNonReviewEdit.status).toBe(200);

    // (g) Legitimate independent reviewer reassignment keeping `id="review"` + `reviewMode="independent"` + `p1/draft` -> 200 OK
    const wgAfterF = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const validReassign = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgAfterF.revision,
        mode: "edit",
        idempotencyKey: "v28-g-valid-reviewer-swap",
        steps: [
          {
            id: "review",
            title: "Review by Rev2",
            effect: "local",
            assignee: sRev2.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(validReassign.status).toBe(200);

    // (h1) Universal Zero-Exemption Rule B2: introducing a brand-new unreviewed terminal step `review2/verdict2`
    // (while repointing `review` to `dummy/noop`) is rejected (`422 review_downgrade`).
    const wgAfterG = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const unreviewedTerminalReview2 = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgAfterG.revision,
        mode: "edit",
        idempotencyKey: "v28-h1-unreviewed-terminal-review2",
        steps: [
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Review Dummy",
            effect: "local",
            assignee: sRev2.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
          {
            id: "review2",
            title: "Review Draft",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict2"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(unreviewedTerminalReview2.status).toBe(422);
    expect(unreviewedTerminalReview2.text).toContain("review_downgrade");

    // (h2) Legitimate chained review (`p1/draft` -> `review2/verdict2` -> `review/verdict`) where every
    // newly-added output (`review2/verdict2`) is directly covered by `review` -> 200 OK
    const validChainedTransfer = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgAfterG.revision,
        mode: "edit",
        idempotencyKey: "v28-h2-valid-chained-transfer",
        steps: [
          {
            id: "review2",
            title: "First Independent Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict2"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
          {
            id: "review",
            title: "Final Independent Review",
            effect: "local",
            assignee: sRev2.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "review2", item: "verdict2", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(validChainedTransfer.status).toBe(200);
  });

  it("Clauses A & B [BLIND]: allows legitimate independent -> blind upgrade before execution, then blocks blind downgrade, removal, replace, and blind input-detachment (including downgrade to independent)", async () => {
    const { wd, runtime, apiRaw, apiOk } = await bootIsolatedDaemon("keelbay-v28-blind-");

    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const tick = async () => {
      clock += 1100;
      await runtime.modules.tick();
      await setImmediate();
    };

    const sProd = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v28-blind-prod",
      displayName: "Prod",
      alias: "prod",
      host: "terminal",
      workdir: wd,
    });
    const sRev = await apiOk<{ id: string }>("/api/sessions", {
      provider: "claude",
      nativeIdentity: "v28-blind-rev",
      displayName: "Rev",
      alias: "rev",
      host: "terminal",
      workdir: wd,
    });
    const sRev2 = await apiOk<{ id: string }>("/api/sessions", {
      provider: "gemini",
      nativeIdentity: "v28-blind-rev2",
      displayName: "Rev2",
      alias: "rev2",
      host: "terminal",
      workdir: wd,
    });
    const sDummy = await apiOk<{ id: string }>("/api/sessions", {
      provider: "cursor",
      nativeIdentity: "v28-blind-dummy",
      displayName: "Dummy",
      alias: "dummy",
      host: "terminal",
      workdir: wd,
    });

    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V28 Blind Boundary Room" });
    for (const s of [sProd, sRev, sRev2, sDummy]) {
      await apiOk(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
        participantId: "p_" + s.id.slice(2),
      });
    }

    const objective = "A19 release gate blind review.";
    const { message } = await runtime.bus.send({
      conversationId: room.id,
      senderId: "user",
      target: { kind: "room", id: room.id },
      text: objective,
      idempotencyKey: "v28-blind-msg",
    });

    const search = (await runtime.modules.call("user", "keelbay_search", {
      roomId: room.id,
      query: "A19",
    })) as { matches: Array<{ messageId?: string; ref: string }> };
    const row = search.matches.find((m) => m.messageId === message.id);
    expect(row).toBeDefined();

    const selection = {
      source: room.id,
      refs: [row!.ref],
      recipient: sRev.id,
      allowLearning: true,
      objective: "Blind Review",
    };
    const ctxPreview = (await runtime.modules.call("user", "keelbay_context_preview", selection)) as {
      preview: string;
    };
    const grant = (await runtime.modules.call("user", "keelbay_context_grant", {
      selection,
      preview: ctxPreview.preview,
      idempotencyKey: "v28-blind-grant",
    })) as { id: string };

    const overview = (await runtime.modules.call("user", "keelbay_learning_overview", {})) as {
      policy: { revision: number };
    };
    const neon = { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" } as const;
    await runtime.modules.call("user", "keelbay_learning_configure", {
      enabled: ["team"],
      dailySteps: 10,
      idleSeconds: 1,
      paused: false,
      models: { dailyCalls: 2, perRoot: 2, timeoutSeconds: 5, bindings: { blind_draft: neon } },
      expectedRevision: overview.policy.revision,
    });

    mockedRunIsolated.mockImplementationOnce(async ({ authorize }) => {
      authorize("account");
      return { ...neon, session: "fresh", text: "Sealed initial assessment.", usage: { input: 50, output: 10 } };
    });
    const blindPreview = (await runtime.modules.call("user", "keelbay_blind_preview", {
      grantId: grant.id,
      idempotencyKey: "v28-blind-seal-1",
    })) as { preview: string };
    const blindJob = (await runtime.modules.call("user", "keelbay_blind_seal", {
      grantId: grant.id,
      idempotencyKey: "v28-blind-seal-1",
      preview: blindPreview.preview,
    })) as { id: string };
    await tick();

    // 1) Start with an `independent` plan (zero attempts executed yet)
    const plan = await apiOk<{ workId: string; revision: number }>("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      title: "V28 Upgrade To Blind",
      objective,
      completionPolicy: "delivery",
      autoDispatch: false,
      idempotencyKey: "v28-blind-init",
      steps: [
        { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] },
        {
          id: "review",
          title: "Independent Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "independent",
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });

    // 2) Legitimate upgrade `independent -> blind` before any execution -> 200 OK!
    const upgradeRes = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: plan.revision,
      mode: "edit",
      idempotencyKey: "v28-blind-upgrade",
      steps: [
        {
          id: "review",
          title: "Blind Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJob.id,
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });
    expect(upgradeRes.status).toBe(200);

    const wgBlind = await apiOk<WorkGetPayload>("/api/tools/keelbay_work_get", { workId: plan.workId });
    const blindRev = wgBlind.revision;
    expect(wgBlind.steps.find((s) => s.id === "review")?.reviewMode).toBe("blind");

    // 3) Downgrade `blind -> independent` -> 422 review_downgrade
    const downToIndep = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "edit",
      idempotencyKey: "v28-blind-down-indep",
      steps: [
        {
          id: "review",
          title: "Downgraded Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "independent",
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });
    expect(downToIndep.status).toBe(422);
    expect(downToIndep.text).toContain("review_downgrade");

    // 4) Downgrade `blind -> self` -> 422 review_downgrade
    const downToSelf = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "edit",
      idempotencyKey: "v28-blind-down-self",
      steps: [
        {
          id: "review",
          title: "Self Review",
          effect: "local",
          assignee: sProd.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "self",
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });
    expect(downToSelf.status).toBe(422);
    expect(downToSelf.text).toContain("review_downgrade");

    // 5) Delete `blind` review step -> 422 review_downgrade
    const deleteBlind = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "edit",
      remove: ["review"],
      idempotencyKey: "v28-blind-delete",
      steps: [],
    });
    expect(deleteBlind.status).toBe(422);
    expect(deleteBlind.text).toContain("review_downgrade");

    // 6) `mode="replace"` dropping `blind` review step -> 422 review_downgrade
    const replaceBlind = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "replace",
      objective,
      completionPolicy: "delivery",
      autoDispatch: false,
      idempotencyKey: "v28-blind-replace-drop",
      steps: [{ id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] }],
    });
    expect(replaceBlind.status).toBe(422);
    expect(replaceBlind.text).toContain("review_downgrade");

    // 7) Clause B Blind Detachment: keep `review` as `blind` pointed at `dummy/noop`, and even assign `(p1, draft)`
    // to a weaker `independent` step `review2` (rank 1 < rank 2) -> 422 review_downgrade!
    const detachBlindToWeaker = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "edit",
      idempotencyKey: "v28-blind-detach-weaker",
      steps: [
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "review",
          title: "Blind Dummy",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJob.id,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
        {
          id: "review2",
          title: "Weaker Independent Draft Review",
          effect: "local",
          assignee: sRev2.id,
          produces: ["verdict2"],
          requireInputReview: true,
          reviewMode: "independent",
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });
    expect(detachBlindToWeaker.status).toBe(422);
    expect(detachBlindToWeaker.text).toContain("review_downgrade");

    // 8) Legitimate non-review edit on `p1` preserving `blind` step `review` -> 200 OK
    const validEditWithBlind = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: blindRev,
      mode: "edit",
      idempotencyKey: "v28-blind-valid-p1-edit",
      steps: [{ id: "p1", title: "Produce v2", effect: "local", assignee: sProd.id, produces: ["draft"] }],
    });
    expect(validEditWithBlind.status).toBe(200);
  });

  it("Clause B & C [UNIT]: bindReviews fails closed when work drops rule while reviewed producer survives, and allows removal when producer output itself is removed", () => {
    const makeStep = (id: string, produces: Step["produces"], reviewMode?: Step["reviewMode"]): Step => ({
      id,
      title: id,
      assignee: { sessionId: `s_${id}`, epoch: 1, membershipEpoch: 1 },
      produces,
      revision: 1,
      ...(reviewMode ? { reviewMode, requireInputReview: true as const } : {}),
    });

    const ruleData = { edges: [{ to: "review", stepId: "p1", item: "draft" }] };
    const planRules: Rules = {
      versions: [1],
      resolve: () => undefined,
      inputs: (work, step) => {
        const data = work.rule?.data as { edges: Array<{ to: string; stepId: string; item: string }> } | undefined;
        return (data?.edges ?? [])
          .filter((e) => e.to === step.id)
          .map((e) => ({ stepId: e.stepId, item: e.item }));
      },
      dependencies: () => [],
      dependents: (_w, changed) => changed,
      automatic: () => false,
    };

    const host = {
      service: <T>(name: string): T | undefined => (name === "plan" ? (planRules as unknown as T) : undefined),
    } as unknown as Host;
    const tx = {} as unknown as UnitOfWork;

    const previous: Work = {
      workId: "w_unit",
      revision: 1,
      roomId: "r_unit",
      owner: "user",
      objective: "Unit check",
      steps: [makeStep("p1", [{ name: "draft", kind: "file" }]), makeStep("review", ["verdict"], "independent")],
      rule: { module: "plan", version: 1, data: ruleData },
      attempts: [],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };

    // Dropping `work.rule` while `p1` still produces `{ name: "draft", kind: "file" }` -> 422 review_downgrade
    const droppedRuleWork: Work = {
      ...previous,
      revision: 2,
      rule: undefined,
    };
    expect(() => bindReviews(host, tx, droppedRuleWork, previous)).toThrow("review_downgrade");

    // Replacing producer output (`p1` no longer produces `"draft"`) while keeping `review` independent -> allowed!
    const replacedProducerOutputWork: Work = {
      ...previous,
      revision: 2,
      steps: [makeStep("p1", ["different_artifact"]), makeStep("review", ["verdict"], "independent")],
      rule: { module: "plan", version: 1, data: { edges: [{ to: "review", stepId: "p1", item: "different_artifact" }] } },
    };
    expect(() => bindReviews(host, tx, replacedProducerOutputWork, previous)).not.toThrow();
  });
});
