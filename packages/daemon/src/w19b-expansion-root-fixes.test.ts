import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  extractExplicitQuestionSentence,
  guardUserTextForBackfill,
} from "./modules/learning/paste-guard.js";

describe("W19b expansion root fixes (paste-guard.ts single-exit linear O(N) hardening)", () => {
  it("W19B-DEFECT-01 [P2]: eliminates quadratic ReDoS on oversized hyphenated/dotted lines and repeated triple backticks", () => {
    const kv40k = "a-".repeat(20_000) + " x=1";
    const t0 = performance.now();
    const resKv = guardUserTextForBackfill(kv40k);
    const kvElapsedMs = performance.now() - t0;

    // Previously 359ms+ (quadratic Θ(L^2)); linear scan must complete in a few milliseconds.
    expect(kvElapsedMs).toBeLessThan(50);
    expect(resKv.omittedChars).toBeLessThanOrEqual(resKv.originalChars);

    // Real 3+ key=value bulk lines must STILL be detected cleanly and collapsed in linear time.
    const bulkKv = Array.from({ length: 24 }, (_, i) => `svc.host-${i}=node-${i} req-id=${i} status_code=200`).join("\n") +
      "\n".repeat(2) +
      "Keep all timestamps strictly in UTC.\n" +
      "x=".repeat(0) +
      "a".repeat(3_500);
    const resRealKv = guardUserTextForBackfill(bulkKv);
    expect(resRealKv.promptText).toContain("Keep all timestamps strictly in UTC.");
    expect(resRealKv.promptText).toContain("pasted bulk log/table data");

    // Repeated inline backticks without newlines: previously 200ms+ at 8k ticks (3.96x quadratic).
    const ticks8k = "```".repeat(8_000);
    const t1 = performance.now();
    const resTicks = guardUserTextForBackfill(ticks8k);
    const ticksElapsedMs = performance.now() - t1;
    expect(ticksElapsedMs).toBeLessThan(50);
    expect(resTicks.omittedChars).toBeLessThanOrEqual(resTicks.originalChars);

    // extractExplicitQuestionSentence also stays linear on repeated inline backtick runs and preserves trailing question.
    const inlineTicks = "```cmd``` ".repeat(3_000);
    const t2 = performance.now();
    const qTicks = extractExplicitQuestionSentence(`${inlineTicks}\n\nShould we proceed?`);
    const qElapsedMs = performance.now() - t2;
    expect(qElapsedMs).toBeLessThan(50);
    expect(qTicks).toBe("Should we proceed?");
  });

  it("W19B-DEFECT-02 [P2]: CommonMark line-anchored fences never swallow inline triple backticks or invert real code fences", () => {
    // 1) Original W19b repro input: previously swallowed ALL prose and returned `skipped_bulk_paste` (keptChars=0).
    // Now Pass 1 preserves the inline-backtick instruction (Pass 2 only collapses the 100 identical lines).
    const repeatedProse = "Run ```npm test``` first.\n" + "Always write strict TypeScript without any.\n".repeat(100);
    const resRepeated = guardUserTextForBackfill(repeatedProse);
    expect(resRepeated.mode).toBe("guarded_prose");
    expect(resRepeated.promptText).toContain("Run ```npm test``` first.");

    // 2) Distinct non-repetitive oversized prose (> 4,000 chars) with inline triple backticks stays intact.
    const topics = [
      "Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel",
      "India", "Juliet", "Kilo", "Lima", "Mike", "November", "Oscar", "Papa",
    ];
    const distinctProse =
      "Run ```npm test``` first.\n" +
      Array.from(
        { length: 80 },
        (_, i) => `${topics[i % topics.length]}-${topics[(i * 3) % topics.length]} requirement: keep strict schema validation without coercion.`,
      ).join("\n");
    const res = guardUserTextForBackfill(distinctProse);
    expect(res.mode).not.toBe("skipped_bulk_paste");
    expect(res.keptChars).toBeGreaterThan(3_000);
    expect(res.promptText).toContain("Run ```npm test``` first.");
    expect(res.promptText).toContain("Alpha-Alpha requirement: keep strict schema validation without coercion.");

    // Inline triple backticks followed by human prose AND a real fenced log block:
    // human prose must stay preserved while the real fenced log block is collapsed.
    const mixed = [
      "Check ```npm test``` before pushing.",
      "Critical user instruction line that must be preserved verbatim.",
      "Always enforce immutable evidence manifests.",
      "```log",
      ..."INFO noisy log line 1234567890".repeat(1).split("\n"),
      ...Array.from({ length: 160 }, (_, i) => `2026-12-30 10:00:00.${String(i).padStart(3, "0")} INFO worker=${i}`),
      "```",
    ].join("\n");
    const resMixed = guardUserTextForBackfill(mixed);
    expect(resMixed.mode).toBe("guarded_prose");
    expect(resMixed.promptText).toContain("Critical user instruction line that must be preserved verbatim.");
    expect(resMixed.promptText).toContain("Always enforce immutable evidence manifests.");
    expect(resMixed.promptText).toContain("omitted");
    expect(resMixed.promptText).not.toContain("INFO worker=120");

    // Tilde fences and unclosed trailing fences still collapse cleanly.
    const tildeFence = "Keep strict schemas.\n~~~\n" + "payload_line\n".repeat(400) + "~~~\n";
    const resTilde = guardUserTextForBackfill(tildeFence);
    expect(resTilde.mode).toBe("guarded_prose");
    expect(resTilde.promptText).toContain("Keep strict schemas.");
    expect(resTilde.promptText).not.toContain("payload_line");
  });

  it("W19B-DEFECT-03 [P3]: extractExplicitQuestionSentence splits on ?/？ so EN/ZH questions followed by closing remarks are extracted cleanly", () => {
    expect(
      extractExplicitQuestionSentence("Which format do you prefer? Let me know and I will proceed."),
    ).toBe("Which format do you prefer?");

    expect(
      extractExplicitQuestionSentence("你更倾向哪种方案？请告诉我，我马上继续。"),
    ).toBe("你更倾向哪种方案？");

    expect(
      extractExplicitQuestionSentence("Earlier question?\n\nWhich format do you prefer? Let me know."),
    ).toBe("Which format do you prefer?");

    // Multiple questions in the same paragraph return ONLY the final explicit question.
    expect(
      extractExplicitQuestionSentence("First question? Second question?"),
    ).toBe("Second question?");

    // Preserves closing quotation marks / brackets attached to the question.
    expect(
      extractExplicitQuestionSentence('Confirm "Use Plan A?" Let me know when ready.'),
    ).toBe('Confirm "Use Plan A?"');

    // Inline backticks do not swallow a trailing question, while real fenced blocks are still stripped.
    expect(
      extractExplicitQuestionSentence("Run ```npm test``` first.\n```ts\nconst x = a ? 1 : 2;\n```\nShould we keep the strict threshold? Thanks."),
    ).toBe("Should we keep the strict threshold?");
  });

  it("W19B-DEFECT-04 [P3]: Pass 2 never classifies Pass 1 placeholders as bulk lines and preserves omittedChars <= originalChars", () => {
    const blocks16 =
      "Please analyze all of these blocks carefully.\n" +
      ("```\n" + "x".repeat(800) + "\n```\n").repeat(16);
    const res = guardUserTextForBackfill(blocks16);

    expect(res.mode).toBe("guarded_prose");
    expect(res.promptText).toContain("Please analyze all of these blocks carefully.");
    expect(res.promptText).toContain("chars of fenced code/log block");
    expect(res.promptText).not.toContain("pasted bulk log/table data");
    expect(res.omittedChars).toBeLessThanOrEqual(res.originalChars);
    expect(res.omittedChars).toBeGreaterThan(12_000);
  });
});
