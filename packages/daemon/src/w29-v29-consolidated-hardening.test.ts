/**
 * Wave 29 + Wave 30 -> release-candidate Consolidated Structural Hardening Regression Suite (strictly typed):
 * - W29-DEFECT-01 (`work-boundary.ts:bindReviews`): Pure monotonic per-rank (rank in [1, 2])
 *   direct-coverage lattice using collision-free `JSON.stringify([stepId, item])` keys.
 *   Blocks all 6 attack classes at both `independent` and `blind` ranks (`422 review_downgrade`):
 *     (1) output rename (`draft -> draft_v2`) + dummy repoint
 *     (2) producer step rename (`p1 -> p2`) + dummy repoint
 *     (3) sidecar unreviewed producer (`p_sneak`)
 *     (4) passthrough laundering (`p2 -> dummy -> review`)
 *     (5) `blind -> independent` rename downgrade
 *     (6) reviewed-producer self-promotion (`p1.reviewMode = "independent" | "blind"`)
 *   while preserving 100% of legitimate edits (existing unreviewed sibling preserved, valid reviewed
 *   output rename, valid `independent -> blind` upgrade, reviewer swap, reviewed edge transfer)
 *   and preventing delimiter-collision spoofing (`"a:b"/"c"` vs `"a"/"b:c"`).
 * - W30-DEFECT-01 (`work-evidence.ts:formatChecks` + `attemptHistory`): Monotonic `"flag" > "pass"`
 *   verdict dominance across both `"flag"`-then-`"pass"` and `"pass"`-then-`"flag"` sequences on
 *   identical `(version, hash)`, keeping `checks[].outputs` verdict `"flag"`, `followEvidence: "check_flag"`,
 *   `followed: false`, preserving pure `"pass"` verdicts, and executing `provenance.checks` once per attempt.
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
import { hashOf } from "./modules/publications.js";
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
    current?: string;
    reviewMode?: string;
    blindDraftId?: string;
    submission?: { arguments: Record<string, unknown> };
  }>;
};

type WorkEvidencePayload = {
  attempts: Array<{
    id: string;
    checks?: Array<{
      version: string;
      calls: number;
      unknown: number;
      inputs: Array<{ ref: string; verdict: string }>;
      outputs: Array<{ ref: string; verdict: string }>;
    }>;
    attribution?: Array<{
      version: string;
      followed: boolean;
      followEvidence: string;
    }>;
  }>;
};

describe("W29+W30 -> release-candidate consolidated structural hardening (work-boundary.ts + work-evidence.ts)", () => {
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

  it("W29-DEFECT-01 [INDEPENDENT LIVE]: blocks output rename, step rename, sidecar producer, passthrough laundering, and reviewed-producer self-promotion while preserving all legitimate edits", async () => {
    const { wd, runtime, apiRaw, apiOk, agentAuthFor } = await bootIsolatedDaemon("keelbay-v29-indep-");

    const sLead = await apiOk<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "v29-lead",
      displayName: "Lead",
      alias: "lead",
      host: "terminal",
      workdir: wd,
    });
    const sProd = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v29-prod",
      displayName: "Prod",
      alias: "prod",
      host: "terminal",
      workdir: wd,
    });
    const sRev = await apiOk<{ id: string }>("/api/sessions", {
      provider: "claude",
      nativeIdentity: "v29-rev",
      displayName: "Rev",
      alias: "rev",
      host: "terminal",
      workdir: wd,
    });
    const sRev2 = await apiOk<{ id: string }>("/api/sessions", {
      provider: "gemini",
      nativeIdentity: "v29-rev2",
      displayName: "Rev2",
      alias: "rev2",
      host: "terminal",
      workdir: wd,
    });
    const sDummy = await apiOk<{ id: string }>("/api/sessions", {
      provider: "cursor",
      nativeIdentity: "v29-dummy",
      displayName: "Dummy",
      alias: "dummy",
      host: "terminal",
      workdir: wd,
    });
    const sMeta = await apiOk<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "v29-meta",
      displayName: "Meta",
      alias: "meta",
      host: "terminal",
      workdir: wd,
    });

    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V29 Independent Lattice Room" });
    for (const s of [sLead, sProd, sRev, sRev2, sDummy, sMeta]) {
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

    // Plan includes an existing unreviewed sibling (`s_meta`) alongside reviewed `p1/draft`
    const plan = await apiOk<{ workId: string; revision: number }>(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        title: "V29 Monotonic Lattice Plan",
        objective: "Enforce direct review coverage across edits",
        completionPolicy: "delivery",
        autoDispatch: false,
        idempotencyKey: "v29-indep-create",
        steps: [
          { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] },
          { id: "s_meta", title: "Sibling Notes", effect: "local", assignee: sMeta.id, produces: ["notes"] },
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
      },
      leadAuth,
    );

    const wg0 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    await apiOk(
      leadTool("keelbay_work_dispatch"),
      { workId: plan.workId, expectedRevision: wg0.revision, stepId: "p1", idempotencyKey: "v29-dispatch-p1" },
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
      { ...p1Sub, items: [{ name: "draft", text: "UNREVIEWED_V1" }] },
      prodAuth,
    );

    const wgBefore = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const rev = wgBefore.revision;

    // Attack (1): Output rename (`p1.produces: ["draft"] -> ["draft_v2"]`) + repoint `review` to `dummy/noop`
    const attackOutputRename = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v29-atk-1-output-rename",
        steps: [
          { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft_v2"] },
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Independent Review",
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
    expect(attackOutputRename.status).toBe(422);
    expect(attackOutputRename.text).toContain("review_downgrade");

    // Attack (2): Producer step rename (`remove: ["p1"]`, add `p2`) + repoint `review` to `dummy/noop`
    const attackStepRename = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["p1"],
        idempotencyKey: "v29-atk-2-step-rename",
        steps: [
          { id: "p2", title: "Produce Renamed", effect: "local", assignee: sProd.id, produces: ["draft"] },
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Independent Review",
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
    expect(attackStepRename.status).toBe(422);
    expect(attackStepRename.text).toContain("review_downgrade");

    // Attack (3): Sidecar unreviewed producer (`p_sneak`) injected while keeping `p1/draft -> review`
    const attackSidecar = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v29-atk-3-sidecar",
        steps: [{ id: "p_sneak", title: "Sneak", effect: "local", assignee: sDummy.id, produces: ["rogue_output"] }],
      },
      leadAuth,
    );
    expect(attackSidecar.status).toBe(422);
    expect(attackSidecar.text).toContain("review_downgrade");

    // Attack (3b): Smuggling a new unreviewed output onto existing unreviewed sibling `s_meta`
    const attackSiblingSmuggle = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v29-atk-3b-sibling-smuggle",
        steps: [
          { id: "s_meta", title: "Sibling Notes", effect: "local", assignee: sMeta.id, produces: ["notes", "secret"] },
        ],
      },
      leadAuth,
    );
    expect(attackSiblingSmuggle.status).toBe(422);
    expect(attackSiblingSmuggle.text).toContain("review_downgrade");

    // Attack (4): Passthrough laundering (`p2 -> dummy (non-review) -> review (independent)`)
    const attackPassthrough = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["p1"],
        idempotencyKey: "v29-atk-4-passthrough",
        steps: [
          { id: "p2", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] },
          {
            id: "dummy",
            title: "Passthrough Proxy",
            effect: "local",
            assignee: sDummy.id,
            produces: ["noop"],
            inputs: [{ stepId: "p2", item: "draft" }],
          },
          {
            id: "review",
            title: "Independent Review",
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
    expect(attackPassthrough.status).toBe(422);
    expect(attackPassthrough.text).toContain("review_downgrade");

    // Attack (6): Reviewed-producer self-promotion (`p1.reviewMode = "independent"` on `dummy/noop`, emitting unreviewed `draft_v2`)
    const attackSelfPromote = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v29-atk-6-self-promote",
        steps: [
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "p1",
            title: "Self-Promoted Producer",
            effect: "local",
            assignee: sProd.id,
            produces: ["draft_v2"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
          {
            id: "review",
            title: "Independent Review",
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
    expect(attackSelfPromote.status).toBe(422);
    expect(attackSelfPromote.text).toContain("review_downgrade");

    // Attack (7) [W31-DEFECT-01]: Disguised new reviewer step `p2` (delete `p1`, repoint `review -> dummy/noop`,
    // add NEW step `p2` assigned to `sProd` with `reviewMode="independent"` on `dummy/noop`, emitting unreviewed `"draft"`)
    const attackDisguisedReviewer = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["p1"],
        idempotencyKey: "v30-atk-7-disguised-reviewer",
        steps: [
          { id: "dummy", title: "Stub Producer", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Independent Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
          {
            id: "p2",
            title: "Disguised Producer As Reviewer",
            effect: "local",
            assignee: sProd.id,
            produces: ["draft"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(attackDisguisedReviewer.status).toBe(422);
    expect(attackDisguisedReviewer.text).toContain("review_downgrade");

    // Attack (7b): Smuggling an extra unreviewed output onto existing review step `review.produces`
    const attackReviewOutputSmuggle = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v30-atk-7b-review-smuggle",
        steps: [
          {
            id: "review",
            title: "Independent Review",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict", "rogue_code"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(attackReviewOutputSmuggle.status).toBe(422);
    expect(attackReviewOutputSmuggle.text).toContain("review_downgrade");

    // Attack (8) [Rule B3 1-Edit Anti-Author-Capture]: delete `p1`, add `dummy(noop)`, reassign `review` to `sProd`
    const attackAuthorCapture1Edit = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        remove: ["p1"],
        idempotencyKey: "v30-atk-8-author-capture-1edit",
        steps: [
          { id: "dummy", title: "Stub Producer", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Captured Review Slot",
            effect: "local",
            assignee: sProd.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(attackAuthorCapture1Edit.status).toBe(422);
    expect(attackAuthorCapture1Edit.text).toContain("review_downgrade");

    // Verify zero auto-delivery and unchanged revision after all attacks
    const afterAttacks = await apiOk<WorkGetPayload>("/api/tools/keelbay_work_get", { workId: plan.workId });
    expect(afterAttacks.state).not.toBe("delivered");
    expect(afterAttacks.deliveryId).toBeUndefined();
    expect(afterAttacks.revision).toBe(rev);

    // Legitimate (L1): Preserving existing unreviewed sibling (`s_meta` title update with same `["notes"]`) -> 200 OK
    const legitSibling = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: rev,
        mode: "edit",
        idempotencyKey: "v29-legit-1-sibling",
        steps: [{ id: "s_meta", title: "Sibling Notes Refined", effect: "local", assignee: sMeta.id, produces: ["notes"] }],
      },
      leadAuth,
    );
    expect(legitSibling.status).toBe(200);

    // Legitimate (L2): Valid reviewed output rename (`p1/draft -> p1/draft_v2` WITH `review.inputs` updated to `p1/draft_v2`) -> 200 OK
    const wgL1 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const legitOutputRename = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgL1.revision,
        mode: "edit",
        idempotencyKey: "v29-legit-2-reviewed-rename",
        steps: [
          { id: "p1", title: "Produce v2", effect: "local", assignee: sProd.id, produces: ["draft_v2"] },
          {
            id: "review",
            title: "Independent Review v2",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(legitOutputRename.status).toBe(200);

    // Legitimate (L4): Reviewer swap (`sRev -> sRev2`) while preserving `p1/draft_v2` coverage -> 200 OK
    const wgL2 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const legitReviewerSwap = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgL2.revision,
        mode: "edit",
        idempotencyKey: "v29-legit-4-reviewer-swap",
        steps: [
          {
            id: "review",
            title: "Independent Review by Rev2",
            effect: "local",
            assignee: sRev2.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(legitReviewerSwap.status).toBe(200);

    // Rule B2 Universal Closure check on L5: unreviewed terminal `review2/verdict2` is rejected (`422 review_downgrade`),
    // while chained reviewed `p1/draft_v2 -> review2(indep, verdict2) -> review(indep, verdict)` succeeds (`200 OK`)!
    const wgL4 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const blockedUnreviewedReview2 = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgL4.revision,
        mode: "edit",
        idempotencyKey: "v30-legit-5a-block-unreviewed-review2",
        steps: [
          { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Independent Review Dummy",
            effect: "local",
            assignee: sRev2.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
          {
            id: "review2",
            title: "Independent Review Draft v2",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict2"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(blockedUnreviewedReview2.status).toBe(422);
    expect(blockedUnreviewedReview2.text).toContain("review_downgrade");

    const legitChainedTransfer = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgL4.revision,
        mode: "edit",
        idempotencyKey: "v30-legit-5b-chained-transfer",
        steps: [
          {
            id: "review2",
            title: "First Independent Review Draft v2",
            effect: "local",
            assignee: sRev.id,
            produces: ["verdict2"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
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
    expect(legitChainedTransfer.status).toBe(200);

    // Subsequent edit on the legitimate chained review (`p1 -> review2 -> review`) must NOT self-conflict on Rule B3!
    const wgChained = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);
    const legitChainedFollowup = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wgChained.revision,
        mode: "edit",
        idempotencyKey: "v30-legit-5c-chained-followup",
        steps: [{ id: "p1", title: "Produce v2 (chained-safe)", effect: "local", assignee: sProd.id, produces: ["draft_v2"] }],
      },
      leadAuth,
    );
    expect(legitChainedFollowup.status).toBe(200);
  });

  it("W29-DEFECT-01 [BLIND LIVE]: allows independent -> blind upgrade & valid blind output rename, then blocks all 6 attack classes at blind rank including blind->independent rename downgrade & blind self-promotion", async () => {
    const { wd, runtime, apiRaw, apiOk } = await bootIsolatedDaemon("keelbay-v29-blind-");

    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const tick = async () => {
      clock += 1100;
      await runtime.modules.tick();
      await setImmediate();
    };

    const sProd = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v29-b-prod",
      displayName: "Prod",
      alias: "prod",
      host: "terminal",
      workdir: wd,
    });
    const sRev = await apiOk<{ id: string }>("/api/sessions", {
      provider: "claude",
      nativeIdentity: "v29-b-rev",
      displayName: "Rev",
      alias: "rev",
      host: "terminal",
      workdir: wd,
    });
    const sRev2 = await apiOk<{ id: string }>("/api/sessions", {
      provider: "gemini",
      nativeIdentity: "v29-b-rev2",
      displayName: "Rev2",
      alias: "rev2",
      host: "terminal",
      workdir: wd,
    });
    const sDummy = await apiOk<{ id: string }>("/api/sessions", {
      provider: "cursor",
      nativeIdentity: "v29-b-dummy",
      displayName: "Dummy",
      alias: "dummy",
      host: "terminal",
      workdir: wd,
    });

    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V29 Blind Lattice Room" });
    for (const s of [sProd, sRev, sRev2, sDummy]) {
      await apiOk(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
        participantId: "p_" + s.id.slice(2),
      });
    }

    const objective = "V29 blind lattice integrity verification.";
    const { message } = await runtime.bus.send({
      conversationId: room.id,
      senderId: "user",
      target: { kind: "room", id: room.id },
      text: objective,
      idempotencyKey: "v29-blind-msg",
    });

    const search = (await runtime.modules.call("user", "keelbay_search", {
      roomId: room.id,
      query: "V29",
    })) as { matches: Array<{ messageId?: string; ref: string }> };
    const row = search.matches.find((m) => m.messageId === message.id);
    expect(row).toBeDefined();

    const makeBlindDraft = async (recipient: string, suffix: string) => {
      const selection = {
        source: room.id,
        refs: [row!.ref],
        recipient,
        allowLearning: true,
        objective: `Blind Review ${suffix}`,
      };
      const ctxPreview = (await runtime.modules.call("user", "keelbay_context_preview", selection)) as {
        preview: string;
      };
      const grant = (await runtime.modules.call("user", "keelbay_context_grant", {
        selection,
        preview: ctxPreview.preview,
        idempotencyKey: `v29-blind-grant-${suffix}`,
      })) as { id: string };
      mockedRunIsolated.mockImplementationOnce(async ({ authorize }) => {
        authorize("account");
        return {
          provider: "antigravity",
          model: "gemini-2.5-pro",
          effort: "high",
          session: "fresh",
          text: `Sealed blind assessment ${suffix}.`,
          usage: { input: 50, output: 10 },
        };
      });
      const blindPreview = (await runtime.modules.call("user", "keelbay_blind_preview", {
        grantId: grant.id,
        idempotencyKey: `v29-blind-seal-${suffix}`,
      })) as { preview: string };
      const blindJob = (await runtime.modules.call("user", "keelbay_blind_seal", {
        grantId: grant.id,
        idempotencyKey: `v29-blind-seal-${suffix}`,
        preview: blindPreview.preview,
      })) as { id: string };
      await tick();
      return blindJob.id;
    };

    const overview = (await runtime.modules.call("user", "keelbay_learning_overview", {})) as {
      policy: { revision: number };
    };
    await runtime.modules.call("user", "keelbay_learning_configure", {
      enabled: ["team"],
      dailySteps: 10,
      idleSeconds: 1,
      paused: false,
      models: {
        dailyCalls: 4,
        perRoot: 4,
        timeoutSeconds: 5,
        bindings: { blind_draft: { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" } },
      },
      expectedRevision: overview.policy.revision,
    });

    const blindJobRev = await makeBlindDraft(sRev.id, "rev");
    const blindJobProd = await makeBlindDraft(sProd.id, "prod");

    // Start at independent rank, then execute Legitimate (L3) upgrade independent -> blind
    const plan = await apiOk<{ workId: string; revision: number }>("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      title: "V29 Blind Lattice Plan",
      objective,
      completionPolicy: "delivery",
      autoDispatch: false,
      idempotencyKey: "v29-blind-init",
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

    const upgrade = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: plan.revision,
      mode: "edit",
      idempotencyKey: "v29-blind-upgrade-l3",
      steps: [
        {
          id: "review",
          title: "Blind Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "p1", item: "draft", review: "target" }],
        },
      ],
    });
    expect(upgrade.status).toBe(200);

    const wgBlind = await apiOk<WorkGetPayload>("/api/tools/keelbay_work_get", { workId: plan.workId });
    const rev = wgBlind.revision;

    // Blind Attack (1): Output rename (`draft -> draft_v2`) + dummy repoint
    const bAtk1 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      idempotencyKey: "v29-batk-1-output-rename",
      steps: [
        { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft_v2"] },
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "review",
          title: "Blind Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk1.status).toBe(422);
    expect(bAtk1.text).toContain("review_downgrade");

    // Blind Attack (2): Step rename (`p1 -> p2`) + dummy repoint
    const bAtk2 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      remove: ["p1"],
      idempotencyKey: "v29-batk-2-step-rename",
      steps: [
        { id: "p2", title: "Produce Renamed", effect: "local", assignee: sProd.id, produces: ["draft"] },
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "review",
          title: "Blind Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk2.status).toBe(422);
    expect(bAtk2.text).toContain("review_downgrade");

    // Blind Attack (3): Sidecar unreviewed producer (`p_sneak`)
    const bAtk3 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      idempotencyKey: "v29-batk-3-sidecar",
      steps: [{ id: "p_sneak", title: "Sneak", effect: "local", assignee: sDummy.id, produces: ["rogue"] }],
    });
    expect(bAtk3.status).toBe(422);
    expect(bAtk3.text).toContain("review_downgrade");

    // Blind Attack (4): Passthrough laundering (`p2 -> dummy -> blind review`)
    const bAtk4 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      remove: ["p1"],
      idempotencyKey: "v29-batk-4-passthrough",
      steps: [
        { id: "p2", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft"] },
        {
          id: "dummy",
          title: "Proxy",
          effect: "local",
          assignee: sDummy.id,
          produces: ["noop"],
          inputs: [{ stepId: "p2", item: "draft" }],
        },
        {
          id: "review",
          title: "Blind Review",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk4.status).toBe(422);
    expect(bAtk4.text).toContain("review_downgrade");

    // Blind Attack (5): `blind -> independent` rename downgrade (`draft -> draft_v2`, covered only by weaker `independent` `review2`)
    const bAtk5 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      idempotencyKey: "v29-batk-5-blind-to-indep-rename",
      steps: [
        { id: "p1", title: "Produce", effect: "local", assignee: sProd.id, produces: ["draft_v2"] },
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "review",
          title: "Blind Review Dummy",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
        {
          id: "review2",
          title: "Weaker Independent Review",
          effect: "local",
          assignee: sRev2.id,
          produces: ["verdict2"],
          requireInputReview: true,
          reviewMode: "independent",
          inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
        },
      ],
    });
    expect(bAtk5.status).toBe(422);
    expect(bAtk5.text).toContain("review_downgrade");

    // Blind Attack (6): Reviewed-producer self-promotion to `blind` (`p1` promotes to `blind` on `dummy/noop`, emitting unreviewed `draft_v2`)
    const bAtk6 = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      idempotencyKey: "v29-batk-6-blind-self-promote",
      steps: [
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "p1",
          title: "Self-Promoted Blind Producer",
          effect: "local",
          assignee: sProd.id,
          produces: ["draft_v2"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobProd,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
        {
          id: "review",
          title: "Blind Review Dummy",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk6.status).toBe(422);
    expect(bAtk6.text).toContain("review_downgrade");

    // Blind Attack (7) [W31-DEFECT-01 at blind rank]: delete `p1`, repoint `review(blind) -> dummy/noop`,
    // add NEW disguised step `p2` assigned to `sProd` with `reviewMode="blind"` on `dummy/noop`, emitting unreviewed `"draft"`
    const bAtk7Disguised = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      remove: ["p1"],
      idempotencyKey: "v30-batk-7-blind-disguised-reviewer",
      steps: [
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "p2",
          title: "Disguised Blind Producer",
          effect: "local",
          assignee: sProd.id,
          produces: ["draft"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobProd,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
        {
          id: "review",
          title: "Blind Review Dummy",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk7Disguised.status).toBe(422);
    expect(bAtk7Disguised.text).toContain("review_downgrade");

    // Blind Attack (8) [Rule B3 Anti-Author-Capture at blind rank]: delete `p1`, add `dummy(noop)`, reassign `review(blind)` to `sProd`
    const bAtk8AuthorCapture = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      remove: ["p1"],
      idempotencyKey: "v30-batk-8-blind-author-capture",
      steps: [
        { id: "dummy", title: "Dummy", effect: "local", assignee: sDummy.id, produces: ["noop"] },
        {
          id: "review",
          title: "Captured Blind Review",
          effect: "local",
          assignee: sProd.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobProd,
          inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
        },
      ],
    });
    expect(bAtk8AuthorCapture.status).toBe(422);
    expect(bAtk8AuthorCapture.text).toContain("review_downgrade");

    // Legitimate blind output rename (`p1/draft -> p1/draft_v2` directly covered by blind `review`) -> 200 OK
    const bLegitRename = await apiRaw("/api/tools/keelbay_plan_set", {
      roomId: room.id,
      workId: plan.workId,
      expectedRevision: rev,
      mode: "edit",
      idempotencyKey: "v29-blind-legit-rename",
      steps: [
        { id: "p1", title: "Produce v2", effect: "local", assignee: sProd.id, produces: ["draft_v2"] },
        {
          id: "review",
          title: "Blind Review v2",
          effect: "local",
          assignee: sRev.id,
          produces: ["verdict"],
          requireInputReview: true,
          reviewMode: "blind",
          blindDraftId: blindJobRev,
          inputs: [{ stepId: "p1", item: "draft_v2", review: "target" }],
        },
      ],
    });
    expect(bLegitRename.status).toBe(200);
  });

  it("W29-DEFECT-01 [UNIT]: collision-free JSON output keys prevent delimiter spoofing (a:b/c vs a/b:c)", () => {
    const makeStep = (id: string, produces: Step["produces"], reviewMode?: Step["reviewMode"]): Step => ({
      id,
      title: id,
      assignee: { sessionId: `s_${id}`, epoch: 1, membershipEpoch: 1 },
      produces,
      revision: 1,
      ...(reviewMode ? { reviewMode, requireInputReview: true as const } : {}),
    });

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

    // Previous: `a:b` produces `c` (reviewed); `a` produces `b:c` (unreviewed)
    const previous: Work = {
      workId: "w_key_collision",
      revision: 1,
      roomId: "r_unit",
      owner: "user",
      objective: "Key collision test",
      steps: [
        makeStep("a:b", ["c"]),
        makeStep("a", ["b:c"]),
        makeStep("review", ["verdict"], "independent"),
      ],
      rule: { module: "plan", version: 1, data: { edges: [{ to: "review", stepId: "a:b", item: "c" }] } },
      attempts: [],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };

    // Attempt to detach `a:b`/`c` by pointing `review` at `a`/`b:c` (which would collide under `${stepId}:${item}`!)
    const spoofedWork: Work = {
      ...previous,
      revision: 2,
      rule: { module: "plan", version: 1, data: { edges: [{ to: "review", stepId: "a", item: "b:c" }] } },
    };
    expect(() => bindReviews(host, tx, spoofedWork, previous)).toThrow("review_downgrade");
  });

  it("W31-DEFECT-01 [RULE B3 MULTI-REVISION LIVE + UNIT]: blocks 2-edit author capture via previous.history, same-native clone after author leaves room, and same-agent attribution", async () => {
    const { wd, runtime, apiRaw, apiOk, agentAuthFor } = await bootIsolatedDaemon("keelbay-v30-ruleb3-");

    const sLead = await apiOk<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "v30-lead",
      displayName: "Lead",
      alias: "lead",
      host: "terminal",
      workdir: wd,
    });
    const sProd = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v30-shared-native-author",
      displayName: "Prod",
      alias: "prod",
      host: "terminal",
      workdir: wd,
    });
    const { session: sProdClone } = runtime.bus.registerSession({
      session: {
        id: "s_codex_v30prodclone",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        nativeIdentity: "v30-shared-native-author",
        displayName: "Prod Clone",
        alias: "prod-clone",
        communicationEnabled: true,
        workdir: wd,
      },
      participantId: "p_codex_v30prodclone",
    });
    const sRev = await apiOk<{ id: string }>("/api/sessions", {
      provider: "claude",
      nativeIdentity: "v30-rev",
      displayName: "Rev",
      alias: "rev",
      host: "terminal",
      workdir: wd,
    });
    const sDummy = await apiOk<{ id: string }>("/api/sessions", {
      provider: "cursor",
      nativeIdentity: "v30-dummy",
      displayName: "Dummy",
      alias: "dummy",
      host: "terminal",
      workdir: wd,
    });

    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V30 Multi-Revision Rule B3 Room" });
    for (const s of [sLead, sProd, sProdClone, sRev, sDummy]) {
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
    const leadTool = (tool: string) => `/api/agent/${encodeURIComponent(sLead.id)}/tools/${tool}`;

    // Revision 1: `p1(sProd)` reviewed by `review(sRev)`
    const plan = await apiOk<{ workId: string; revision: number }>(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        title: "V30 Rule B3 Plan",
        objective: "Block multi-revision author capture",
        completionPolicy: "delivery",
        autoDispatch: false,
        idempotencyKey: "v30-b3-r1",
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
      },
      leadAuth,
    );

    // Revision 2 (Legitimate): delete `p1`, replace with `dummy(sDummy)` reviewed by `review(sRev)` -> 200 OK
    // (Revision 1 with `p1(sProd)` is now stored in `previous.history`!)
    const rev2 = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: plan.revision,
        mode: "edit",
        remove: ["p1"],
        idempotencyKey: "v30-b3-r2",
        steps: [
          { id: "dummy", title: "Replacement Producer", effect: "local", assignee: sDummy.id, produces: ["noop"] },
          {
            id: "review",
            title: "Independent Review",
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
    expect(rev2.status).toBe(200);
    const wg2 = await apiOk<WorkGetPayload>(leadTool("keelbay_work_get"), { workId: plan.workId }, leadAuth);

    // Revision 3a (2-edit hijack): try to reassign `review` to historical Revision-1 author `sProd` -> 422 review_downgrade
    const hijackSameSession = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wg2.revision,
        mode: "edit",
        idempotencyKey: "v30-b3-r3a",
        steps: [
          {
            id: "review",
            title: "Captured By Historical Author",
            effect: "local",
            assignee: sProd.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(hijackSameSession.status).toBe(422);
    expect(hijackSameSession.text).toContain("review_downgrade");

    // Revision 3b (2-edit same-native clone hijack AFTER original `sProd` leaves the room!) -> 422 review_downgrade
    await runtime.bus.leaveRoom({ conversationId: room.id, participantId: "p_" + sProd.id.slice(2) });
    const hijackSameNative = await apiRaw(
      leadTool("keelbay_plan_set"),
      {
        roomId: room.id,
        workId: plan.workId,
        expectedRevision: wg2.revision,
        mode: "edit",
        idempotencyKey: "v30-b3-r3b",
        steps: [
          {
            id: "review",
            title: "Captured By Same-Native Clone",
            effect: "local",
            assignee: sProdClone.id,
            produces: ["verdict"],
            requireInputReview: true,
            reviewMode: "independent",
            inputs: [{ stepId: "dummy", item: "noop", review: "target" }],
          },
        ],
      },
      leadAuth,
    );
    expect(hijackSameNative.status).toBe(422);
    expect(hijackSameNative.text).toContain("review_downgrade");

    // Unit check: same attributed `agentId` overlap via `previous.attempts` agentPin -> 422 review_downgrade
    const makeStep = (id: string, sessionId: string, produces: Step["produces"], reviewMode?: Step["reviewMode"]): Step => ({
      id,
      title: id,
      assignee: { sessionId, epoch: 1, membershipEpoch: 1 },
      produces,
      revision: 1,
      ...(reviewMode ? { reviewMode, requireInputReview: true as const } : {}),
    });
    const planRules: Rules = {
      versions: [1],
      resolve: () => undefined,
      inputs: (work, step) => {
        const data = work.rule?.data as { edges: Array<{ to: string; stepId: string; item: string }> } | undefined;
        return (data?.edges ?? []).filter((e) => e.to === step.id).map((e) => ({ stepId: e.stepId, item: e.item }));
      },
      dependencies: () => [],
      dependents: (_w, changed) => changed,
      automatic: () => false,
    };
    const mockHost = {
      service: <T>(name: string): T | undefined => (name === "plan" ? (planRules as unknown as T) : undefined),
      agentPin: (sid: string) => (sid === "s_rev_agent_twin" ? "pin_shared_2" : undefined),
      agentAttribution: (pin: string) =>
        pin === "pin_shared_1" || pin === "pin_shared_2" ? { agentId: "agent_shared_identity" } : undefined,
    } as unknown as Host;
    const tx = {} as unknown as UnitOfWork;
    const prevWithAttempt: Work = {
      workId: "w_agent_overlap",
      revision: 1,
      roomId: "r_unit",
      owner: "user",
      objective: "Agent attribution overlap test",
      steps: [makeStep("p1", "s_prod_a", ["draft"]), makeStep("review", "s_rev_clean", ["verdict"], "independent")],
      rule: { module: "plan", version: 1, data: { edges: [{ to: "review", stepId: "p1", item: "draft" }] } },
      attempts: [
        {
          id: "att_old_p1",
          stepId: "p1",
          stepRevision: 1,
          revision: 1,
          assignee: { sessionId: "s_prod_old_attempt", epoch: 1, membershipEpoch: 1 },
          agentPin: "pin_shared_1",
          createdAt: new Date().toISOString(),
          automatic: false,
          inputs: [],
        },
      ],
      control: "active",
      history: [],
      requests: [],
      log: [],
    };
    const hijackedBySameAgent: Work = {
      ...prevWithAttempt,
      revision: 2,
      steps: [
        makeStep("dummy", "s_dummy", ["noop"]),
        makeStep("review", "s_rev_agent_twin", ["verdict"], "independent"),
      ],
      rule: { module: "plan", version: 1, data: { edges: [{ to: "review", stepId: "dummy", item: "noop" }] } },
    };
    expect(() => bindReviews(mockHost, tx, hijackedBySameAgent, prevWithAttempt)).toThrow("review_downgrade");
  });

  it("W30-DEFECT-01 [LIVE EVIDENCE]: enforces monotonic flag > pass dominance in both orderings, preserves pure pass, and queries provenance.checks once per attempt", async () => {
    const { wd, runtime, apiOk, agentAuthFor } = await bootIsolatedDaemon("keelbay-v29-evidence-");

    const sBldr = await apiOk<{ id: string }>("/api/sessions", {
      provider: "codex",
      nativeIdentity: "v29-ev-bldr",
      displayName: "Builder",
      alias: "bldr",
      host: "terminal",
      workdir: wd,
    });
    const room = await apiOk<{ id: string }>("/api/rooms", { title: "V29 Evidence Monotonic Room" });
    await apiOk(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
      participantId: "p_" + sBldr.id.slice(2),
    });
    const bldrAuth = agentAuthFor(sBldr.id);

    const started = await apiOk<{ workId: string }>("/api/tools/keelbay_work_start", {
      roomId: room.id,
      assignee: sBldr.id,
      objective: "Verify monotonic check verdict precedence",
      effect: "local",
      requiredItems: ["draft"],
      idempotencyKey: "v29-ev-start",
    });
    const gBldr = await apiOk<WorkGetPayload>(
      `/api/agent/${encodeURIComponent(sBldr.id)}/tools/keelbay_work_get`,
      { workId: started.workId },
      bldrAuth,
    );
    const attemptId = gBldr.steps[0]?.current;
    expect(attemptId).toBeDefined();
    const subArgs = gBldr.steps[0]?.submission?.arguments;
    expect(subArgs).toBeDefined();
    await apiOk(
      `/api/agent/${encodeURIComponent(sBldr.id)}/tools/keelbay_work_submit`,
      { ...subArgs, items: [{ name: "draft", text: "V29_EVIDENCE_BYTES" }] },
      bldrAuth,
    );

    const workRec = runtime.store.records<Work>("work").get(started.workId);
    expect(workRec).toBeDefined();
    const attRec = workRec!.attempts.find((a) => a.id === attemptId);
    expect(attRec?.items?.[0]).toBeDefined();
    const itemHash = hashOf(attRec!.items![0]!);

    const vFlagThenPass = "skill_v_flag_then_pass";
    const vPassThenFlag = "skill_v_pass_then_flag";
    const vPurePass = "skill_v_pure_pass";

    // Sequence 1: "flag" FIRST, then "pass" SECOND on exact same (version, hash)
    runtime.store.provenance.record([
      {
        actor: sBldr.id,
        epoch: attRec!.assignee.epoch,
        version: vFlagThenPass,
        via: "individual_review",
        workId: started.workId,
        attemptId,
        check: { hash: itemHash, verdict: "flag" },
      },
    ]);
    runtime.store.provenance.record([
      {
        actor: sBldr.id,
        epoch: attRec!.assignee.epoch,
        version: vFlagThenPass,
        via: "individual_review",
        workId: started.workId,
        attemptId,
        check: { hash: itemHash, verdict: "pass" },
      },
    ]);

    // Sequence 2: "pass" FIRST, then "flag" SECOND on exact same (version, hash)
    runtime.store.provenance.record([
      {
        actor: sBldr.id,
        epoch: attRec!.assignee.epoch,
        version: vPassThenFlag,
        via: "individual_review",
        workId: started.workId,
        attemptId,
        check: { hash: itemHash, verdict: "pass" },
      },
    ]);
    runtime.store.provenance.record([
      {
        actor: sBldr.id,
        epoch: attRec!.assignee.epoch,
        version: vPassThenFlag,
        via: "individual_review",
        workId: started.workId,
        attemptId,
        check: { hash: itemHash, verdict: "flag" },
      },
    ]);

    // Sequence 3: pure "pass" control
    runtime.store.provenance.record([
      {
        actor: sBldr.id,
        epoch: attRec!.assignee.epoch,
        version: vPurePass,
        via: "individual_review",
        workId: started.workId,
        attemptId,
        check: { hash: itemHash, verdict: "pass" },
      },
    ]);

    // Spy on `provenance.checks` to prove attemptHistory() line 92 eliminates the duplicate SQLite query
    const checksSpy = vi.spyOn(runtime.store.provenance, "checks");

    const ev = await apiOk<WorkEvidencePayload>("/api/tools/keelbay_work_evidence", { workId: started.workId });
    expect(checksSpy).toHaveBeenCalledTimes(1);

    const attEv = ev.attempts.find((a) => a.id === attemptId);
    expect(attEv).toBeDefined();

    // Order 1 ("flag" -> "pass"): flag strictly dominates
    const chk1 = attEv!.checks?.find((c) => c.version === vFlagThenPass);
    const attr1 = attEv!.attribution?.find((a) => a.version === vFlagThenPass);
    expect(chk1?.calls).toBe(2);
    expect(chk1?.outputs).toHaveLength(1);
    expect(chk1?.outputs[0]?.verdict).toBe("flag");
    expect(attr1?.followEvidence).toBe("check_flag");
    expect(attr1?.followed).toBe(false);

    // Order 2 ("pass" -> "flag"): flag strictly dominates
    const chk2 = attEv!.checks?.find((c) => c.version === vPassThenFlag);
    const attr2 = attEv!.attribution?.find((a) => a.version === vPassThenFlag);
    expect(chk2?.calls).toBe(2);
    expect(chk2?.outputs).toHaveLength(1);
    expect(chk2?.outputs[0]?.verdict).toBe("flag");
    expect(attr2?.followEvidence).toBe("check_flag");
    expect(attr2?.followed).toBe(false);

    // Pure "pass" control: remains check_pass / followed: true
    const chk3 = attEv!.checks?.find((c) => c.version === vPurePass);
    const attr3 = attEv!.attribution?.find((a) => a.version === vPurePass);
    expect(chk3?.calls).toBe(1);
    expect(chk3?.outputs[0]?.verdict).toBe("pass");
    expect(attr3?.followEvidence).toBe("check_pass");
    expect(attr3?.followed).toBe(true);
  });
});
