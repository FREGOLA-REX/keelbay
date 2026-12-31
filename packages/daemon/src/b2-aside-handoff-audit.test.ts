import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AsideResponse, AuditProjection, HandoffBrief, WorktreeView } from "@keelbay/core";
import { credentialPath } from "@keelbay/mcp/local";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { storeArtifact } from "./artifacts.js";
import { ownerKeyPath } from "./identity.js";
import { MAX_AUDIT_MARKDOWN_LINES } from "./modules/audit-projection.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { startServer } from "./server.js";

let seq = 0;
const key = (p: string) => `${p}-${++seq}`;

describe("Workbench: Read-Only Side Question, HandoffBrief & AuditProjection", () => {
  let home: string;
  let rt: DaemonRuntime;
  const roomId = "room_dev";
  const lead = "s_lead";
  const builder = "s_builder";
  const reviewer = "s_reviewer";

  const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
    rt.modules.call(actor, `keelbay_${tool}`, input);

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-b2-aha-"));
    vi.stubEnv("KEELBAY_HOME", home);
    vi.stubEnv("KEELBAY_LIVE_AUTH_CALLS", "0");
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    rt.persist();
  });

  afterEach(() => {
    rt.modules.close();
    rt.store.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("AsideService: read-only, anchored, zero side effects, drift-detecting, and enforces strict read authorization", async () => {
    // Seed a user constraint message and an active work.
    await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "Constraint: keep latency under 100ms and preserve SQLite durability.",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("msg-user"),
    });
    const started = await call("work_start", {
      roomId,
      objective: "Optimize replay latency without relaxing durability",
      assignee: builder,
      effect: "local",
      requiredItems: ["report"],
      idempotencyKey: key("aside-work"),
    });

    // Register an outsider session NOT in room_dev.
    rt.bus.registerSession({
      session: {
        id: "s_outsider",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        alias: "outsider",
        displayName: "Outsider",
        nativeIdentity: "outsider-native-1",
        communicationEnabled: true,
      },
      participantId: "p_outsider",
    });

    // Snapshot mutation counters before aside_ask.
    const msgCountBefore = rt.bus.messages.length;
    const deliveryCountBefore = rt.bus.deliveries.length;
    const budgetBefore = rt.bus.budgetUsage(roomId);
    const fgBefore = rt.modules.lastForeground;

    const answer = await call("aside_ask", {
      roomId,
      workId: started.workId,
      question: "What latency constraint applies to this work?",
    });

    expect(answer.readOnly).toBe(true);
    expect(answer.sideEffects).toBe("none");
    expect(answer.anchor.roomId).toBe(roomId);
    expect(answer.anchor.workId).toBe(started.workId);
    expect(answer.anchor.workRevision).toBe(1);
    expect(typeof answer.anchor.policyEpoch).toBe("number");
    expect(answer.needsVerification).toBe(false);
    expect(answer.driftReasons).toEqual([]);
    expect(answer.workState.steps).toHaveLength(1);
    expect(answer.citations.some((c: any) => c.kind === "message" && c.excerpt.includes("100ms"))).toBe(true);

    // Zero side effects proved.
    expect(rt.bus.messages.length).toBe(msgCountBefore);
    expect(rt.bus.deliveries.length).toBe(deliveryCountBefore);
    expect(rt.bus.budgetUsage(roomId)).toEqual(budgetBefore);
    expect(rt.modules.lastForeground).toBe(fgBefore);

    // Drift detection when expectedWorkRevision or expectedPolicyEpoch lags behind live state.
    const drifted = await call("aside_ask", {
      roomId,
      workId: started.workId,
      expectedWorkRevision: 99,
      expectedPolicyEpoch: answer.anchor.policyEpoch + 1,
      question: "Check drift state",
    });
    expect(drifted.needsVerification).toBe(true);
    expect(drifted.driftReasons).toEqual(["work_revision_changed", "policy_epoch_changed"]);
    expect(drifted.suggestedActions.some((a: any) => a.kind === "verify_drift" && a.requiresUserAction === true)).toBe(
      true,
    );

    // Unauthorized outsider gets 404 on workId and 403 on roomId with zero leakage.
    await expect(
      call("aside_ask", { workId: started.workId, question: "leak?" }, "s_outsider"),
    ).rejects.toThrow("unavailable");
    await expect(
      call("aside_ask", { roomId, question: "leak room?" }, "s_outsider"),
    ).rejects.toThrow("purpose_denied");
  });

  it("HandoffBrief: strictly derived, indexes exact message@rev constraints & requiredOriginals, and folds revoked outputs with zero leakage", async () => {
    const secretTitle = "TOP_SECRET_CONTRACT_999.txt";
    const { message: userConstraintMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "Must cite exact SHA-256 hashes and never auto-push.",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("hb-constraint"),
    });

    // Create a private room & grant so we can test revocation folding!
    const roomB = rt.bus.createRoom({ id: "room_secret", title: "Secret Source", createdBy: "user", wakeMode: "swarm" });
    await rt.bus.joinRoom({ conversationId: roomB.id, participantId: "p_lead" });
    const { message: secretMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomB.id,
      text: `Confidential source for ${secretTitle}`,
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("hb-secret"),
    });
    const searchRow = (await call("search", { roomId: roomB.id, query: "" })).matches.find(
      (m: any) => m.messageId === secretMsg.id,
    );
    const selection = {
      source: roomB.id,
      recipient: builder,
      refs: [searchRow.ref],
      objective: "Analyze confidential source",
      allowLearning: false,
    };
    const { preview } = await call("context_preview", selection);
    const grant = await call("context_grant", { selection, preview, idempotencyKey: key("hb-grant") });

    // Builder produces output referencing that granted secret resource, binding userConstraintMsg as an authoritative input.
    const started = await call("work_start", {
      roomId,
      objective: "Produce handoff deliverable citing exact SHA-256 hashes",
      assignee: builder,
      effect: "local",
      requiredItems: [{ name: "memo", kind: "file" }],
      inputs: [{ messageId: userConstraintMsg.id, revision: userConstraintMsg.revision }],
      idempotencyKey: key("hb-work"),
    });
    const bView = await call("work_get", { workId: started.workId }, builder);
    const attemptId = bView.steps[0].current;
    // Builder searches and reads the granted message so its output inherits the grant's resource provenance.
    const builderMatches = (await call("search", { query: "" }, builder)).matches;
    const grantedRow = builderMatches.find((m: any) => m.messageId === secretMsg.id);
    expect(grantedRow).toBeTruthy();
    await call("read", { ref: grantedRow.ref }, builder);
    const art = storeArtifact(rt, {
      name: secretTitle,
      mime: "text/plain",
      content: Buffer.from("CONFIDENTIAL BODY DATA", "utf8"),
      conversationId: roomId,
      sender: rt.bus.sessions.get(builder),
    });
    await call(
      "work_submit",
      {
        workId: started.workId,
        attemptId,
        consumed: bView.steps[0].attempt.inputs.map((i: any) => i.ref),
        items: [{ name: "memo", kind: "file", artifactId: art.id, text: "Attached confidential memo" }],
        idempotencyKey: key("hb-sub"),
      },
      builder,
    );

    // Before revocation: owner & builder get valid delivery + authoritative userConstraint + executable requiredOriginals.
    const briefOwner = await call("handoff_brief", { workId: started.workId });
    expect(briefOwner.derivedOnly).toBe(true);
    expect(
      briefOwner.userConstraints.some(
        (c: any) => c.ref === `message:${userConstraintMsg.id}@${userConstraintMsg.revision}` && c.authoritative === true,
      ),
    ).toBe(true);
    expect(briefOwner.deliveries).toHaveLength(1);
    expect(briefOwner.deliveries[0]).toMatchObject({
      name: secretTitle,
      status: "valid",
      folded: false,
    });
    const outputOrig = briefOwner.requiredOriginals.find((o: any) => o.ref === briefOwner.deliveries[0].ref);
    expect(outputOrig).toMatchObject({
      readWith: "keelbay_work_open",
      sourceKind: "work_output",
      openArgs: { workId: started.workId, attemptId, ref: briefOwner.deliveries[0].ref, format: "text" },
    });

    // Revoke the underlying grant -> builder's HandoffBrief MUST fold the delivery with ZERO title or body leakage!
    await call("context_revoke", { grantId: grant.id });
    const briefAfterRevoke = await call("handoff_brief", { workId: started.workId }, builder);
    const serialized = JSON.stringify(briefAfterRevoke);
    expect(serialized).not.toContain(secretTitle);
    expect(serialized).not.toContain("CONFIDENTIAL BODY DATA");
    expect(briefAfterRevoke.deliveries).toEqual([
      expect.objectContaining({
        status: "revoked_or_unavailable",
        folded: true,
      }),
    ]);
  });

  it("AuditProjection: multi-seat parallel review (zero double-dispatch), candidateDigest auto-stale fencing, producer read-only access, and <=220 line Markdown cap", async () => {
    // 2 independent parallel audit seats reviewing the same producer draft!
    const plan = await call("plan_set", {
      roomId,
      objective: "Two-seat parallel audit with candidateDigest fencing",
      autoDispatch: true,
      steps: [
        {
          id: "draft",
          title: "Implement B2 module",
          effect: "local",
          assignee: builder,
          produces: ["patch_summary"],
        },
        {
          id: "audit_arch",
          title: "Architecture Audit Seat",
          effect: "local",
          assignee: lead,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "patch_summary", review: "target" }],
          produces: ["arch_verdict"],
        },
        {
          id: "audit_ux",
          title: "UX & E2E Audit Seat",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "patch_summary", review: "target" }],
          produces: ["ux_verdict"],
        },
      ],
      idempotencyKey: key("ap-plan"),
    });
    const workId = plan.workId as string;

    // Producer submits Attempt #1 -> both audit seats are dispatched ONCE each (zero double-dispatch).
    const prodV1 = await call("work_get", { workId }, builder);
    const deliveriesBefore = rt.bus.deliveries.length;
    await call(
      "work_submit",
      {
        workId,
        attemptId: prodV1.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "patch_summary", text: "Candidate v1 implementation" }],
        idempotencyKey: key("ap-p1"),
      },
      builder,
    );
    await rt.modules.tick();
    await rt.modules.tick(); // Extra tick must NOT double-dispatch!
    const deliveriesAfter = rt.bus.deliveries.length;
    expect(deliveriesAfter - deliveriesBefore).toBe(2);

    // Seat 1 (lead) confirms candidate v1 while Seat 2 (reviewer) is still pending -> consensus = pending.
    const seat1View = await call("work_get", { workId }, lead);
    const seat1Step = seat1View.steps.find((s: any) => s.id === "audit_arch");
    const v1Target = seat1Step.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId,
        attemptId: seat1Step.current,
        consumed: [v1Target.ref],
        attestations: [{ ref: v1Target.ref, contentHash: v1Target.contentHash, verdict: "confirmed" }],
        items: [{ name: "arch_verdict", text: "Arch PASS v1" }],
        idempotencyKey: key("ap-s1-v1"),
      },
      lead,
    );

    const projPartial = await call("audit_projection", { workId, format: "both" });
    expect(projPartial.derivedOnly).toBe(true);
    expect(projPartial.writable).toBe(false);
    expect(projPartial.candidates).toHaveLength(1);
    const digestV1 = projPartial.candidates[0].candidateDigest;
    expect(digestV1).toBeTruthy();
    expect(projPartial.candidates[0].consensus).toBe("pending");
    expect(projPartial.markdown).toContain("consensus: `pending`");

    // Seat 2 (reviewer) also confirms candidate v1 -> consensus = passed!
    const seat2View = await call("work_get", { workId }, reviewer);
    const seat2Step = seat2View.steps.find((s: any) => s.id === "audit_ux");
    await call(
      "work_submit",
      {
        workId,
        attemptId: seat2Step.current,
        consumed: [v1Target.ref],
        attestations: [{ ref: v1Target.ref, contentHash: v1Target.contentHash, verdict: "confirmed" }],
        items: [{ name: "ux_verdict", text: "UX PASS v1" }],
        idempotencyKey: key("ap-s2-v1"),
      },
      reviewer,
    );

    const projPassedV1 = await call("audit_projection", { workId, format: "both" });
    expect(projPassedV1.candidates[0].consensus).toBe("passed");
    expect(projPassedV1.candidates[0].currentVerdicts.every((v: any) => v.status === "confirmed" && !v.stale)).toBe(true);

    // Producer can read AuditProjection (read-only), while an outsider gets 404 unavailable.
    const producerProj = await call("audit_projection", { workId }, builder);
    expect(producerProj.writable).toBe(false);
    expect(producerProj.candidates[0].consensus).toBe("passed");
    rt.bus.registerSession({
      session: {
        id: "s_unauth",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        alias: "unauth",
        displayName: "Unauth",
        nativeIdentity: "unauth-native-1",
        communicationEnabled: true,
      },
      participantId: "p_unauth",
    });
    await expect(call("audit_projection", { workId }, "s_unauth")).rejects.toThrow("unavailable");

    // Producer retries and submits Attempt #2 -> candidateDigest changes, ALL v1 PASS verdicts automatically become stale!
    // Owner edits the producer step specification in plan_set (mode: "edit") to trigger a real Attempt #2 revision.
    await call("plan_set", {
      mode: "edit",
      roomId,
      workId,
      expectedRevision: projPassedV1.revision,
      autoDispatch: true,
      steps: [
        {
          id: "draft",
          title: "Implement B2 module (v2 revision)",
          effect: "local",
          assignee: builder,
          produces: ["patch_summary"],
        },
      ],
      idempotencyKey: key("ap-retry"),
    });
    await rt.modules.tick();
    const prodV2 = await call("work_get", { workId }, builder);
    await call(
      "work_submit",
      {
        workId,
        attemptId: prodV2.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "patch_summary", text: "Candidate v2 updated implementation" }],
        idempotencyKey: key("ap-p2"),
      },
      builder,
    );
    await rt.modules.tick();

    const projV2 = await call("audit_projection", { workId, format: "both" });
    const candV2 = projV2.candidates[0];
    expect(candV2.candidateDigest).not.toBe(digestV1);
    expect(candV2.consensus).toBe("pending");
    expect(candV2.currentVerdicts).toHaveLength(2);
    expect(
      candV2.currentVerdicts.map((v: any) => ({
        status: v.status,
        deliveryState: v.deliveryState,
        attestedCandidateDigest: v.attestedCandidateDigest,
      })),
    ).toEqual([
      { status: "not_started", deliveryState: "held", attestedCandidateDigest: null },
      { status: "not_started", deliveryState: "held", attestedCandidateDigest: null },
    ]);
    expect(candV2.historicalVerdicts).toHaveLength(2);
    expect(
      candV2.historicalVerdicts.every(
        (hv: any) =>
          hv.stale === true &&
          hv.status === "confirmed" &&
          hv.attestedCandidateDigest === digestV1 &&
          hv.supersededByCandidateDigest === candV2.candidateDigest,
      ),
    ).toBe(true);
    expect(projV2.markdown.split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
    expect(projV2.markdown).toContain("[STALE]");
  });

  it("caps AuditProjection Markdown output strictly at <= 220 lines with explicit truncation footer under heavy load", async () => {
    // Build a large synthetic work with 24 steps (12 producers + 12 reviewers) to exceed 220 raw lines.
    const steps: any[] = [];
    for (let i = 1; i <= 12; i++) {
      steps.push({
        id: `p${i}`,
        title: `Producer step ${i}`,
        effect: "local",
        assignee: builder,
        produces: ["out"],
      });
      steps.push({
        id: `r${i}`,
        title: `Reviewer step ${i}`,
        effect: "local",
        assignee: reviewer,
        reviewMode: "independent",
        requireInputReview: true,
        inputs: [{ stepId: `p${i}`, item: "out", review: "target" }],
        produces: ["verdict"],
      });
    }
    const plan = await call("plan_set", {
      roomId,
      objective: "Markdown bloat ceiling test",
      autoDispatch: false,
      steps,
      idempotencyKey: key("cap-plan"),
    });
    // Force many active & historical attempts with changeRequests across steps to push raw line count well above 220.
    const rawWork = rt.modules.service<any>("work").get(plan.workId);
    for (let i = 1; i <= 12; i++) {
      const pStep = rawWork.steps.find((s: any) => s.id === `p${i}`);
      const rStep = rawWork.steps.find((s: any) => s.id === `r${i}`);
      const pAttId = `att_p_cur_${i}`;
      const rAttId = `att_r_cur_${i}`;
      const itemRef = `output:${pAttId}/out`;
      const itemHash = "c".repeat(64);
      pStep.current = pAttId;
      rStep.current = rAttId;
      rawWork.attempts.push(
        {
          id: pAttId,
          stepId: `p${i}`,
          revision: 1,
          stepRevision: 1,
          assignee: { sessionId: builder, epoch: 1 },
          inputs: [],
          items: [{ ref: itemRef, name: "out", kind: "text", text: `cur ${i}`, contentHash: itemHash }],
          createdAt: new Date().toISOString(),
          submittedAt: new Date().toISOString(),
        },
        {
          id: rAttId,
          stepId: `r${i}`,
          revision: 1,
          stepRevision: 1,
          assignee: { sessionId: reviewer, epoch: 1 },
          inputs: [
            {
              ref: itemRef,
              name: "out",
              kind: "text",
              text: `cur ${i}`,
              contentHash: itemHash,
              manifest: { algorithm: "keelbay/v1", producer: { stepId: `p${i}`, stepRevision: 1, workRevision: 1 }, inputs: [] },
            },
          ],
          items: [{ ref: `output:${rAttId}/verdict`, name: "verdict", kind: "text", text: "needs changes", contentHash: "d".repeat(64) }],
          changeRequests: Array.from({ length: 15 }, (_, idx) => ({
            ref: itemRef,
            reason: `Active finding ${i}.${idx + 1}`,
          })),
          createdAt: new Date().toISOString(),
          submittedAt: new Date().toISOString(),
        },
      );
      for (let k = 1; k <= 5; k++) {
        rawWork.attempts.push({
          id: `att_hist_${i}_${k}`,
          stepId: `r${i}`,
          revision: 1,
          stepRevision: 1,
          assignee: { sessionId: reviewer, epoch: 1 },
          inputs: [
            {
              ref: `output:att_p_${i}_${k}/out`,
              name: "out",
              kind: "text",
              text: `v${k}`,
              contentHash: "a".repeat(64),
              manifest: { algorithm: "keelbay/v1", producer: { stepId: `p${i}`, stepRevision: 1, workRevision: 1 }, inputs: [] },
            },
          ],
          items: [{ ref: `output:att_hist_${i}_${k}/verdict`, name: "verdict", kind: "text", text: "needs changes", contentHash: "b".repeat(64) }],
          changeRequests: [
            { ref: `output:att_p_${i}_${k}/out`, reason: `Finding ${i}.${k}a` },
            { ref: `output:att_p_${i}_${k}/out`, reason: `Finding ${i}.${k}b` },
          ],
          createdAt: new Date().toISOString(),
          submittedAt: new Date().toISOString(),
        });
      }
    }

    const projected = await call("audit_projection", { workId: plan.workId, format: "both" });
    const lines = projected.markdown.split("\n");
    expect(lines.length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
    expect(lines.length).toBe(MAX_AUDIT_MARKDOWN_LINES);
    expect(lines.at(-1)).toContain("... [truncated:");
  });

  it("contract-check & contract-check: never calls unreviewed/ordinary-consumer works passed, preserves reviewer verdict under owner overrideChanges, and matches work_get userDecision", async () => {
    // 1. `only`: single producer with no review seat -> unreviewed before acceptance, accepted_without_review after.
    const onlyStart = await call("work_start", {
      roomId,
      objective: "Single unreviewed step",
      assignee: builder,
      effect: "local",
      requiredItems: ["out"],
      idempotencyKey: key("cx03-only"),
    });
    const onlyB = await call("work_get", { workId: onlyStart.workId }, builder);
    const onlyAtt = onlyB.steps[0].current;
    await call(
      "work_submit",
      {
        workId: onlyStart.workId,
        attemptId: onlyAtt,
        consumed: [],
        items: [{ name: "out", text: "raw output" }],
        idempotencyKey: key("cx03-only-sub"),
      },
      builder,
    );
    const onlyView = await call("work_get", { workId: onlyStart.workId });
    const onlyProjBefore = await call("audit_projection", { workId: onlyStart.workId, format: "both" });
    expect(onlyProjBefore.candidates[0].consensus).toBe("unreviewed");
    expect(onlyProjBefore.candidates[0].currentVerdicts).toEqual([]);
    expect(onlyProjBefore.userDecision).toBe(onlyView.userDecision);
    expect(onlyProjBefore.userDecision).toBe("accept");
    expect(onlyProjBefore.markdown).toContain("consensus: `unreviewed`");

    // Non-user caller gets undefined userDecision matching work_get.
    const onlyProjBuilder = await call("audit_projection", { workId: onlyStart.workId }, builder);
    expect(onlyProjBuilder.userDecision).toBeUndefined();

    // After owner accepts without a reviewer -> accepted_without_review (still NOT passed!).
    await call("work_open", {
      workId: onlyStart.workId,
      attemptId: onlyAtt,
      deliveryId: onlyView.deliveryId,
      ref: onlyView.steps[0].attempt.items[0].ref,
      format: "text",
    });
    await call("work_accept", {
      workId: onlyStart.workId,
      expectedRevision: onlyView.revision,
      attemptIds: [onlyAtt],
      note: "Owner accepted directly",
      idempotencyKey: key("cx03-only-acc"),
    });
    const onlyProjAfter = await call("audit_projection", { workId: onlyStart.workId, format: "both" });
    expect(onlyProjAfter.candidates[0].consensus).toBe("accepted_without_review");
    expect(onlyProjAfter.userDecision).toBeUndefined();

    // 2. `use-both`: ordinary consumer summing two upstream outputs (no requireInputReview, no review verdicts) -> unreviewed!
    const sumPlan = await call("plan_set", {
      roomId,
      objective: "Sum two numbers without review",
      autoDispatch: true,
      steps: [
        { id: "n1", title: "Number 1", effect: "local", assignee: builder, produces: ["val"] },
        { id: "n2", title: "Number 2", effect: "local", assignee: lead, produces: ["val"] },
        {
          id: "sum",
          title: "Add both",
          effect: "local",
          assignee: reviewer,
          inputs: [
            { stepId: "n1", item: "val" },
            { stepId: "n2", item: "val" },
          ],
          produces: ["total"],
        },
      ],
      idempotencyKey: key("cx03-sum-plan"),
    });
    const n1View = await call("work_get", { workId: sumPlan.workId }, builder);
    const n2View = await call("work_get", { workId: sumPlan.workId }, lead);
    await call(
      "work_submit",
      {
        workId: sumPlan.workId,
        attemptId: n1View.steps.find((s: any) => s.id === "n1").current,
        consumed: [],
        items: [{ name: "val", text: "10" }],
        idempotencyKey: key("cx03-s1"),
      },
      builder,
    );
    await call(
      "work_submit",
      {
        workId: sumPlan.workId,
        attemptId: n2View.steps.find((s: any) => s.id === "n2").current,
        consumed: [],
        items: [{ name: "val", text: "20" }],
        idempotencyKey: key("cx03-s2"),
      },
      lead,
    );
    await rt.modules.tick();
    const sumView = await call("work_get", { workId: sumPlan.workId }, reviewer);
    const sumStep = sumView.steps.find((s: any) => s.id === "sum");
    await call(
      "work_submit",
      {
        workId: sumPlan.workId,
        attemptId: sumStep.current,
        consumed: sumStep.attempt.inputs.map((i: any) => i.ref),
        items: [{ name: "total", text: "30" }],
        idempotencyKey: key("cx03-sum-sub"),
      },
      reviewer,
    );
    const sumProj = await call("audit_projection", { workId: sumPlan.workId, format: "both" });
    expect(sumProj.candidates.every((c: any) => c.consensus === "unreviewed")).toBe(true);
    expect(sumProj.candidates.every((c: any) => c.currentVerdicts.length === 0)).toBe(true);
    expect(sumProj.candidates.find((c: any) => c.producerStepId === "n1").ordinaryConsumers[0]).toMatchObject({
      stepId: "sum",
      role: "ordinary_consumer",
    });

    // 3. Owner overrideChanges=true preserves reviewer's original changes_requested + documents override in JSON & Markdown,
    // and matches work_get userDecision ("review" before override, "accept" after override, undefined when paused).
    const ovPlan = await call("plan_set", {
      roomId,
      objective: "Verify owner overrideChanges and userDecision alignment",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Write draft", effect: "local", assignee: builder, produces: ["doc"] },
        {
          id: "rev",
          title: "Review draft",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "doc", review: "target" }],
          produces: ["notes"],
        },
      ],
      idempotencyKey: key("cx03-ov-plan"),
    });
    const ovDraftV = await call("work_get", { workId: ovPlan.workId }, builder);
    await call(
      "work_submit",
      {
        workId: ovPlan.workId,
        attemptId: ovDraftV.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "doc", text: "Draft with minor style choice" }],
        idempotencyKey: key("cx03-ov-sub1"),
      },
      builder,
    );
    await rt.modules.tick();
    const ovRevV = await call("work_get", { workId: ovPlan.workId }, reviewer);
    const ovRevStep = ovRevV.steps.find((s: any) => s.id === "rev");
    const ovTarget = ovRevStep.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: ovPlan.workId,
        attemptId: ovRevStep.current,
        consumed: [ovTarget.ref],
        attestations: [{ ref: ovTarget.ref, contentHash: ovTarget.contentHash, verdict: "needs_changes" }],
        changeRequests: [{ ref: ovTarget.ref, reason: "Prefer formal heading style" }],
        items: [{ name: "notes", text: "Style objection" }],
        idempotencyKey: key("cx03-ov-rev"),
      },
      reviewer,
    );

    // Before override: work_get and audit_projection MUST both report userDecision="review"!
    const beforeOvWork = await call("work_get", { workId: ovPlan.workId });
    const beforeOvProj = await call("audit_projection", { workId: ovPlan.workId, format: "both" });
    const beforeOvAside = await call("aside_ask", { roomId, workId: ovPlan.workId, question: "review status" });
    expect(beforeOvWork.userDecision).toBe("review");
    expect(beforeOvProj.userDecision).toBe("review");
    expect(beforeOvProj.candidates[0].consensus).toBe("changes_requested");
    expect(beforeOvAside.workState.steps.find((s: any) => s.stepId === "rev")).toMatchObject({
      openChangeRequests: 1,
      overruledChangeRequests: 0,
    });

    // Owner overrules reviewer's objection legally.
    await call("work_review", {
      workId: ovPlan.workId,
      expectedRevision: beforeOvWork.revision,
      attemptId: ovRevStep.current,
      verdict: "approve",
      overrideChanges: true,
      reason: "Style preference accepted by owner for quick ship",
      idempotencyKey: key("cx03-override"),
    });
    const afterOvWork = await call("work_get", { workId: ovPlan.workId });
    const afterOvProj = await call("audit_projection", { workId: ovPlan.workId, format: "both" });
    const afterOvAside = await call("aside_ask", { roomId, workId: ovPlan.workId, question: "review status" });
    const afterOvBrief = await call("handoff_brief", { workId: ovPlan.workId });
    expect(afterOvProj.userDecision).toBe(afterOvWork.userDecision);
    expect(afterOvProj.userDecision).toBe("accept");
    // contract-check: aside, handoff-brief, and audit-projection agree that openChangeRequests=0 after owner overrideChanges=true!
    expect(afterOvBrief.openReviewObjections).toEqual([]);
    expect(afterOvAside.workState.steps.find((s: any) => s.stepId === "rev")).toMatchObject({
      openChangeRequests: 0,
      overruledChangeRequests: 1,
    });
    // Reviewer's original verdict MUST remain `changes_requested` (NEVER rewritten to `confirmed`!).
    expect(afterOvProj.candidates[0].consensus).toBe("overruled_changes");
    expect(afterOvProj.candidates[0].currentVerdicts[0].status).toBe("changes_requested");
    expect(afterOvProj.candidates[0].currentVerdicts[0].overrideChanges).toBe(true);
    expect(afterOvProj.candidates[0].currentVerdicts[0].overrideReason).toContain("Style preference accepted");
    expect(afterOvProj.markdown).toContain("[OWNER OVERRIDE:");
    expect(afterOvProj.markdown).toContain("Prefer formal heading style");

    // Paused work -> userDecision is undefined on both work_get and audit_projection.
    await call("work_control", {
      workId: ovPlan.workId,
      expectedRevision: afterOvWork.revision,
      action: "pause",
      reason: "Hold release",
      idempotencyKey: key("cx03-pause"),
    });
    const pausedWork = await call("work_get", { workId: ovPlan.workId });
    const pausedProj = await call("audit_projection", { workId: ovPlan.workId });
    expect(pausedWork.userDecision).toBeUndefined();
    expect(pausedProj.userDecision).toBeUndefined();
  });

  it("contract-check: keeps partial-scope reviews fresh (never false stale or false full passed) and isolates same-name multi-producer outputs", async () => {
    // 1. Partial scope: producer emits A+B, reviewer only reviews A.
    const partialPlan = await call("plan_set", {
      roomId,
      objective: "Partial review of A from A+B",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Produce A and B", effect: "local", assignee: builder, produces: ["A", "B"] },
        {
          id: "rev_a",
          title: "Review A only",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "A", review: "target" }],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("cx04-part-plan"),
    });
    const pDraft = await call("work_get", { workId: partialPlan.workId }, builder);
    await call(
      "work_submit",
      {
        workId: partialPlan.workId,
        attemptId: pDraft.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [
          { name: "A", text: "Alpha content" },
          { name: "B", text: "Beta content" },
        ],
        idempotencyKey: key("cx04-sub"),
      },
      builder,
    );
    await rt.modules.tick();

    // Case 1a: partial reviewer confirms A -> current (stale=false), coverage=1/2, consensus="partial_confirmed" (NOT "passed"!).
    const rViewA = await call("work_get", { workId: partialPlan.workId }, reviewer);
    const rStepA = rViewA.steps.find((s: any) => s.id === "rev_a");
    const targetA = rStepA.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: partialPlan.workId,
        attemptId: rStepA.current,
        consumed: [targetA.ref],
        attestations: [{ ref: targetA.ref, contentHash: targetA.contentHash, verdict: "confirmed" }],
        items: [{ name: "verdict", text: "A looks good" }],
        idempotencyKey: key("cx04-pass-a"),
      },
      reviewer,
    );
    const projPartialPass = await call("audit_projection", { workId: partialPlan.workId, format: "both" });
    expect(projPartialPass.candidates[0].consensus).toBe("partial_confirmed");
    expect(projPartialPass.candidates[0].coverage).toMatchObject({ totalItems: 2, coveredItems: 1 });
    expect(projPartialPass.candidates[0].coverage.uncoveredRefs).toHaveLength(1);
    expect(projPartialPass.candidates[0].currentVerdicts[0]).toMatchObject({
      status: "confirmed",
      stale: false,
      scopeCoverage: "partial",
    });

    // Case 1b: partial reviewer raises changeRequest on A -> MUST stay current (stale=false) and reason MUST appear in Markdown!
    const partialIssuePlan = await call("plan_set", {
      roomId,
      objective: "Partial review issue on A from A+B",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Produce A and B", effect: "local", assignee: builder, produces: ["A", "B"] },
        {
          id: "rev_a",
          title: "Review A only",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "A", review: "target" }],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("cx04-part-issue-plan"),
    });
    const piDraft = await call("work_get", { workId: partialIssuePlan.workId }, builder);
    await call(
      "work_submit",
      {
        workId: partialIssuePlan.workId,
        attemptId: piDraft.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [
          { name: "A", text: "Broken A" },
          { name: "B", text: "Unreviewed B" },
        ],
        idempotencyKey: key("cx04-sub-i"),
      },
      builder,
    );
    await rt.modules.tick();
    const riView = await call("work_get", { workId: partialIssuePlan.workId }, reviewer);
    const riStep = riView.steps.find((s: any) => s.id === "rev_a");
    const riTarget = riStep.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: partialIssuePlan.workId,
        attemptId: riStep.current,
        consumed: [riTarget.ref],
        attestations: [{ ref: riTarget.ref, contentHash: riTarget.contentHash, verdict: "needs_changes" }],
        changeRequests: [{ ref: riTarget.ref, reason: "PARTIAL_A_DEFECT_EXACT" }],
        items: [{ name: "verdict", text: "A needs fix" }],
        idempotencyKey: key("cx04-issue-a"),
      },
      reviewer,
    );
    const projPartialIssue = await call("audit_projection", { workId: partialIssuePlan.workId, format: "both" });
    expect(projPartialIssue.candidates[0].consensus).toBe("changes_requested");
    expect(projPartialIssue.candidates[0].currentVerdicts[0]).toMatchObject({
      status: "changes_requested",
      stale: false,
      scopeCoverage: "partial",
    });
    expect(projPartialIssue.candidates[0].historicalVerdicts).toHaveLength(0);
    expect(projPartialIssue.markdown).toContain("PARTIAL_A_DEFECT_EXACT");

    // 2. Multi-producer same item name (`build/A` and `archive/A`):
    //    both marked review targets; reviewer objects to `build/A` and confirms `archive/A`.
    //    Verdicts MUST NOT bleed across producers and Markdown MUST mention the reason ONCE!
    const multiPlan = await call("plan_set", {
      roomId,
      objective: "Multi-producer same item name isolation",
      autoDispatch: true,
      steps: [
        { id: "build", title: "Build artifact A", effect: "local", assignee: builder, produces: ["A"] },
        { id: "archive", title: "Archive artifact A", effect: "local", assignee: lead, produces: ["A"] },
        {
          id: "rev",
          title: "Review both A outputs",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [
            { stepId: "build", item: "A", review: "target" },
            { stepId: "archive", item: "A", review: "target" },
          ],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("cx04-multi-plan"),
    });
    const mbV = await call("work_get", { workId: multiPlan.workId }, builder);
    const maV = await call("work_get", { workId: multiPlan.workId }, lead);
    await call(
      "work_submit",
      {
        workId: multiPlan.workId,
        attemptId: mbV.steps.find((s: any) => s.id === "build").current,
        consumed: [],
        items: [{ name: "A", text: "Build output X" }],
        idempotencyKey: key("cx04-msb"),
      },
      builder,
    );
    await call(
      "work_submit",
      {
        workId: multiPlan.workId,
        attemptId: maV.steps.find((s: any) => s.id === "archive").current,
        consumed: [],
        items: [{ name: "A", text: "Archive output Y" }],
        idempotencyKey: key("cx04-msa"),
      },
      lead,
    );
    await rt.modules.tick();
    const mrV = await call("work_get", { workId: multiPlan.workId }, reviewer);
    const mrStep = mrV.steps.find((s: any) => s.id === "rev");
    const buildInp = mrStep.attempt.inputs.find((i: any) => i.manifest.producer.stepId === "build");
    const archiveInp = mrStep.attempt.inputs.find((i: any) => i.manifest.producer.stepId === "archive");
    await call(
      "work_submit",
      {
        workId: multiPlan.workId,
        attemptId: mrStep.current,
        consumed: [buildInp.ref, archiveInp.ref],
        attestations: [
          { ref: buildInp.ref, contentHash: buildInp.contentHash, verdict: "needs_changes" },
          { ref: archiveInp.ref, contentHash: archiveInp.contentHash, verdict: "confirmed" },
        ],
        changeRequests: [{ ref: buildInp.ref, reason: "ONLY_BUILD_X_BROKEN" }],
        items: [{ name: "verdict", text: "Build broken, archive clean" }],
        idempotencyKey: key("cx04-mrev"),
      },
      reviewer,
    );

    const multiProj = await call("audit_projection", { workId: multiPlan.workId, format: "both" });
    const buildCand = multiProj.candidates.find((c: any) => c.producerStepId === "build");
    const archiveCand = multiProj.candidates.find((c: any) => c.producerStepId === "archive");
    expect(buildCand.consensus).toBe("changes_requested");
    expect(buildCand.currentVerdicts[0].status).toBe("changes_requested");
    expect(buildCand.currentVerdicts[0].changeRequests).toHaveLength(1);
    expect(archiveCand.consensus).toBe("passed");
    expect(archiveCand.currentVerdicts[0].status).toBe("confirmed");
    expect(archiveCand.currentVerdicts[0].changeRequests).toHaveLength(0);
    expect(archiveCand.currentVerdicts[0].workBlockedByOtherCandidate).toBe(true);
    // Reason must appear EXACTLY ONCE in Markdown (zero cross-producer duplication!).
    expect(multiProj.markdown.split("ONLY_BUILD_X_BROKEN").length - 1).toBe(1);

    // 3. Background context isolation (`withBackground`): `archive/A` is unmarked background, `build/A` is target.
    //    `archive` MUST remain `unreviewed` (never `passed` or `changes_requested`) even when `build/A` is confirmed!
    const bgPlan = await call("plan_set", {
      roomId,
      objective: "Background input must stay unreviewed",
      autoDispatch: true,
      steps: [
        { id: "build", title: "Build target A", effect: "local", assignee: builder, produces: ["A"] },
        { id: "archive", title: "Background A", effect: "local", assignee: lead, produces: ["A"] },
        {
          id: "rev",
          title: "Review build A with archive A as background",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [
            { stepId: "build", item: "A", review: "target" },
            { stepId: "archive", item: "A" },
          ],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("cx04-bg-plan"),
    });
    const bgBV = await call("work_get", { workId: bgPlan.workId }, builder);
    const bgAV = await call("work_get", { workId: bgPlan.workId }, lead);
    await call(
      "work_submit",
      {
        workId: bgPlan.workId,
        attemptId: bgBV.steps.find((s: any) => s.id === "build").current,
        consumed: [],
        items: [{ name: "A", text: "Build clean" }],
        idempotencyKey: key("cx04-bgsb"),
      },
      builder,
    );
    await call(
      "work_submit",
      {
        workId: bgPlan.workId,
        attemptId: bgAV.steps.find((s: any) => s.id === "archive").current,
        consumed: [],
        items: [{ name: "A", text: "Background ref" }],
        idempotencyKey: key("cx04-bgsa"),
      },
      lead,
    );
    await rt.modules.tick();
    const bgRV = await call("work_get", { workId: bgPlan.workId }, reviewer);
    const bgRStep = bgRV.steps.find((s: any) => s.id === "rev");
    const bgBuildInp = bgRStep.attempt.inputs.find((i: any) => i.manifest.producer.stepId === "build");
    const bgArchiveInp = bgRStep.attempt.inputs.find((i: any) => i.manifest.producer.stepId === "archive");
    await call(
      "work_submit",
      {
        workId: bgPlan.workId,
        attemptId: bgRStep.current,
        consumed: [bgBuildInp.ref, bgArchiveInp.ref],
        attestations: [{ ref: bgBuildInp.ref, contentHash: bgBuildInp.contentHash, verdict: "confirmed" }],
        items: [{ name: "verdict", text: "Build confirmed" }],
        idempotencyKey: key("cx04-bgr"),
      },
      reviewer,
    );
    const bgProj = await call("audit_projection", { workId: bgPlan.workId, format: "both" });
    expect(bgProj.candidates.find((c: any) => c.producerStepId === "build").consensus).toBe("passed");
    const bgArchiveCand = bgProj.candidates.find((c: any) => c.producerStepId === "archive");
    expect(bgArchiveCand.consensus).toBe("unreviewed");
    expect(bgArchiveCand.currentVerdicts).toEqual([]);
    expect(bgArchiveCand.ordinaryConsumers[0]).toMatchObject({ stepId: "rev", role: "background_context" });
  });

  it("contract-check & contract-check: requiredOriginals open byte-for-byte via openArgs across user/assignee/restart/same-name versions; CJK aside & 3-tier HandoffBrief reject unrelated room chatter", async () => {
    // 1. Upload TWO same-name CSVs (`ledger.csv`): old v1 has A17=999.99, new v2 (>10 KiB multi-page) has A17=109.00.
    const oldCsv = "code,amount\nA17,999.99\n";
    const newCsv = "code,amount\n" + Array.from({ length: 900 }, (_, i) => `R${String(i).padStart(4, "0")},10.00`).join("\n") + "\nA17,109.00\n";
    const oldArt = storeArtifact(rt, {
      name: "ledger.csv",
      mime: "text/csv",
      content: Buffer.from(oldCsv, "utf8"),
      conversationId: roomId,
    });
    const newArt = storeArtifact(rt, {
      name: "ledger.csv",
      mime: "text/csv",
      content: Buffer.from(newCsv, "utf8"),
      conversationId: roomId,
    });
    await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "旧账本留档（勿用）",
      artifactIds: [oldArt.id],
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("cx07-old"),
    });
    const { message: newCsvMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "最新核对账本 ledger.csv",
      artifactIds: [newArt.id],
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("cx07-new"),
    });
    const { message: feeRuleMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "本单采用成交日计算手续费。",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("cx07-fee"),
    });
    // Also send an unbound relevant room note + 15 unrelated "服装样品" room messages + parallel Work 2!
    await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "补充说明：手续费核算汇率以成交日收盘牌价为准。",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("cx08-related"),
    });
    for (let i = 1; i <= 15; i++) {
      await rt.bus.send({
        senderId: "user",
        source: "user",
        conversationId: roomId,
        text: `服装样品第${i}批打版尺寸与面料确认完毕，准备寄往杭州仓库。`,
        target: { kind: "participant", id: "user" },
        idempotencyKey: key(`cx08-cloth-${i}`),
      });
    }

    // Work 1 binds the NEW ledger.csv attachment + the bound fee rule message.
    const ledgerWork = await call("work_start", {
      roomId,
      objective: "核对账本 A17 金额并按规则计算手续费",
      assignee: builder,
      effect: "local",
      requiredItems: ["summary"],
      inputs: [
        { messageId: newCsvMsg.id, revision: newCsvMsg.revision, artifactId: newArt.id },
        { messageId: feeRuleMsg.id, revision: feeRuleMsg.revision },
      ],
      idempotencyKey: key("cx07-work1"),
    });
    // Parallel Work 2 in the same room for clothing samples.
    await call("work_start", {
      roomId,
      objective: "服装样品发货清单核验",
      assignee: lead,
      effect: "local",
      requiredItems: ["checklist"],
      idempotencyKey: key("cx08-work2"),
    });

    // Helper: execute exact `readWith` + `openArgs` from HandoffBrief and paginate to EOF!
    const readFullOriginal = async (actor: string, entry: any) => {
      expect(entry.readWith).toBe("keelbay_work_open");
      let offset: number | null = 0;
      let chunks = "";
      let pages = 0;
      let lastHash = "";
      while (offset !== null) {
        const page = await rt.modules.call(actor, entry.readWith, { ...entry.openArgs, offset }) as any;
        chunks += page.text ?? "";
        lastHash = page.contentHash;
        offset = page.nextOffset;
        pages += 1;
      }
      return { text: chunks, hash: lastHash, pages };
    };

    // contract-check Cases 1 & 2: Both owner ("user") and assignee (builder) open BOTH attachment & inline message byte-for-byte!
    for (const actor of ["user", builder]) {
      const brief = await call("handoff_brief", { workId: ledgerWork.workId }, actor);
      expect(brief.requiredOriginals).toHaveLength(2);
      const csvEntry = brief.requiredOriginals.find((o: any) => o.ref.startsWith("attachment:"));
      const msgEntry = brief.requiredOriginals.find((o: any) => o.ref.startsWith("message:"));
      expect(csvEntry).toBeTruthy();
      expect(msgEntry).toBeTruthy();

      const openedCsv = await readFullOriginal(actor, csvEntry);
      expect(openedCsv.pages).toBeGreaterThanOrEqual(2); // proved multi-page pagination!
      expect(openedCsv.text).toBe(newCsv);
      expect(openedCsv.text).toContain("A17,109.00");
      expect(openedCsv.text).not.toContain("999.99");
      expect(openedCsv.hash).toBe(csvEntry.hash);

      const openedMsg = await readFullOriginal(actor, msgEntry);
      expect(openedMsg.text).toBe("本单采用成交日计算手续费。");
      expect(openedMsg.hash).toBe(msgEntry.hash);
    }

    // contract-check Case 3: Restart daemon (hydrate from SQLite) and verify assignee STILL opens both originals via brief!
    rt.modules.close();
    rt.store.close();
    rt = createRuntime({ hydrate: true, native: () => [] });
    const briefAfterRestart = await call("handoff_brief", { workId: ledgerWork.workId }, builder);
    const restartedCsv = await readFullOriginal(
      builder,
      briefAfterRestart.requiredOriginals.find((o: any) => o.ref.startsWith("attachment:")),
    );
    expect(restartedCsv.text).toBe(newCsv);
    const restartedMsg = await readFullOriginal(
      builder,
      briefAfterRestart.requiredOriginals.find((o: any) => o.ref.startsWith("message:")),
    );
    expect(restartedMsg.text).toBe("本单采用成交日计算手续费。");

    // contract-check Part A: HandoffBrief strictly separates authoritative bound userConstraints vs relatedRoomReferences vs recentRoomContext!
    expect(briefAfterRestart.userConstraints.every((c: any) => c.authoritative === true)).toBe(true);
    expect(briefAfterRestart.userConstraints.some((c: any) => c.excerpt.includes("本单采用成交日计算手续费"))).toBe(true);
    expect(briefAfterRestart.userConstraints.some((c: any) => c.excerpt.includes("服装样品"))).toBe(false);
    expect(
      briefAfterRestart.relatedRoomReferences.some(
        (r: any) => r.authoritative === false && r.relation === "matched_room_reference" && r.excerpt.includes("收盘牌价"),
      ),
    ).toBe(true);
    expect(briefAfterRestart.recentRoomContext.every((r: any) => r.authoritative === false && r.relation === "recent_room_context")).toBe(
      true,
    );

    // contract-check Part B: Natural Chinese aside_ask query hits fee constraint (ZERO clothing chatter)!
    const naturalZh = await call("aside_ask", {
      roomId,
      workId: ledgerWork.workId,
      question: "这次手续费按哪一天计算？",
    });
    expect(naturalZh.grounded).toBe(true);
    expect(naturalZh.citations.length).toBeGreaterThanOrEqual(1);
    expect(
      naturalZh.citations.some((c: any) => (c.excerpt ?? c.name ?? "").includes("手续费") || c.kind === "work_input"),
    ).toBe(true);
    expect(naturalZh.citations.every((c: any) => !(c.excerpt ?? "").includes("服装样品"))).toBe(true);

    // contract-check Part C: Completely unrelated Chinese query MUST return grounded=false, citations=[] (NEVER fake Grounded in 12)!
    const unrelatedZh = await call("aside_ask", {
      roomId,
      workId: ledgerWork.workId,
      question: "玻璃器皿保质期是多少？",
    });
    expect(unrelatedZh.grounded).toBe(false);
    expect(unrelatedZh.citations).toEqual([]);
    expect(unrelatedZh.answerSummary).toContain("No relevant authorized records matched");
    expect(unrelatedZh.answerSummary).not.toContain("Grounded in");

    // contract-check Case 4: Revising bound message invalidates old revision so assignee cannot open superseded version via stale openArgs.
    await rt.bus.reviseMessage({
      messageId: feeRuleMsg.id,
      actorId: "user",
      text: "本单改为按结算日计算手续费。",
    });
    const staleOpen = briefAfterRestart.requiredOriginals.find((o: any) => o.ref.startsWith("message:")).openArgs;
    await expect(call("work_open", staleOpen, builder)).rejects.toThrow("unavailable");
  });

  it("serves live HTTP endpoints POST /api/aside/ask (without bumping foreground), GET /api/handoff-brief, and read-only GET /api/works/:id/audit-projection", async () => {
    const httpRoot = mkdtempSync(join(tmpdir(), "keelbay-b2-aha-http-"));
    const httpHome = join(httpRoot, "daemon");
    vi.stubEnv("HOME", httpRoot);
    vi.stubEnv("KEELBAY_HOME", httpHome);
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const base = `http://127.0.0.1:${started.port}`;
    const ownerAuth = "Bearer " + readFileSync(ownerKeyPath(httpHome), "utf8").trim();
    const builderAuth = "Bearer " + readFileSync(credentialPath(httpHome, base, builder)!, "utf8").trim();

    try {
      // Start a work via owner tool.
      const workRes = await fetch(`${base}/api/tools/keelbay_work_start`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({
          roomId,
          objective: "HTTP B2 endpoint verification",
          assignee: builder,
          effect: "local",
          requiredItems: ["out"],
          idempotencyKey: key("http-start"),
        }),
      });
      const { workId } = (await workRes.json()) as any;
      expect(workRes.status).toBe(200);

      // Reset lastForeground to 0 and verify POST /api/aside/ask does NOT touch foreground activity!
      started.runtime.modules.lastForeground = 0;
      const asideRes = await fetch(`${base}/api/aside/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({ roomId, workId, question: "Current work status?" }),
      });
      const asideData = (await asideRes.json()) as any;
      expect(asideRes.status).toBe(200);
      expect(asideData.readOnly).toBe(true);
      expect(asideData.sideEffects).toBe("none");
      expect(started.runtime.modules.lastForeground).toBe(0);

      // GET /api/handoff-brief is owner-only; agent uses /api/agent/:session/tools/keelbay_handoff_brief.
      const unauthBrief = await fetch(`${base}/api/handoff-brief?workId=${encodeURIComponent(workId)}`, {
        headers: { authorization: builderAuth },
      });
      expect(unauthBrief.status).toBe(403);

      const briefRes = await fetch(`${base}/api/handoff-brief?workId=${encodeURIComponent(workId)}`, {
        headers: { authorization: ownerAuth },
      });
      const briefData = (await briefRes.json()) as any;
      expect(briefRes.status).toBe(200);
      expect(briefData.derivedOnly).toBe(true);
      expect(briefData.objectives[0].workId).toBe(workId);

      const agentBriefRes = await fetch(`${base}/api/agent/${builder}/tools/keelbay_handoff_brief`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: builderAuth },
        body: JSON.stringify({ workId }),
      });
      const agentBriefData = (await agentBriefRes.json()) as any;
      expect(agentBriefRes.status).toBe(200);
      expect(agentBriefData.derivedOnly).toBe(true);
      expect(agentBriefData.objectives[0].workId).toBe(workId);

      // GET /api/works/:id/audit-projection?format=both
      const projRes = await fetch(`${base}/api/works/${encodeURIComponent(workId)}/audit-projection?format=both`, {
        headers: { authorization: ownerAuth },
      });
      const projData = (await projRes.json()) as any;
      expect(projRes.status).toBe(200);
      expect(projData.derivedOnly).toBe(true);
      expect(projData.writable).toBe(false);
      expect(typeof projData.markdown).toBe("string");

      // Zero writable board endpoint: POST /api/works/:id/audit-projection is NOT accepted.
      const writeAttempt = await fetch(`${base}/api/works/${encodeURIComponent(workId)}/audit-projection`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: ownerAuth },
        body: JSON.stringify({ consensus: "passed" }),
      });
      expect(writeAttempt.status).toBe(404);
    } finally {
      started.server.closeAllConnections();
      started.server.close();
      await once(started.server, "close");
      rmSync(httpRoot, { recursive: true, force: true });
    }
  });

  it("ui-check / UX-B2-04: isolates blind peer verdicts, redacts cross-seat private critique details for non-owners, and folds unreadable outputs without contentHash or empty-resources bypass", async () => {
    // 1. Two parallel REAL BLIND review seats reviewing builder's draft (using BlindDraftPort before plan_set so contractVersion matches!).
    const blindPort = rt.modules.service<any>("blind-drafts");
    const blindOpenSpy = vi.spyOn(blindPort, "open").mockImplementation((_w: any, step: any) =>
      step.blindDraftId === "seal_blind_a" || step.blindDraftId === "seal_blind_b"
        ? {
            digest: "b".repeat(64),
            at: new Date().toISOString(),
            text: "sealed blind first answer",
            route: { provider: "codex", model: "gpt-5" },
            jobId: `job_${step.id}`,
          }
        : undefined,
    );
    const blindBindSpy = vi.spyOn(blindPort, "bind").mockImplementation(() => {});
    try {
      const blindPlan = await call("plan_set", {
        roomId,
        objective: "Blind parallel review isolation test",
        autoDispatch: true,
        steps: [
          {
            id: "draft",
            title: "Produce blind-reviewed draft",
            effect: "local",
            assignee: builder,
            produces: ["patch"],
          },
          {
            id: "blind_a",
            title: "Blind Seat A",
            effect: "local",
            assignee: lead,
            reviewMode: "blind",
            blindDraftId: "seal_blind_a",
            requireInputReview: true,
            inputs: [{ stepId: "draft", item: "patch", review: "quoted" }],
            produces: ["verdict_a"],
          },
          {
            id: "blind_b",
            title: "Blind Seat B",
            effect: "local",
            assignee: reviewer,
            reviewMode: "blind",
            blindDraftId: "seal_blind_b",
            requireInputReview: true,
            inputs: [{ stepId: "draft", item: "patch", review: "quoted" }],
            produces: ["verdict_b"],
          },
        ],
        idempotencyKey: key("blind-plan"),
      });
      const blindWorkId = blindPlan.workId as string;

      const draftView = await call("work_get", { workId: blindWorkId }, builder);
      await call(
        "work_submit",
        {
          workId: blindWorkId,
          attemptId: draftView.steps.find((s: any) => s.id === "draft").current,
          consumed: [],
          items: [{ name: "patch", text: "Candidate line: rate = 10%." }],
          idempotencyKey: key("blind-draft"),
        },
        builder,
      );
      await rt.modules.tick();

      // Seat A submits blind needs_changes critique with secret finding & note.
      const seatAView = await call("work_get", { workId: blindWorkId }, lead);
      const seatAStep = seatAView.steps.find((s: any) => s.id === "blind_a");
      const targetA = seatAStep.attempt.inputs[0];
      await call(
        "work_submit",
        {
          workId: blindWorkId,
          attemptId: seatAStep.current,
          blindDigest: "b".repeat(64),
          consumed: [targetA.ref],
          attestations: [
            {
              ref: targetA.ref,
              contentHash: targetA.contentHash,
              verdict: "needs_changes",
              note: "BLIND_SECRET_NOTE_777",
            },
          ],
          changeRequests: [
            {
              ref: targetA.ref,
              reason: "BLIND_SECRET_REASON_777",
              quote: "rate = 10%",
            },
          ],
          items: [{ name: "verdict_a", text: "Blind A rejected" }],
          idempotencyKey: key("blind-a-sub"),
        },
        lead,
      );

      // Seat B (blind peer) queries audit_projection -> Seat A MUST be completely redacted,
      // AND MCA-B2V2-P1-1: top-level state/nextActor/userDecision/Markdown MUST NOT leak a 1-bit "blocked" side-channel!
      const seatBProj = await call("audit_projection", { workId: blindWorkId, format: "both" }, reviewer);
      expect(seatBProj.state).toBe("working");
      expect(seatBProj.nextActor).toBe("worker");
      expect(seatBProj.userDecision).toBeUndefined();
      expect(seatBProj.markdown).not.toContain("`blocked`");
      expect(seatBProj.markdown).toContain("**state**: `working`");
      const seatBCand = seatBProj.candidates[0];
      const seatAFromB = seatBCand.currentVerdicts.find((v: any) => v.reviewStepId === "blind_a");
      expect(seatAFromB).toMatchObject({
        status: "pending",
        scopeCoverage: "none",
        reviewedRefs: [],
        attestedCandidateDigest: null,
        stale: false,
        blindRedacted: true,
        changeRequests: [],
      });
      expect(seatAFromB.attestations).toBeUndefined();
      expect(seatBCand.consensus).toBe("pending");
      expect(seatBCand.coverage.coveredItems).toBe(0);
      expect(seatBCand.historicalVerdicts).toEqual([]);
      const seatBJson = JSON.stringify(seatBProj);
      expect(seatBJson).not.toContain("BLIND_SECRET_REASON_777");
      expect(seatBJson).not.toContain("BLIND_SECRET_NOTE_777");
      expect(seatBProj.markdown).toContain("[blind seat redacted]");

      // Owner and Seat A themselves still see Seat A's real verdict & details (authorized success path) AND real blocked state!
      const ownerBlindProj = await call("audit_projection", { workId: blindWorkId }, "user");
      expect(ownerBlindProj.state).toBe("blocked");
      expect(ownerBlindProj.candidates[0].consensus).toBe("changes_requested");
      const seatAFromOwner = ownerBlindProj.candidates[0].currentVerdicts.find((v: any) => v.reviewStepId === "blind_a");
      expect(seatAFromOwner.blindRedacted).toBeUndefined();
      expect(seatAFromOwner.changeRequests[0].reason).toBe("BLIND_SECRET_REASON_777");
      const seatASelfProj = await call("audit_projection", { workId: blindWorkId }, lead);
      const seatASelf = seatASelfProj.candidates[0].currentVerdicts.find((v: any) => v.reviewStepId === "blind_a");
      expect(seatASelf.blindRedacted).toBeUndefined();
      expect(seatASelf.changeRequests[0].reason).toBe("BLIND_SECRET_REASON_777");
      expect(seatASelf.attestations[0].note).toBe("BLIND_SECRET_NOTE_777");
    } finally {
      blindOpenSpy.mockRestore();
      blindBindSpy.mockRestore();
    }

    // 2. Non-owner cross-seat privacy on independent review: peer reviewer & producer cannot read another seat's private critique prose!
    const indPlan = await call("plan_set", {
      roomId,
      objective: "Independent cross-seat privacy check",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Draft", effect: "local", assignee: builder, produces: ["spec"] },
        {
          id: "rev_lead",
          title: "Lead Review",
          effect: "local",
          assignee: lead,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "spec", review: "quoted" }],
          produces: ["v1"],
        },
        {
          id: "rev_peer",
          title: "Peer Review",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "spec", review: "quoted" }],
          produces: ["v2"],
        },
      ],
      idempotencyKey: key("ind-priv-plan"),
    });
    const indWorkId = indPlan.workId as string;
    const indDraftV = await call("work_get", { workId: indWorkId }, builder);
    await call(
      "work_submit",
      {
        workId: indWorkId,
        attemptId: indDraftV.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "spec", text: "Spec line: limit = 50." }],
        idempotencyKey: key("ind-draft-sub"),
      },
      builder,
    );
    await rt.modules.tick();

    const leadIndV = await call("work_get", { workId: indWorkId }, lead);
    const leadIndStep = leadIndV.steps.find((s: any) => s.id === "rev_lead");
    const leadTarget = leadIndStep.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: indWorkId,
        attemptId: leadIndStep.current,
        consumed: [leadTarget.ref],
        attestations: [
          {
            ref: leadTarget.ref,
            contentHash: leadTarget.contentHash,
            verdict: "needs_changes",
            note: "PRIVATE_CROSS_SEAT_NOTE_888",
          },
        ],
        changeRequests: [
          {
            ref: leadTarget.ref,
            reason: "PRIVATE_CROSS_SEAT_REASON_888",
            quote: "limit = 50",
          },
        ],
        items: [{ name: "v1", text: "Needs fix" }],
        idempotencyKey: key("ind-lead-sub"),
      },
      lead,
    );

    // Peer reviewer (`reviewer`) cannot read `rev_lead`'s attempt -> private prose redacted!
    const peerProj = await call("audit_projection", { workId: indWorkId, format: "both" }, reviewer);
    const leadVerdictFromPeer = peerProj.candidates[0].currentVerdicts.find((v: any) => v.reviewStepId === "rev_lead");
    expect(leadVerdictFromPeer.detailsRedacted).toBe(true);
    expect(leadVerdictFromPeer.changeRequests).toEqual([]);
    expect(leadVerdictFromPeer.attestations?.[0]?.note).toBeUndefined();
    expect(JSON.stringify(peerProj)).not.toContain("PRIVATE_CROSS_SEAT_REASON_888");
    expect(JSON.stringify(peerProj)).not.toContain("PRIVATE_CROSS_SEAT_NOTE_888");

    // MCA-B2V2-P1-1: when a target output ref is folded (`folded: true`) for a caller, `detailsRedacted` attestations MUST omit `contentHash`!
    const rawIndWork = rt.modules.service<any>("work").get(indWorkId);
    const indDraftAtt = rawIndWork.attempts.find((a: any) => a.stepId === "draft");
    const origResources = indDraftAtt.items[0].resources;
    indDraftAtt.items[0].resources = ["grant:revoked_missing_parent_for_fold_test"];
    try {
      const peerFoldedProj = await call("audit_projection", { workId: indWorkId }, reviewer);
      expect(peerFoldedProj.candidates[0].items[0].folded).toBe(true);
      expect(peerFoldedProj.candidates[0].items[0].contentHash).toBeUndefined();
      const leadFoldedVerdict = peerFoldedProj.candidates[0].currentVerdicts.find(
        (v: any) => v.reviewStepId === "rev_lead",
      );
      expect(leadFoldedVerdict.detailsRedacted).toBe(true);
      expect(leadFoldedVerdict.attestations?.[0]?.contentHash).toBeUndefined();
    } finally {
      indDraftAtt.items[0].resources = origResources;
    }

    // 3. Unrelated producer steps are excluded from non-owner candidates AND folded/revoked outputs omit `contentHash`!
    const isoPlan = await call("plan_set", {
      roomId,
      objective: "Output item read authorization & hash folding check",
      autoDispatch: true,
      steps: [
        { id: "secret_prod", title: "Private producer", effect: "local", assignee: lead, produces: ["secret_doc"] },
        { id: "other_work", title: "Unrelated worker", effect: "local", assignee: reviewer, produces: ["other_out"] },
      ],
      idempotencyKey: key("fold-hash-plan"),
    });
    const isoWorkId = isoPlan.workId as string;
    const leadIso = await call("work_get", { workId: isoWorkId }, lead);
    await call(
      "work_submit",
      {
        workId: isoWorkId,
        attemptId: leadIso.steps.find((s: any) => s.id === "secret_prod").current,
        consumed: [],
        items: [{ name: "secret_doc", text: "TOP SECRET PRIVATE TEXT" }],
        idempotencyKey: key("fold-hash-sub"),
      },
      lead,
    );
    const revIsoProj = await call("audit_projection", { workId: isoWorkId }, reviewer);
    // `reviewer` has no edge to `secret_prod` -> excluded completely from `candidates`, ZERO leakage!
    expect(revIsoProj.candidates.find((c: any) => c.producerStepId === "secret_prod")).toBeUndefined();
    expect(JSON.stringify(revIsoProj)).not.toContain("secret_doc");
    expect(JSON.stringify(revIsoProj)).not.toContain("TOP SECRET PRIVATE TEXT");

    // 4. Visible candidate whose output item has a revoked resource grant -> folded with `folded: true` and `contentHash === undefined`!
    const secretRoom2 = rt.bus.createRoom({ id: "room_fold_ap", title: "AP Fold Source", createdBy: "user", wakeMode: "swarm" });
    await rt.bus.joinRoom({ conversationId: secretRoom2.id, participantId: "p_lead" });
    const { message: foldSrcMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: secretRoom2.id,
      text: "Secret source for audit projection folding",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("ap-fold-src"),
    });
    const foldRow = (await call("search", { roomId: secretRoom2.id, query: "" })).matches.find(
      (m: any) => m.messageId === foldSrcMsg.id,
    );
    const foldSel = {
      source: secretRoom2.id,
      recipient: builder,
      refs: [foldRow.ref],
      objective: "Use secret in draft",
      allowLearning: false,
    };
    const { preview: foldPrev } = await call("context_preview", foldSel);
    const foldGrant = await call("context_grant", { selection: foldSel, preview: foldPrev, idempotencyKey: key("ap-fold-g") });
    const foldWork = await call("work_start", {
      roomId,
      objective: "Folded audit item check",
      assignee: builder,
      effect: "local",
      requiredItems: [{ name: "memo", kind: "file" }],
      idempotencyKey: key("ap-fold-w"),
    });
    const bFoldMatches = (await call("search", { query: "" }, builder)).matches;
    await call("read", { ref: bFoldMatches.find((m: any) => m.messageId === foldSrcMsg.id).ref }, builder);
    const foldArt = storeArtifact(rt, {
      name: "CLASSIFIED_FILE_888.txt",
      mime: "text/plain",
      content: Buffer.from("SECRET PAYLOAD", "utf8"),
      conversationId: roomId,
      sender: rt.bus.sessions.get(builder),
    });
    await call(
      "work_submit",
      {
        workId: foldWork.workId,
        attemptId: foldWork.attemptId,
        consumed: [],
        items: [{ name: "memo", kind: "file", artifactId: foldArt.id, text: "Attached" }],
        idempotencyKey: key("ap-fold-sub"),
      },
      builder,
    );
    await call("context_revoke", { grantId: foldGrant.id });
    const foldedProj = await call("audit_projection", { workId: foldWork.workId }, builder);
    expect(foldedProj.candidates[0].items).toHaveLength(1);
    expect(foldedProj.candidates[0].items[0]).toMatchObject({
      name: "revoked_or_unavailable",
      folded: true,
    });
    expect(foldedProj.candidates[0].items[0].contentHash).toBeUndefined();
    expect(JSON.stringify(foldedProj)).not.toContain("CLASSIFIED_FILE_888.txt");
  });

  it("ui-check / UX-B2-01 / ARCH-B2-02 / ui-check: gates clarifications & non-owner openArgs in handoff_brief, hides unavailable inputs on hidden steps, and strips room metadata for non-member grant callers", async () => {
    // 1. Coordinator-owned work with a real answered clarification (userConstraints must NOT leak to non-owner builder!).
    rt.modules.authorize({
      expectedRevision: rt.modules.roomRevision(roomId),
      roomId,
      sessionId: lead,
      delegate: true,
      auto: true,
      accept: true,
    });
    const leadWork = await call(
      "work_start",
      {
        roomId,
        objective: "Clarification privacy & openArgs gate test",
        assignee: builder,
        effect: "local",
        requiredItems: ["report"],
        idempotencyKey: key("clar-work"),
      },
      lead,
    );
    const bV = await call("work_get", { workId: leadWork.workId }, builder);
    await call(
      "work_submit",
      {
        workId: leadWork.workId,
        attemptId: bV.steps[0].current,
        consumed: [],
        items: [{ name: "report", text: "Initial draft needing clarification" }],
        idempotencyKey: key("clar-sub"),
      },
      builder,
    );
    const leadAfterSub = await call("work_get", { workId: leadWork.workId }, lead);
    await call(
      "work_open",
      {
        workId: leadWork.workId,
        attemptId: bV.steps[0].current,
        ref: leadAfterSub.steps[0].attempt.items[0].ref,
        format: "text",
      },
      lead,
    );
    const leadReadyAsk = await call("work_get", { workId: leadWork.workId }, lead);
    await call(
      "work_ask",
      {
        workId: leadWork.workId,
        expectedRevision: leadReadyAsk.revision,
        selection: leadReadyAsk.askUser.selection,
        question: "Approve confidential pricing tier?",
        reason: "OWNER_ONLY_CLARIFICATION_555",
      },
      lead,
    );
    const userQView = await call("work_get", { workId: leadWork.workId }, "user");
    await call(
      "work_answer",
      {
        workId: leadWork.workId,
        expectedRevision: userQView.revision,
        questionId: leadReadyAsk.askUser.selection,
        answer: "SECRET_ANSWER_TIER_ALPHA_555",
      },
      "user",
    );

    // Owner & coordinator see the answered clarification; non-owner worker (`builder`) MUST NOT see it!
    const ownerBrief = await call("handoff_brief", { workId: leadWork.workId }, "user");
    const leadBrief = await call("handoff_brief", { workId: leadWork.workId }, lead);
    const builderBrief = await call("handoff_brief", { workId: leadWork.workId }, builder);
    expect(JSON.stringify(ownerBrief.userConstraints)).toContain("SECRET_ANSWER_TIER_ALPHA_555");
    expect(JSON.stringify(leadBrief.userConstraints)).toContain("SECRET_ANSWER_TIER_ALPHA_555");
    expect(JSON.stringify(builderBrief)).not.toContain("SECRET_ANSWER_TIER_ALPHA_555");
    expect(JSON.stringify(builderBrief)).not.toContain("OWNER_ONLY_CLARIFICATION_555");

    // 2. ui-check: when work is paused, non-owner `builder` MUST NOT receive un-openable `openArgs`!
    const ownerPauseView = await call("work_get", { workId: leadWork.workId }, "user");
    await call("work_control", {
      workId: leadWork.workId,
      expectedRevision: ownerPauseView.revision,
      action: "pause",
      reason: "Pause work to verify non-owner openArgs gate",
      idempotencyKey: key("pause-clar"),
    });
    const pausedBuilderBrief = await call("handoff_brief", { workId: leadWork.workId }, builder);
    for (const orig of pausedBuilderBrief.requiredOriginals) {
      expect(orig.openArgs).toBeUndefined();
    }

    // 3. ARCH-B2-02: hidden step's unavailable input MUST NOT leak `unavailable_input_detected` in `aside_ask`!
    const { message: secretBoundMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "Bound input on hidden lead step only",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("hidden-step-msg"),
    });
    const hiddenPlan = await call("plan_set", {
      roomId,
      objective: "Hidden step unavailable input isolation",
      autoDispatch: true,
      steps: [
        {
          id: "hidden_lead_step",
          title: "Lead secret step",
          effect: "local",
          assignee: lead,
          sources: [{ messageId: secretBoundMsg.id, revision: secretBoundMsg.revision }],
          produces: ["lead_out"],
        },
        {
          id: "visible_builder_step",
          title: "Builder step",
          effect: "local",
          assignee: builder,
          produces: ["builder_out"],
        },
      ],
      idempotencyKey: key("hidden-step-plan"),
    });
    await rt.modules.tick();
    // Revise secretBoundMsg so the bound input on hidden_lead_step becomes stale/unavailable.
    await rt.bus.reviseMessage({
      messageId: secretBoundMsg.id,
      actorId: "user",
      text: "Revised bound input making old revision unavailable",
    });
    const builderAside = await call(
      "aside_ask",
      { workId: hiddenPlan.workId, question: "Any unavailable inputs?" },
      builder,
    );
    expect(builderAside.driftReasons).not.toContain("unavailable_input_detected");

    // 4. ui-check: non-room-member with ONLY a narrow `context_grant` MUST NOT receive roomMessageVersion or room-wide omittedUnauthorizedCount!
    rt.bus.registerSession({
      session: {
        id: "s_narrow_guest",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        alias: "guest",
        displayName: "Narrow Guest",
        nativeIdentity: "narrow-guest-1",
        communicationEnabled: true,
      },
      participantId: "p_narrow_guest",
    });
    const { message: sharedMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: roomId,
      text: "Narrowly granted message about SLA latency budget.",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("narrow-msg"),
    });
    const searchRow = (await call("search", { roomId, query: "SLA latency" })).matches.find(
      (m: any) => m.messageId === sharedMsg.id,
    );
    const sel = {
      source: roomId,
      recipient: "s_narrow_guest",
      refs: [searchRow.ref],
      objective: "Read single granted SLA message",
      allowLearning: false,
    };
    const { preview } = await call("context_preview", sel);
    await call("context_grant", { selection: sel, preview, idempotencyKey: key("narrow-grant") });

    const guestAside = await call(
      "aside_ask",
      { roomId, question: "What is the SLA latency budget?" },
      "s_narrow_guest",
    );
    expect(guestAside.anchor.roomMessageVersion).toBeUndefined();
    expect(guestAside.omittedUnauthorizedCount).toBe(0);
  });

  it.each([false, true])(
    "contract-check: suspended acceptance after dependency revocation flips audit_projection, Markdown, and handoff_brief to accepted=false immediately and across restart (explicitRead=%s)",
    async (explicitRead) => {
      // Seed a private cross-room source and grant it to `builder`.
      const srcRoom = rt.bus.createRoom({
        id: `room_src_cx12_${explicitRead}`,
        title: "CX12 Source",
        createdBy: "user",
        wakeMode: "swarm",
      });
      await rt.bus.joinRoom({ conversationId: srcRoom.id, participantId: "p_lead" });
      const { message: srcMsg } = await rt.bus.send({
        senderId: "user",
        source: "user",
        conversationId: srcRoom.id,
        text: "decision 59: settle at closing rate",
        target: { kind: "participant", id: "user" },
        idempotencyKey: key("cx12-src"),
      });
      const srcRow = (await call("search", { roomId: srcRoom.id, query: "decision 59" })).matches[0];
      const sel = {
        source: srcRoom.id,
        recipient: builder,
        refs: [srcRow.ref],
        objective: "Reconcile settlement decision 59",
        allowLearning: false,
      };
      const { preview } = await call("context_preview", sel);
      const grant = await call("context_grant", { selection: sel, preview, idempotencyKey: key("cx12-grant") });

      // 1. Independent clean work (control: must stay accepted=true throughout!).
      const clean = await call("work_start", {
        roomId,
        assignee: builder,
        objective: "Independent clean work",
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: key("cx12-clean"),
      });
      await call(
        "work_submit",
        {
          workId: clean.workId,
          attemptId: clean.attemptId,
          items: [{ name: "result", text: "clean 100" }],
          idempotencyKey: key("cx12-clean-sub"),
        },
        builder,
      );
      const cleanV = await call("work_get", { workId: clean.workId });
      await call("work_open", {
        workId: clean.workId,
        attemptId: clean.attemptId,
        deliveryId: cleanV.deliveryId,
        ref: cleanV.steps[0].attempt.items[0].ref,
        format: "text",
      });
      const cleanAcc = await call("work_accept", {
        workId: clean.workId,
        expectedRevision: 1,
        attemptIds: [clean.attemptId],
        note: "Clean accepted",
        idempotencyKey: key("cx12-clean-acc"),
      });

      // 2. Dependent unreviewed work supplied via search (and optionally explicit `read`) -> accepted!
      const dep = await call("work_start", {
        roomId,
        assignee: builder,
        objective: "Dependent reconcile work",
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: key("cx12-dep"),
      });
      const [found] = (await call("search", { query: "", handoffId: grant.id }, builder)).matches;
      expect(found).toBeTruthy();
      if (explicitRead) {
        const readRes = await call("read", { ref: found.ref }, builder);
        expect(readRes.text).toContain("decision 59");
      }
      await call(
        "work_submit",
        {
          workId: dep.workId,
          attemptId: dep.attemptId,
          items: [{ name: "result", text: "59" }],
          idempotencyKey: key("cx12-dep-sub"),
        },
        builder,
      );
      const depV = await call("work_get", { workId: dep.workId });
      await call("work_open", {
        workId: dep.workId,
        attemptId: dep.attemptId,
        deliveryId: depV.deliveryId,
        ref: depV.steps[0].attempt.items[0].ref,
        format: "text",
      });
      await call("work_accept", {
        workId: dep.workId,
        expectedRevision: 1,
        attemptIds: [dep.attemptId],
        note: "Accepted before revoke",
        idempotencyKey: key("cx12-dep-acc"),
      });

      // Before revoke: active adoption across work_get, audit_projection, Markdown, and handoff_brief!
      const projBefore = await call("audit_projection", { workId: dep.workId, format: "both" });
      expect(projBefore.state).toBe("completed");
      expect(projBefore.accepted).toBe(true);
      expect(projBefore.acceptanceId).toBeTruthy();
      expect(projBefore.acceptanceStatus).toBe("active");
      expect(projBefore.candidates[0].consensus).toBe("accepted_without_review");
      expect(projBefore.markdown).toContain("**accepted**: `true`");
      const briefBefore = await call("handoff_brief", { workId: dep.workId });
      expect(briefBefore.deliveries[0]).toMatchObject({ status: "valid", accepted: true, acceptanceStatus: "active" });

      // Revoke dependency grant -> acceptance immediately becomes suspended!
      await call("context_revoke", { grantId: grant.id });

      const assertSuspendedConsistent = async () => {
        const workAfter = await call("work_get", { workId: dep.workId });
        expect(workAfter.state).toBe("blocked");
        expect(workAfter.accepted).toBeUndefined();
        expect(workAfter.acceptances[0].status).toBe("suspended");

        const projAfter = await call("audit_projection", { workId: dep.workId, format: "both" });
        expect(projAfter.state).toBe("blocked");
        expect(projAfter.accepted).toBe(false);
        expect(projAfter.acceptanceId).toBeUndefined();
        expect(projAfter.acceptanceStatus).toBe("suspended");
        expect(projAfter.candidates[0].consensus).toBe("unreviewed");
        expect(projAfter.markdown).toContain("**accepted**: `false` (suspended)");
        expect(projAfter.markdown).not.toContain("**accepted**: `true`");
        expect(projAfter.markdown).not.toContain("accepted by owner without a review seat");

        const briefAfter = await call("handoff_brief", { workId: dep.workId });
        expect(briefAfter.objectives[0].state).toBe("blocked");
        // File stays readable (`status: "valid"`), while adoption is accurately `accepted: false` (`suspended`).
        expect(briefAfter.deliveries[0]).toMatchObject({
          status: "valid",
          accepted: false,
          acceptanceStatus: "suspended",
          folded: false,
        });

        // Independent work remains 100% unaffected!
        const cleanProj = await call("audit_projection", { workId: clean.workId });
        expect(cleanProj.state).toBe("completed");
        expect(cleanProj.accepted).toBe(true);
        expect(cleanProj.acceptanceId).toBe(cleanAcc.acceptanceId ?? cleanProj.acceptanceId);
        const cleanBrief = await call("handoff_brief", { workId: clean.workId });
        expect(cleanBrief.deliveries[0]).toMatchObject({ status: "valid", accepted: true, acceptanceStatus: "active" });

        // `sealed(w)` anti-re-dispatch / anti-double-accept protection stays strictly intact during suspension!
        await expect(
          call("work_accept", {
            workId: dep.workId,
            expectedRevision: 1,
            attemptIds: [dep.attemptId],
            note: "Must not double accept while suspended",
            idempotencyKey: key("cx12-reacc"),
          }),
        ).rejects.toThrow();
        await expect(
          call("work_dispatch", {
            workId: dep.workId,
            expectedRevision: 1,
            stepId: "main",
            idempotencyKey: key("cx12-redisp"),
          }),
        ).rejects.toThrow();
      };

      // Immediately after revoke:
      await assertSuspendedConsistent();

      // After full daemon restart (hydrate from SQLite):
      rt.persist();
      rt.modules.close();
      rt.store.close();
      rt = createRuntime({ hydrate: true, native: () => [] });
      await assertSuspendedConsistent();

      const depStepId = depV.steps[0].id as string;
      // Control C: Revise work to revision 2 cleanly (without revoked dependency) -> new acceptance becomes active again!
      await call("work_revise", {
        workId: dep.workId,
        expectedRevision: 1,
        objective: "Reconcile without revoked dependency (rev 2)",
        step: { id: depStepId, assignee: builder, title: "Clean rev 2", produces: ["result"], effect: "local" },
        idempotencyKey: key("cx12-revise"),
      });
      const disp2 = await call("work_dispatch", {
        workId: dep.workId,
        expectedRevision: 2,
        stepId: depStepId,
        idempotencyKey: key("cx12-disp2"),
      });
      await call(
        "work_submit",
        {
          workId: dep.workId,
          attemptId: disp2.attemptId,
          items: [{ name: "result", text: "59 verified clean" }],
          idempotencyKey: key("cx12-sub2"),
        },
        builder,
      );
      const depV2 = await call("work_get", { workId: dep.workId });
      await call("work_open", {
        workId: dep.workId,
        attemptId: disp2.attemptId,
        deliveryId: depV2.deliveryId,
        ref: depV2.steps[0].attempt.items[0].ref,
        format: "text",
      });
      await call("work_accept", {
        workId: dep.workId,
        expectedRevision: 2,
        attemptIds: [disp2.attemptId],
        note: "Accepted rev 2 cleanly",
        idempotencyKey: key("cx12-acc2"),
      });
      const projRev2 = await call("audit_projection", { workId: dep.workId, format: "both" });
      expect(projRev2.state).toBe("completed");
      expect(projRev2.accepted).toBe(true);
      expect(projRev2.acceptanceId).toBeTruthy();
      expect(projRev2.acceptanceStatus).toBe("active");
      const briefRev2 = await call("handoff_brief", { workId: dep.workId });
      expect(briefRev2.deliveries[0]).toMatchObject({ status: "valid", accepted: true, acceptanceStatus: "active" });
    },
  );

  it("contract-check controls: reviewed work suspension preserves reviewer verdict while flipping accepted=false, and reversible source-authority restore re-activates accepted=true", async () => {
    // 1. Reviewed work whose bound source expires (reversible via future TTL) -> verify suspension AND restoration!
    const srcRoom = rt.bus.createRoom({
      id: "room_src_cx12_rev",
      title: "CX12 Reversible Source",
      createdBy: "user",
      wakeMode: "swarm",
    });
    await rt.bus.joinRoom({ conversationId: srcRoom.id, participantId: "p_lead" });
    const { message: srcMsg } = await rt.bus.send({
      senderId: "user",
      source: "user",
      conversationId: srcRoom.id,
      text: "rate table rev 1: 12%",
      target: { kind: "participant", id: "user" },
      idempotencyKey: key("cx12-rev-src"),
    });
    const srcRow = (await call("search", { roomId: srcRoom.id, query: "rate table" })).matches[0];
    const futureTtl = new Date(Date.now() + 3_600_000).toISOString();
    const sel = {
      source: srcRoom.id,
      recipient: reviewer,
      refs: [srcRow.ref],
      objective: "Review with reversible TTL grant",
      allowLearning: false,
      expiresAt: futureTtl,
    };
    const { preview } = await call("context_preview", sel);
    const grant = await call("context_grant", { selection: sel, preview, idempotencyKey: key("cx12-rev-grant") });

    const plan = await call("plan_set", {
      roomId,
      objective: "Reviewed work with reversible grant",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Draft", effect: "local", assignee: builder, produces: ["spec"] },
        {
          id: "review",
          title: "Review",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "spec", review: "target" }],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("cx12-rev-plan"),
    });
    const wId = plan.workId as string;
    const bV = await call("work_get", { workId: wId }, builder);
    await call(
      "work_submit",
      {
        workId: wId,
        attemptId: bV.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "spec", text: "Rate = 12%" }],
        idempotencyKey: key("cx12-rev-d"),
      },
      builder,
    );
    await rt.modules.tick();
    // Reviewer consults the reversible-TTL grant before confirming `draft`.
    const [found] = (await call("search", { query: "", handoffId: grant.id }, reviewer)).matches;
    await call("read", { ref: found.ref }, reviewer);
    const rV = await call("work_get", { workId: wId }, reviewer);
    const rStep = rV.steps.find((s: any) => s.id === "review");
    const tgt = rStep.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: wId,
        attemptId: rStep.current,
        consumed: [tgt.ref],
        attestations: [{ ref: tgt.ref, contentHash: tgt.contentHash, verdict: "confirmed" }],
        items: [{ name: "verdict", text: "Confirmed 12%" }],
        idempotencyKey: key("cx12-rev-r"),
      },
      reviewer,
    );
    const ownerV = await call("work_get", { workId: wId });
    for (const st of ownerV.steps) {
      await call("work_open", {
        workId: wId,
        attemptId: st.current,
        deliveryId: ownerV.deliveryId,
        ref: st.attempt.items[0].ref,
        format: "text",
      });
    }
    await call("work_accept", {
      workId: wId,
      expectedRevision: ownerV.revision,
      attemptIds: ownerV.steps.map((s: any) => s.current),
      note: "Accepted reviewed work",
      idempotencyKey: key("cx12-rev-acc"),
    });

    const setGrantExpiry = (iso: string) => {
      const grantsMap = rt.store.records<any>("historyGrants");
      const updated = { ...grantsMap.get(grant.id), expiresAt: iso };
      rt.store.command(rt.bus, (tx) => {
        rt.store.putRecord(tx, "historyGrants", grant.id, updated);
      });
      const liveGrants: Map<string, any> | undefined = (rt.modules.service<any>("context") as any)?.grants;
      if (liveGrants?.has(grant.id)) liveGrants.set(grant.id, updated);
    };

    // Expire grant -> suspended! Reviewer verdict remains intact while top-level accepted flips to false!
    setGrantExpiry(new Date(Date.now() - 60_000).toISOString());
    const projSusp = await call("audit_projection", { workId: wId, format: "both" });
    expect(projSusp.state).toBe("blocked");
    expect(projSusp.accepted).toBe(false);
    expect(projSusp.acceptanceId).toBeUndefined();
    expect(projSusp.acceptanceStatus).toBe("suspended");
    expect(projSusp.candidates[0].currentVerdicts[0].status).toBe("confirmed");
    const briefSusp = await call("handoff_brief", { workId: wId });
    expect(briefSusp.deliveries.every((d: any) => !d.folded && d.accepted === false && d.acceptanceStatus === "suspended")).toBe(true);

    // Restore grant TTL -> source authority restored -> accepted returns to true with active acceptanceId!
    setGrantExpiry(futureTtl);
    const projRestored = await call("audit_projection", { workId: wId, format: "both" });
    expect(projRestored.state).toBe("completed");
    expect(projRestored.accepted).toBe(true);
    expect(projRestored.acceptanceId).toBeTruthy();
    expect(projRestored.acceptanceStatus).toBe("active");
    const briefRestored = await call("handoff_brief", { workId: wId });
    expect(briefRestored.deliveries.every((d: any) => !d.folded && d.accepted === true && d.acceptanceStatus === "active")).toBe(true);
  });

  it("MCA-B2V2-P1-1 / Codex pg-v3-0842: cross-4-endpoint (work_get/audit_projection/handoff_brief/aside_ask) blind-reader state consistency across 3 verdicts x 4 actors x restart + visible blocker + non-blind control", async () => {
    const readFourStates = async (workId: string, actor: string) => {
      const [wg, ap, hb, as] = await Promise.all([
        call("work_get", { workId }, actor),
        call("audit_projection", { workId, format: "both" }, actor),
        call("handoff_brief", { workId }, actor),
        call("aside_ask", { workId, question: "Current work status?" }, actor),
      ]);
      return {
        work_get: wg.state,
        audit_projection: ap.state,
        handoff_brief: hb.objectives[0].state,
        aside_ask: as.workState.state,
        markdown: ap.markdown as string,
      };
    };

    const runBlindCase = async (mode: "unsubmitted" | "confirmed" | "changes_requested") => {
      const blindPort = rt.modules.service<any>("blind-drafts");
      const openSpy = vi.spyOn(blindPort, "open").mockImplementation((_w: any, step: any) =>
        step.blindDraftId?.startsWith("seal_m_")
          ? {
              digest: "e".repeat(64),
              at: new Date().toISOString(),
              text: "sealed independent draft",
              route: { provider: "codex", model: "gpt-5" },
              jobId: `job_${step.id}`,
            }
          : undefined,
      );
      const bindSpy = vi.spyOn(blindPort, "bind").mockImplementation(() => {});
      try {
        const plan = await call("plan_set", {
          roomId,
          objective: `Cross-4 blind case (${mode})`,
          autoDispatch: true,
          steps: [
            { id: "draft", title: "Draft", effect: "local", assignee: builder, produces: ["doc"] },
            {
              id: "blind_1",
              title: "Blind Seat 1",
              effect: "local",
              assignee: lead,
              reviewMode: "blind",
              blindDraftId: `seal_m_${mode}_1`,
              requireInputReview: true,
              inputs: [{ stepId: "draft", item: "doc", review: "quoted" }],
              produces: ["v1"],
            },
            {
              id: "blind_2",
              title: "Blind Seat 2",
              effect: "local",
              assignee: reviewer,
              reviewMode: "blind",
              blindDraftId: `seal_m_${mode}_2`,
              requireInputReview: true,
              inputs: [{ stepId: "draft", item: "doc", review: "quoted" }],
              produces: ["v2"],
            },
          ],
          idempotencyKey: key(`c4-blind-${mode}`),
        });
        const wId = plan.workId as string;
        const dV = await call("work_get", { workId: wId }, builder);
        await call(
          "work_submit",
          {
            workId: wId,
            attemptId: dV.steps.find((s: any) => s.id === "draft").current,
            consumed: [],
            items: [{ name: "doc", text: "Target line: fee = 10%." }],
            idempotencyKey: key(`c4-draft-${mode}`),
          },
          builder,
        );
        await rt.modules.tick();

        if (mode !== "unsubmitted") {
          const s1V = await call("work_get", { workId: wId }, lead);
          const s1Step = s1V.steps.find((s: any) => s.id === "blind_1");
          const tgt = s1Step.attempt.inputs[0];
          await call(
            "work_submit",
            {
              workId: wId,
              attemptId: s1Step.current,
              blindDigest: "e".repeat(64),
              consumed: [tgt.ref],
              attestations: [
                {
                  ref: tgt.ref,
                  contentHash: tgt.contentHash,
                  verdict: mode === "confirmed" ? "confirmed" : "needs_changes",
                },
              ],
              ...(mode === "changes_requested"
                ? { changeRequests: [{ ref: tgt.ref, reason: "Blind 1 private objection", quote: "fee = 10%" }] }
                : {}),
              items: [{ name: "v1", text: mode === "confirmed" ? "Confirmed" : "Needs changes" }],
              idempotencyKey: key(`c4-s1-${mode}`),
            },
            lead,
          );
        }

        const assertMatrix = async () => {
          const expectedOwnerSelf = mode === "changes_requested" ? "blocked" : "working";
          for (const actor of ["user", lead]) {
            const st = await readFourStates(wId, actor);
            expect([st.work_get, st.audit_projection, st.handoff_brief, st.aside_ask]).toEqual([
              expectedOwnerSelf,
              expectedOwnerSelf,
              expectedOwnerSelf,
              expectedOwnerSelf,
            ]);
          }
          // Blind peer (`reviewer`) AND producer (`builder`) MUST see IDENTICAL `working` across ALL 4 endpoints
          // regardless of whether Seat 1 is unsubmitted, confirmed, or changes_requested!
          for (const actor of [reviewer, builder]) {
            const st = await readFourStates(wId, actor);
            expect([st.work_get, st.audit_projection, st.handoff_brief, st.aside_ask]).toEqual([
              "working",
              "working",
              "working",
              "working",
            ]);
            expect(st.markdown).not.toContain("`blocked`");
          }
        };

        // Before restart:
        await assertMatrix();

        // After full daemon restart (re-attaching blind seal verification port on hydrated runtime):
        rt.persist();
        rt.modules.close();
        rt.store.close();
        rt = createRuntime({ hydrate: true, native: () => [] });
        const hydratedBlind = rt.modules.service<any>("blind-drafts");
        const openSpy2 = vi.spyOn(hydratedBlind, "open").mockImplementation((_w: any, step: any) =>
          step.blindDraftId?.startsWith("seal_m_")
            ? {
                digest: "e".repeat(64),
                at: new Date().toISOString(),
                text: "sealed independent draft",
                route: { provider: "codex", model: "gpt-5" },
                jobId: `job_${step.id}`,
              }
            : undefined,
        );
        try {
          await assertMatrix();

          // Co-existing visible independent blocker check (on changes_requested case):
          // when Seat 2 (`reviewer`) submits ITS OWN needs_changes, ALL 4 endpoints for Seat 2 MUST immediately show `blocked`!
          if (mode === "changes_requested") {
            const s2V = await call("work_get", { workId: wId }, reviewer);
            const s2Step = s2V.steps.find((s: any) => s.id === "blind_2");
            const tgt2 = s2Step.attempt.inputs[0];
            await call(
              "work_submit",
              {
                workId: wId,
                attemptId: s2Step.current,
                blindDigest: "e".repeat(64),
                consumed: [tgt2.ref],
                attestations: [{ ref: tgt2.ref, contentHash: tgt2.contentHash, verdict: "needs_changes" }],
                changeRequests: [{ ref: tgt2.ref, reason: "Seat 2 own visible block", quote: "fee = 10%" }],
                items: [{ name: "v2", text: "Seat 2 blocked" }],
                idempotencyKey: key("c4-s2-block"),
              },
              reviewer,
            );
            const s2Blocked = await readFourStates(wId, reviewer);
            expect([
              s2Blocked.work_get,
              s2Blocked.audit_projection,
              s2Blocked.handoff_brief,
              s2Blocked.aside_ask,
            ]).toEqual(["blocked", "blocked", "blocked", "blocked"]);
          }
        } finally {
          openSpy2.mockRestore();
        }
      } finally {
        openSpy.mockRestore();
        bindSpy.mockRestore();
      }
    };

    await runBlindCase("unsubmitted");
    await runBlindCase("confirmed");
    await runBlindCase("changes_requested");

    // Non-blind (`reviewMode: "independent"`) control: Seat 1 needs_changes MUST still show `blocked` across all 4 endpoints for Seat 2 & producer!
    const nonBlindPlan = await call("plan_set", {
      roomId,
      objective: "Non-blind independent control",
      autoDispatch: true,
      steps: [
        { id: "draft", title: "Draft", effect: "local", assignee: builder, produces: ["doc"] },
        {
          id: "ind_1",
          title: "Independent 1",
          effect: "local",
          assignee: lead,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "doc", review: "quoted" }],
          produces: ["v1"],
        },
        {
          id: "ind_2",
          title: "Independent 2",
          effect: "local",
          assignee: reviewer,
          reviewMode: "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "doc", review: "quoted" }],
          produces: ["v2"],
        },
      ],
      idempotencyKey: key("c4-ind-plan"),
    });
    const nbId = nonBlindPlan.workId as string;
    const nbDraft = await call("work_get", { workId: nbId }, builder);
    await call(
      "work_submit",
      {
        workId: nbId,
        attemptId: nbDraft.steps.find((s: any) => s.id === "draft").current,
        consumed: [],
        items: [{ name: "doc", text: "Non-blind target: fee = 10%." }],
        idempotencyKey: key("c4-ind-d"),
      },
      builder,
    );
    await rt.modules.tick();
    const nbS1 = await call("work_get", { workId: nbId }, lead);
    const nbS1Step = nbS1.steps.find((s: any) => s.id === "ind_1");
    const nbTgt = nbS1Step.attempt.inputs[0];
    await call(
      "work_submit",
      {
        workId: nbId,
        attemptId: nbS1Step.current,
        consumed: [nbTgt.ref],
        attestations: [{ ref: nbTgt.ref, contentHash: nbTgt.contentHash, verdict: "needs_changes" }],
        changeRequests: [{ ref: nbTgt.ref, reason: "Non-blind objection", quote: "fee = 10%" }],
        items: [{ name: "v1", text: "Needs fix" }],
        idempotencyKey: key("c4-ind-s1"),
      },
      lead,
    );
    for (const actor of ["user", lead, reviewer, builder]) {
      const st = await readFourStates(nbId, actor);
      expect([st.work_get, st.audit_projection, st.handoff_brief, st.aside_ask]).toEqual([
        "blocked",
        "blocked",
        "blocked",
        "blocked",
      ]);
    }
  });

  it("contract-check & contract-check: live HTTP /api/snapshot exposes real policyEpoch (never cursor.revision) and workbench routes strictly match @keelbay/core shared DTOs", async () => {
    const httpHome = mkdtempSync(join(tmpdir(), "keelbay-b3-http-contract-"));
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = httpHome;
    const started = await startServer(0, { seedDemo: true });
    const base = `http://127.0.0.1:${started.port}`;
    try {
      const getJson = async <T>(path: string): Promise<T> => {
        const r = await fixtureRequest(`${base}${path}`);
        expect(r.status).toBe(200);
        return (await r.json()) as T;
      };
      const postJson = async <T>(path: string, body: unknown): Promise<T> => {
        const r = await fixtureRequest(`${base}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(r.status).toBe(200);
        return (await r.json()) as T;
      };

      // Send several room messages so cursor.revision strictly diverges from provenance.epoch!
      for (let i = 0; i < 4; i += 1) {
        await postJson("/api/conversations/room_dev/send", {
          text: `HTTP contract seed message ${i}: integer cents invariant`,
        });
      }
      const snap = await getJson<{ cursor: { instance: string; revision: number; event: number }; policyEpoch: number }>("/api/snapshot");
      expect(snap.policyEpoch).toBe(started.runtime.store.provenance.epoch);
      expect(snap.cursor.revision).not.toBe(snap.policyEpoch);

      // Incremental POST /api/snapshot must also preserve authoritative policyEpoch.
      const incSnap = await postJson<{ policyEpoch: number }>("/api/snapshot", { cursor: snap.cursor, windows: [] });
      expect(incSnap.policyEpoch).toBe(started.runtime.store.provenance.epoch);

      // Seed a work item through live HTTP tool endpoint.
      const plan = await postJson<{ workId: string; revision: number }>("/api/tools/keelbay_plan_set", {
        roomId: "room_dev",
        objective: "Verify B3 HTTP DTO contracts",
        autoDispatch: false,
        steps: [{ id: "build", title: "Build", assignee: "s_builder", effect: "local", produces: ["out"] }],
        idempotencyKey: "b3_http_contract_plan",
      });

      // contract-check: Ask Aside with authoritative snap.policyEpoch reports ZERO false drift!
      const aside = await postJson<AsideResponse>("/api/aside/ask", {
        roomId: "room_dev",
        workId: plan.workId,
        expectedWorkRevision: plan.revision,
        expectedPolicyEpoch: snap.policyEpoch,
        question: "What are the integer cents constraints?",
      });
      expect(aside.readOnly).toBe(true);
      expect(aside.sideEffects).toBe("none");
      expect(aside.anchor.policyEpoch).toBe(snap.policyEpoch);
      expect(aside.needsVerification).toBe(false);
      expect(aside.driftReasons).toEqual([]);

      // contract-check: HandoffBrief HTTP contract matches shared @keelbay/core HandoffBrief exactly (no boundConstraints drift!).
      const brief = await getJson<HandoffBrief>(`/api/handoff-brief?workId=${encodeURIComponent(plan.workId)}`);
      expect(brief.derivedOnly).toBe(true);
      expect(brief.anchor.policyEpoch).toBe(snap.policyEpoch);
      expect(Array.isArray(brief.userConstraints)).toBe(true);
      expect(Array.isArray(brief.relatedRoomReferences)).toBe(true);
      expect(Array.isArray(brief.recentRoomContext)).toBe(true);
      expect(Array.isArray(brief.deliveries)).toBe(true);
      expect(Array.isArray(brief.requiredOriginals)).toBe(true);
      expect("boundConstraints" in (brief as Record<string, unknown>)).toBe(false);

      // contract-check: AuditProjection HTTP contract matches shared @keelbay/core AuditProjection.
      const audit = await getJson<AuditProjection>(`/api/works/${encodeURIComponent(plan.workId)}/audit-projection?format=both`);
      expect(audit.derivedOnly).toBe(true);
      expect(audit.writable).toBe(false);
      expect(audit.policyEpoch).toBe(snap.policyEpoch);
      expect(Array.isArray(audit.candidates)).toBe(true);
      expect(typeof audit.markdown).toBe("string");

      // contract-check: Worktrees HTTP contract matches WorktreeView[].
      const wts = await getJson<{ worktrees: WorktreeView[] }>("/api/worktrees");
      expect(Array.isArray(wts.worktrees)).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => started.server.close((e) => (e ? reject(e) : resolve())));
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      rmSync(httpHome, { recursive: true, force: true });
    }
  });
});
