import { describe, expect, it } from "vitest";
import {
  groupAsideCitations,
  groupHandoffOriginals,
  humanizeDeliverableName,
  humanizeResourceRef,
  humanizeWorktreeLabel,
} from "./workbench-helpers.js";
import type { AsideCitation, HandoffOriginalIndexEntry } from "./workbench-dto.js";

describe("ux-check & ux-check: workbench original deduplication & human naming", () => {
  it("deduplicates 5 Handoff requiredOriginals into 3 unique originals with combined impl/review roles while keeping different versions & permission boundaries separate", () => {
    const entries: HandoffOriginalIndexEntry[] = [
      {
        ref: "output:att-impl/calc-order.ts",
        name: "calc-order.ts",
        byteSize: 27,
        hash: "hash-calc-v1",
        sourceKind: "work_output",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-impl", ref: "output:att-impl/calc-order.ts", format: "text" },
        workId: "w1",
        attemptId: "att-impl",
        stepId: "impl",
        stepRole: "impl",
      },
      {
        ref: "output:att-impl/evidence-order.md",
        name: "evidence-order.md",
        byteSize: 43,
        hash: "hash-ev-v1",
        sourceKind: "work_output",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-impl", ref: "output:att-impl/evidence-order.md", format: "text" },
        workId: "w1",
        attemptId: "att-impl",
        stepId: "impl",
        stepRole: "impl",
      },
      {
        ref: "output:att-impl/calc-order.ts",
        name: "calc-order.ts",
        byteSize: 27,
        hash: "hash-calc-v1",
        sourceKind: "work_input",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-rev", ref: "output:att-impl/calc-order.ts", format: "text" },
        workId: "w1",
        attemptId: "att-rev",
        stepId: "review",
        stepRole: "review",
      },
      {
        ref: "output:att-impl/evidence-order.md",
        name: "evidence-order.md",
        byteSize: 43,
        hash: "hash-ev-v1",
        sourceKind: "work_input",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-rev", ref: "output:att-impl/evidence-order.md", format: "text" },
        workId: "w1",
        attemptId: "att-rev",
        stepId: "review",
        stepRole: "review",
      },
      {
        ref: "output:att-rev/review_order_md",
        name: "review_order_md",
        byteSize: 128,
        hash: "hash-review-v1",
        sourceKind: "work_output",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-rev", ref: "output:att-rev/review_order_md", format: "text" },
        workId: "w1",
        attemptId: "att-rev",
        stepId: "review",
        stepRole: "review",
      },
    ];

    const grouped = groupHandoffOriginals(entries);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]!.primary.name).toBe("calc-order.ts");
    expect(grouped[0]!.primary.sourceKind).toBe("work_output");
    expect(grouped[0]!.roles).toEqual(["impl", "review"]);
    expect(grouped[1]!.primary.name).toBe("evidence-order.md");
    expect(grouped[1]!.roles).toEqual(["impl", "review"]);
    expect(grouped[2]!.primary.name).toBe("review_order_md");
    expect(grouped[2]!.roles).toEqual(["review"]);

    // Different version (hash differs) or different work/permission boundary MUST NEVER be merged!
    const withNewVersionAndOtherWork: HandoffOriginalIndexEntry[] = [
      ...entries,
      {
        ref: "output:att-impl/calc-order.ts",
        name: "calc-order.ts",
        byteSize: 31,
        hash: "hash-calc-v2",
        sourceKind: "work_output",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "att-impl-2", ref: "output:att-impl/calc-order.ts", format: "text" },
        workId: "w1",
        attemptId: "att-impl-2",
        stepId: "impl",
        stepRole: "impl",
      },
      {
        ref: "output:att-impl/calc-order.ts",
        name: "calc-order.ts",
        byteSize: 27,
        hash: "hash-calc-v1",
        sourceKind: "work_output",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w2", attemptId: "att-impl", ref: "output:att-impl/calc-order.ts", format: "text" },
        workId: "w2",
        attemptId: "att-impl",
        stepId: "impl",
        stepRole: "impl",
      },
      {
        ref: "attachment:att-1",
        name: "spec.md",
        byteSize: 50,
        hash: "hash-spec-v1",
        sourceKind: "pending_attachment",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", stepId: "s1", reviewedInputDigest: "dig-1", ref: "attachment:att-1", format: "text" },
        workId: "w1",
      },
      {
        ref: "attachment:att-1",
        name: "spec.md",
        byteSize: 50,
        hash: "hash-spec-v1",
        sourceKind: "pending_attachment",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", stepId: "s2", reviewedInputDigest: "dig-2", ref: "attachment:att-1", format: "text" },
        workId: "w1",
      },
    ];
    expect(groupHandoffOriginals(withNewVersionAndOtherWork)).toHaveLength(7);
  });

  it("merges duplicate Ask aside citations by (workId, ref, contentHash) into 4 unique sources while preserving distinct versions", () => {
    const raw: AsideCitation[] = [
      {
        kind: "work_output",
        ref: "output:a1/calc.ts",
        workId: "w1",
        stepId: "impl",
        stepRole: "impl",
        attemptId: "a1",
        name: "calc.ts",
        contentHash: "h-calc",
        byteSize: 27,
        excerpt: "export const delta = 0.01;",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "a1", ref: "output:a1/calc.ts", format: "text" },
        matchReason: "identifier",
        relevanceScore: 0.9,
      },
      {
        kind: "work_input",
        ref: "output:a1/calc.ts",
        workId: "w1",
        stepId: "review",
        stepRole: "review",
        attemptId: "a2",
        name: "calc.ts",
        contentHash: "h-calc",
        byteSize: 27,
        excerpt: "export const delta = 0.01;",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "a2", ref: "output:a1/calc.ts", format: "text" },
        matchReason: "identifier",
        relevanceScore: 0.8,
      },
      {
        kind: "work_output",
        ref: "output:a1/evidence.md",
        workId: "w1",
        stepId: "impl",
        stepRole: "impl",
        attemptId: "a1",
        name: "evidence.md",
        contentHash: "h-ev",
        byteSize: 43,
        excerpt: "delta=0.01 verified",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "a1", ref: "output:a1/evidence.md", format: "text" },
        matchReason: "identifier",
        relevanceScore: 0.7,
      },
      {
        kind: "work_input",
        ref: "output:a1/evidence.md",
        workId: "w1",
        stepId: "review",
        stepRole: "review",
        attemptId: "a2",
        name: "evidence.md",
        contentHash: "h-ev",
        byteSize: 43,
        excerpt: "delta=0.01 verified",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "a2", ref: "output:a1/evidence.md", format: "text" },
        matchReason: "identifier",
        relevanceScore: 0.65,
      },
      {
        kind: "work_output",
        ref: "output:a2/review_verdict",
        workId: "w1",
        stepId: "review",
        stepRole: "review",
        attemptId: "a2",
        name: "review_verdict",
        contentHash: "h-rv",
        byteSize: 80,
        excerpt: "Confirmed delta=0.01",
        readWith: "keelbay_work_open",
        openArgs: { workId: "w1", attemptId: "a2", ref: "output:a2/review_verdict", format: "text" },
        matchReason: "ranked",
        relevanceScore: 0.5,
      },
      {
        kind: "message",
        ref: "message:m1@1",
        messageId: "m1",
        revision: 1,
        senderId: "user",
        excerpt: "Verify delta value",
        matchReason: "ranked",
        relevanceScore: 0.4,
      },
    ];

    const grouped = groupAsideCitations(raw);
    expect(grouped).toHaveLength(4);
    const calc = grouped[0]!;
    expect(calc.kind).toBe("work_output");
    if (calc.kind !== "message") {
      expect(calc.mergedRoles.map((r) => r.role)).toEqual(["impl", "review"]);
    }
    const ev = grouped[1]!;
    if (ev.kind !== "message") {
      expect(ev.mergedRoles.map((r) => r.role)).toEqual(["impl", "review"]);
    }
  });

  it("humanizes internal deliverable names while keeping real filenames verbatim", () => {
    expect(humanizeDeliverableName("calc-order.ts", false)).toBe("calc-order.ts");
    expect(humanizeDeliverableName("evidence-order.md", true)).toBe("evidence-order.md");
    expect(humanizeDeliverableName("review_order_md", false)).toBe("review-order.md");
    expect(humanizeDeliverableName("review_order_md", true)).toBe("review-order.md");
    expect(humanizeDeliverableName("review_verdict", true)).toBe("复核结论");
    expect(humanizeDeliverableName("review_verdict", false)).toBe("Review verdict");
    // BT-UX-01: localize bare result / diff / tests & strip storage prefixes
    expect(humanizeDeliverableName("result", true)).toBe("交付结果");
    expect(humanizeDeliverableName("diff", true)).toBe("代码差异");
    expect(humanizeDeliverableName("tests", true)).toBe("测试结果");
    expect(humanizeDeliverableName("diff", false)).toBe("Code diff");
    expect(humanizeDeliverableName("tests", false)).toBe("Test results");
    expect(humanizeResourceRef("output:11111111-2222-3333-4444-555555555555/calc-order.ts", true)).toBe("calc-order.ts");
    expect(humanizeResourceRef("output:11111111-2222-3333-4444-555555555555/tests", true)).toBe("测试结果");
    expect(humanizeResourceRef("msg_abcdef123456", true)).toBe("关联原件");
  });

  it("dag-ui: strips noisy keelbay/wt- branch prefixes and never exposes raw wt_ handles", () => {
    expect(humanizeWorktreeLabel("keelbay/wt-c94a8b12-fee-calc", { zh: true })).toBe("fee-calc");
    expect(humanizeWorktreeLabel("keelbay/wt-fee-calc", { zh: true })).toBe("fee-calc");
    expect(
      humanizeWorktreeLabel("keelbay/wt-c94a8b12-fee-calc", { stepTitle: "实现费率模块", zh: true }),
    ).toBe("实现费率模块");
    expect(humanizeWorktreeLabel("keelbay/wt-c94a8b12", { workTitle: "费用结算", zh: true })).toBe("费用结算");
    expect(humanizeWorktreeLabel("wt_deadbeef1234", { zh: false })).toBe("Isolated branch");
  });
});
