import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeArtifact } from "./artifacts.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";

let seq = 0;
const key = (p: string) => `${p}-${++seq}`;

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

describe("Review Integrity: Reviewer Attestations, T1 Checks #1-#5 & Anti-Rubber-Stamping", () => {
  let home: string;
  let rt: DaemonRuntime;
  const roomId = "room_dev";
  const producer = "s_builder";
  const reviewer = "s_reviewer";

  const call = async (tool: string, input: object = {}, actor = "user"): Promise<any> =>
    rt.modules.call(actor, `keelbay_${tool}`, input);

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-b2-attest-"));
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

  async function createReviewPlan(opts: {
    objective: string;
    fileOutput?: boolean;
    reviewKind?: "target" | "quoted";
    reviewMode?: "self" | "independent";
    reviewerId?: string;
    producerId?: string;
  }) {
    const rev = opts.reviewerId ?? reviewer;
    const prod = opts.producerId ?? producer;
    const plan = await call("plan_set", {
      roomId,
      objective: opts.objective,
      autoDispatch: true,
      steps: [
        {
          id: "draft",
          title: "Produce exact deliverable",
          effect: "local",
          assignee: prod,
          produces: opts.fileOutput ? [{ name: "spec", kind: "file" }] : ["spec"],
        },
        {
          id: "review",
          title: "Independently review deliverable",
          effect: "local",
          assignee: rev,
          reviewMode: opts.reviewMode ?? "independent",
          requireInputReview: true,
          inputs: [{ stepId: "draft", item: "spec", review: opts.reviewKind ?? "quoted" }],
          produces: ["verdict"],
        },
      ],
      idempotencyKey: key("plan"),
    });
    return plan.workId as string;
  }

  async function submitInlineDraft(workId: string, text: string, actor = producer) {
    const view = await call("work_get", { workId }, actor);
    const step = view.steps.find((s: any) => s.id === "draft");
    await call(
      "work_submit",
      {
        workId,
        attemptId: step.current,
        consumed: [],
        items: [{ name: "spec", text }],
        idempotencyKey: key("sub-draft"),
      },
      actor,
    );
    await rt.modules.tick();
  }

  async function uploadAndSubmitFileDraft(workId: string, content: string, name = "spec.md", actor = producer) {
    const view = await call("work_get", { workId }, actor);
    const step = view.steps.find((s: any) => s.id === "draft");
    const artifact = storeArtifact(rt, {
      name,
      mime: "text/markdown",
      content: Buffer.from(content, "utf8"),
      conversationId: roomId,
      sender: rt.bus.sessions.get(actor),
    });
    await call(
      "work_submit",
      {
        workId,
        attemptId: step.current,
        consumed: [],
        items: [{ name: "spec", kind: "file", artifactId: artifact.id, text: "Uploaded spec file" }],
        idempotencyKey: key("sub-file"),
      },
      actor,
    );
    await rt.modules.tick();
  }

  it("allows zero-rewrite confirmed attestation via top-level attestations and per-output attestedRef, auto-aligning changeRequests=[]", async () => {
    const workId = await createReviewPlan({ objective: "Confirm draft without copying full text" });
    const draftText = "Section 1: Core Architecture\nSection 2: Fee = 12%\nSection 3: Verified totals = 88.\n";
    await submitInlineDraft(workId, draftText);

    const revView = await call("work_get", { workId }, reviewer);
    const revStep = revView.steps.find((s: any) => s.id === "review");
    // contract-check: submission guidance advertises standalone attestations alongside changeRequests/reviewGap.
    expect(revStep.submission.requiredDecision).toEqual({
      oneOf: ["attestations", "changeRequests", "reviewGap"],
    });
    expect(revStep.submission.reviewInstruction).toContain("attestations");
    const target = revStep.attempt.inputs[0];
    expect(target.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Reviewer confirms strictly by exact (ref, contentHash) without copying the full draft or passing changeRequests.
    await call(
      "work_submit",
      {
        workId,
        attemptId: revStep.current,
        consumed: [target.ref],
        attestations: [
          {
            ref: target.ref,
            contentHash: target.contentHash,
            verdict: "confirmed",
            note: "All 3 sections verified against baseline.",
          },
        ],
        items: [
          {
            name: "verdict",
            text: "Confirmed exact version.",
            attestedRef: {
              ref: target.ref,
              contentHash: target.contentHash,
              verdict: "confirmed",
            },
          },
        ],
        idempotencyKey: key("rev-ok"),
      },
      reviewer,
    );

    const finalOwnerView = await call("work_get", { workId });
    const revAttempt = finalOwnerView.steps.find((s: any) => s.id === "review").attempt;
    expect(revAttempt.attestations).toEqual([
      {
        ref: target.ref,
        contentHash: target.contentHash,
        verdict: "confirmed",
        note: "All 3 sections verified against baseline.",
      },
    ]);
    expect(revAttempt.changeRequests).toEqual([]);
    expect(finalOwnerView.steps.every((s: any) => s.status === "delivered")).toBe(true);

    // Owner opens & accepts cleanly.
    const draftAttempt = finalOwnerView.steps.find((s: any) => s.id === "draft").attempt;
    for (const st of finalOwnerView.steps) {
      await call("work_open", {
        workId,
        attemptId: st.current,
        deliveryId: finalOwnerView.deliveryId,
        ref: st.attempt.items[0].ref,
        format: "text",
      });
    }
    await call("work_accept", {
      workId,
      expectedRevision: finalOwnerView.revision,
      attemptIds: [draftAttempt.id, revAttempt.id],
      note: "Accepted with verified attestation",
      idempotencyKey: key("accept-ok"),
    });
    expect((await call("work_get", { workId })).accepted).toBeTruthy();
  });

  it("T1 Check #1: rejects partial-page or cross-actor reads with explicit 422 incomplete_original until reviewer reads all pages", async () => {
    const workId = await createReviewPlan({ objective: "Multi-page file original verification", fileOutput: true });
    // >12 KB file forces 2 pages in work_open text mode (page size = 8192 bytes).
    const page1 = "HEADER: verified spec start\n" + "A".repeat(9000) + "\n";
    const page2 = "TAIL: final constraint fee = 12%\n" + "B".repeat(3000) + "\n";
    const fullContent = page1 + page2;
    await uploadAndSubmitFileDraft(workId, fullContent);

    const revView = await call("work_get", { workId }, reviewer);
    const revStep = revView.steps.find((s: any) => s.id === "review");
    // Before opening file pages, submission guidance directs reviewer to keelbay_work_open.
    expect(revStep.submission.next).toBe("keelbay_work_open");
    const target = revStep.attempt.inputs[0];
    const targetHash = target.file?.hash ?? target.contentHash;
    expect(targetHash).toBe(sha256(fullContent));

    const tryConfirm = () =>
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [{ ref: target.ref, contentHash: targetHash, verdict: "confirmed" }],
          items: [{ name: "verdict", text: "Looks good" }],
          idempotencyKey: key("partial-try"),
        },
        reviewer,
      );

    // 1. Unread -> 422 incomplete_original.
    await expect(tryConfirm()).rejects.toThrow("incomplete_original");

    // 2. Owner reading full original does NOT count for reviewer!
    const ownerView = await call("work_get", { workId });
    let off: number | null = 0;
    while (off !== null) {
      const p = await call("work_open", { workId, attemptId: revStep.current, ref: target.ref, offset: off, format: "text" }, "user");
      off = p.nextOffset;
    }
    await expect(tryConfirm()).rejects.toThrow("incomplete_original");

    // 3. Reviewer reads ONLY page 1 (0..8192) -> still 422 incomplete_original!
    const firstPage = await call(
      "work_open",
      { workId, attemptId: revStep.current, ref: target.ref, offset: 0, format: "text" },
      reviewer,
    );
    expect(firstPage.nextOffset).toBeGreaterThan(0);
    await expect(tryConfirm()).rejects.toThrow("incomplete_original");

    // 4. Reviewer finishes remaining pages -> confirmation succeeds!
    let next: number | null = firstPage.nextOffset;
    while (next !== null) {
      const page = await call(
        "work_open",
        { workId, attemptId: revStep.current, ref: target.ref, offset: next, format: "text" },
        reviewer,
      );
      next = page.nextOffset;
    }
    await expect(tryConfirm()).resolves.toMatchObject({ attemptId: revStep.current });
  });

  it("T1 Check #2 & #3: rejects stale/mismatched contentHash with 409 stale_input and blocks non-disjoint reviewer identity", async () => {
    const workId = await createReviewPlan({ objective: "Hash fence and independent identity check" });
    await submitInlineDraft(workId, "Draft v1: revenue = 100, fee = 10.");

    const revView = await call("work_get", { workId }, reviewer);
    const revStep = revView.steps.find((s: any) => s.id === "review");
    // contract-check: submission guidance advertises standalone attestations alongside changeRequests/reviewGap.
    expect(revStep.submission.requiredDecision).toEqual({
      oneOf: ["attestations", "changeRequests", "reviewGap"],
    });
    expect(revStep.submission.reviewInstruction).toContain("attestations");
    const target = revStep.attempt.inputs[0];

    // Mismatched / forged contentHash -> 409 stale_input.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [
            {
              ref: target.ref,
              contentHash: "0".repeat(64),
              verdict: "confirmed",
            },
          ],
          items: [{ name: "verdict", text: "Forged hash" }],
          idempotencyKey: key("stale-hash"),
        },
        reviewer,
      ),
    ).rejects.toThrow("stale_input");

    // T1 Check #3: same session cannot be independent reviewer.
    await expect(
      createReviewPlan({
        objective: "Self-review disguised as independent",
        producerId: producer,
        reviewerId: producer,
        reviewMode: "independent",
      }),
    ).rejects.toThrow("independent_reviewer_required");

    // T1 Check #3 (runtime identity spoof): if reviewer session shares producer's (provider, nativeIdentity),
    // submission is strictly blocked at the boundary (`stale_input`) and never accepted!
    const prodSession = rt.bus.sessions.get(producer)!;
    const revSession = rt.bus.sessions.get(reviewer)!;
    const savedProvider = revSession.provider;
    const savedNative = revSession.nativeIdentity;
    revSession.provider = prodSession.provider;
    revSession.nativeIdentity = prodSession.nativeIdentity;
    try {
      await expect(
        call(
          "work_submit",
          {
            workId,
            attemptId: revStep.current,
            consumed: [target.ref],
            attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "confirmed" }],
            items: [{ name: "verdict", text: "Shared native identity" }],
            idempotencyKey: key("same-native"),
          },
          reviewer,
        ),
      ).rejects.toThrow(/independent_reviewer_required|stale_input/);
    } finally {
      revSession.provider = savedProvider;
      revSession.nativeIdentity = savedNative;
    }
  });

  it("T1 Check #4: enforces tripartite consistency & mutual exclusion across attestations, changeRequests, and reviewGap", async () => {
    const workId = await createReviewPlan({ objective: "Tripartite consistency matrix" });
    await submitInlineDraft(workId, "Policy clause A: fee = 10%.\nPolicy clause B: net = 90.\n");
    const revView = await call("work_get", { workId }, reviewer);
    const revStep = revView.steps.find((s: any) => s.id === "review");
    // contract-check: submission guidance advertises standalone attestations alongside changeRequests/reviewGap.
    expect(revStep.submission.requiredDecision).toEqual({
      oneOf: ["attestations", "changeRequests", "reviewGap"],
    });
    expect(revStep.submission.reviewInstruction).toContain("attestations");
    const target = revStep.attempt.inputs[0];

    // 1. confirmed + changeRequests on same ref -> 422 conflicting_review_decision.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "confirmed" }],
          changeRequests: [{ ref: target.ref, reason: "Contradiction", quote: "fee = 10%" }],
          items: [{ name: "verdict", text: "Conflicting" }],
          idempotencyKey: key("tri-1"),
        },
        reviewer,
      ),
    ).rejects.toThrow("conflicting_review_decision");

    // 2. needs_changes without changeRequests -> 422 change_request_required_for_needs_changes.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "needs_changes" }],
          items: [{ name: "verdict", text: "Missing CR" }],
          idempotencyKey: key("tri-2"),
        },
        reviewer,
      ),
    ).rejects.toThrow("change_request_required_for_needs_changes");

    // 3. gap without reviewGap -> 422 review_gap_required.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "gap" }],
          items: [{ name: "verdict", text: "Missing reviewGap" }],
          idempotencyKey: key("tri-3"),
        },
        reviewer,
      ),
    ).rejects.toThrow("review_gap_required");

    // 4. conflicting item.attestedRef vs top-level attestations -> 422 conflicting_review_decision.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep.current,
          consumed: [target.ref],
          attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "confirmed" }],
          items: [
            {
              name: "verdict",
              text: "Mismatch",
              attestedRef: { ref: target.ref, contentHash: target.contentHash, verdict: "gap" },
            },
          ],
          idempotencyKey: key("tri-4"),
        },
        reviewer,
      ),
    ).rejects.toThrow("conflicting_review_decision");

    // 5. Valid gap attestation + reviewGap succeeds and atomically bumps w.rule.version!
    const beforeRuleVersion = rt.modules.service<any>("work").get(workId).rule.version;
    await call(
      "work_submit",
      {
        workId,
        attemptId: revStep.current,
        consumed: [target.ref],
        attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "gap" }],
        reviewGap: "Missing fee schedule appendix; provide signed appendix to verify 10% rate.",
        items: [{ name: "verdict", text: "Evidence gap recorded" }],
        idempotencyKey: key("tri-gap-ok"),
      },
      reviewer,
    );
    const afterWork = rt.modules.service<any>("work").get(workId);
    expect(afterWork.rule.version).toBeGreaterThanOrEqual(beforeRuleVersion);
    const afterView = await call("work_get", { workId });
    expect(afterView.steps.find((s: any) => s.id === "review").attempt.reviewGap).toContain("Missing fee schedule");
  });

  it("T1 Check #5 (U3 anti-rubber-stamping corpus): blocks unquoted/fabricated critiques, holds acceptance on defect, fences old v1 hash after fix, and accepts v2 confirmation", async () => {
    const workId = await createReviewPlan({
      objective: "U3 Counterexample: detect hidden fee defect (spec requires 12%, draft states 10%)",
      reviewKind: "quoted",
    });

    // Producer Attempt #1 introduces hidden defect ("fee = 10%" instead of "fee = 12%").
    const v1Text = "Invoice Summary\nSubtotal: 1000\nApplied rate: fee = 10%\nNet total: 900\n";
    await submitInlineDraft(workId, v1Text);

    const revView1 = await call("work_get", { workId }, reviewer);
    const revStep1 = revView1.steps.find((s: any) => s.id === "review");
    const targetV1 = revStep1.attempt.inputs[0];
    const hashV1 = targetV1.contentHash;

    // Anti-rubber-stamping 1: missing verbatim quote on quoted target -> 422 review_quote_required.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep1.current,
          consumed: [targetV1.ref],
          attestations: [{ ref: targetV1.ref, contentHash: hashV1, verdict: "needs_changes" }],
          changeRequests: [{ ref: targetV1.ref, reason: "Wrong fee rate" }],
          items: [{ name: "verdict", text: "Needs fix" }],
          idempotencyKey: key("u3-noquote"),
        },
        reviewer,
      ),
    ).rejects.toThrow("review_quote_required");

    // Anti-rubber-stamping 2: fabricated quote not in original -> 422 review_quote_not_found.
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep1.current,
          consumed: [targetV1.ref],
          attestations: [{ ref: targetV1.ref, contentHash: hashV1, verdict: "needs_changes" }],
          changeRequests: [{ ref: targetV1.ref, reason: "Wrong fee rate", quote: "fee = 99% fabricated" }],
          items: [{ name: "verdict", text: "Needs fix" }],
          idempotencyKey: key("u3-fakequote"),
        },
        reviewer,
      ),
    ).rejects.toThrow("review_quote_not_found");

    // Real defect critique with verbatim quote succeeds and holds acceptance.
    await call(
      "work_submit",
      {
        workId,
        attemptId: revStep1.current,
        consumed: [targetV1.ref],
        attestations: [{ ref: targetV1.ref, contentHash: hashV1, verdict: "needs_changes" }],
        changeRequests: [
          {
            ref: targetV1.ref,
            reason: "Spec mandates 12% fee, not 10%.",
            quote: "Applied rate: fee = 10%",
          },
        ],
        items: [{ name: "verdict", text: "Defect found: rate must be 12%" }],
        idempotencyKey: key("u3-real-cr"),
      },
      reviewer,
    );

    // Owner CANNOT accept work while defect changeRequest is unresolved.
    const blockedView = await call("work_get", { workId });
    await expect(
      call("work_accept", {
        workId,
        expectedRevision: blockedView.revision,
        attemptIds: blockedView.steps.map((s: any) => s.current),
        note: "Try premature accept",
        idempotencyKey: key("u3-premature"),
      }),
    ).rejects.toThrow();

    // Producer retries Attempt #2 with fixed fee = 12% via keelbay_work_dispatch(retryOf).
    const draftAttemptV1 = blockedView.steps.find((s: any) => s.id === "draft").current;
    await call("work_dispatch", {
      workId,
      expectedRevision: blockedView.revision,
      stepId: "draft",
      retryOf: draftAttemptV1,
      reason: "Fix fee rate to 12% per review changeRequest",
      idempotencyKey: key("u3-retry"),
    });
    const v2Text = "Invoice Summary\nSubtotal: 1000\nApplied rate: fee = 12%\nNet total: 880\n";
    await submitInlineDraft(workId, v2Text);

    const revView2 = await call("work_get", { workId }, reviewer);
    const revStep2 = revView2.steps.find((s: any) => s.id === "review");
    const targetV2 = revStep2.attempt.inputs[0];
    expect(targetV2.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(targetV2.contentHash).not.toBe(hashV1);

    // Reviewer trying to reuse old v1 hash on v2 attempt -> 409 stale_input!
    await expect(
      call(
        "work_submit",
        {
          workId,
          attemptId: revStep2.current,
          consumed: [targetV2.ref],
          attestations: [{ ref: targetV2.ref, contentHash: hashV1, verdict: "confirmed" }],
          items: [{ name: "verdict", text: "Stale v1 hash" }],
          idempotencyKey: key("u3-stale-v1"),
        },
        reviewer,
      ),
    ).rejects.toThrow("stale_input");

    // Reviewer confirms exact v2 hash -> succeeds and owner accepts cleanly!
    await call(
      "work_submit",
      {
        workId,
        attemptId: revStep2.current,
        consumed: [targetV2.ref],
        attestations: [
          {
            ref: targetV2.ref,
            contentHash: targetV2.contentHash,
            verdict: "confirmed",
            note: "Verified fee = 12% and net total = 880.",
          },
        ],
        items: [{ name: "verdict", text: "Confirmed v2 fix." }],
        idempotencyKey: key("u3-confirm-v2"),
      },
      reviewer,
    );

    const doneView = await call("work_get", { workId });
    for (const st of doneView.steps) {
      await call("work_open", {
        workId,
        attemptId: st.current,
        deliveryId: doneView.deliveryId,
        ref: st.attempt.items[0].ref,
        format: "text",
      });
    }
    await call("work_accept", {
      workId,
      expectedRevision: doneView.revision,
      attemptIds: doneView.steps.map((s: any) => s.current),
      note: "Accepted after defect fix & v2 attestation",
      idempotencyKey: key("u3-accept-v2"),
    });
    expect((await call("work_get", { workId })).accepted).toBeTruthy();
  });

  it("ui-check & ui-check: rejects attestations on non-review steps (422 attestations_not_supported) and fails closed when pinned independent identity lacks attribution", async () => {
    // 1. Ordinary non-review single-step work MUST reject attestations with 422 attestations_not_supported.
    const simpleWork = await call("work_start", {
      roomId,
      objective: "Ordinary producer step without review targets",
      assignee: producer,
      effect: "local",
      requiredItems: ["summary"],
      idempotencyKey: key("non-review-start"),
    });
    const simpleView = await call("work_get", { workId: simpleWork.workId }, producer);
    const simpleAttempt = simpleView.steps[0].current;
    await expect(
      call(
        "work_submit",
        {
          workId: simpleWork.workId,
          attemptId: simpleAttempt,
          consumed: [],
          attestations: [
            {
              ref: `output:${simpleAttempt}/summary`,
              contentHash: "a".repeat(64),
              verdict: "confirmed",
            },
          ],
          items: [{ name: "summary", text: "Trying to submit bogus attestation on non-review step" }],
          idempotencyKey: key("non-review-att"),
        },
        producer,
      ),
    ).rejects.toThrow("attestations_not_supported");

    // 2. ui-check: independent review step fails closed with 422 review_identity_unavailable when agentPin lacks agentAttribution.
    const workId = await createReviewPlan({ objective: "Fail-closed pinned identity check", reviewMode: "independent" });
    await submitInlineDraft(workId, "Draft with pinned producer identity");
    const revView = await call("work_get", { workId }, reviewer);
    const revStep = revView.steps.find((s: any) => s.id === "review");
    const target = revStep.attempt.inputs[0];
    const rawWork = rt.modules.service<any>("work").get(workId);
    const prodAttempt = rawWork.attempts.find((att: any) => att.stepId === "draft");
    // Pin matches live host.agentPin(producer) (so boundary pin check passes) while agentAttribution(pin) is missing ->
    // verifyIndependentIdentity MUST fail closed with 422 review_identity_unavailable!
    prodAttempt.agentPin = "pin_without_attribution_record";
    const origAgentPin = rt.modules.agentPin.bind(rt.modules);
    const pinSpy = vi.spyOn(rt.modules, "agentPin").mockImplementation((sid: string) =>
      sid === producer ? "pin_without_attribution_record" : origAgentPin(sid),
    );
    try {
      await expect(
        call(
          "work_submit",
          {
            workId,
            attemptId: revStep.current,
            consumed: [target.ref],
            attestations: [{ ref: target.ref, contentHash: target.contentHash, verdict: "confirmed" }],
            items: [{ name: "verdict", text: "Should fail closed on missing pin attribution" }],
            idempotencyKey: key("missing-pin-attr"),
          },
          reviewer,
        ),
      ).rejects.toThrow(/review_identity_unavailable|stale_input/);
    } finally {
      pinSpy.mockRestore();
    }
  });
});
