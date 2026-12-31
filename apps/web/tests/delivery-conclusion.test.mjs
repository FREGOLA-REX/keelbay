import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  formatObjectivePreview,
  formatProseConclusion,
  formatReadableExcerpt,
  parseStructuredJsonConclusion,
} from "../src/delivery-conclusion.ts";

describe("Delivery conclusion & objective formatting (v1.1.1 UX polish)", () => {
  it("extracts a clean human-readable summary from blind adjudication JSON instead of dumping raw braces", () => {
    const rawAdjudication = JSON.stringify({
      verdict: {
        winner: "cand_B",
        ranking: [
          {
            entry: "cand_B",
            rank: 1,
            supported: "Verifies exact worktree isolation, zero stale input leaks, and clean rollback.",
            problems: "Requires one follow-up doc sync for mobile breakpoints.",
          },
          {
            entry: "cand_A",
            rank: 2,
            supported: "Covers core path.",
            problems: "Misses dirty-worktree edge case.",
          },
        ],
        reasons: "Candidate B verified every boundary check directly against the original patch.",
      },
    }, null, 2);

    const zhParsed = parseStructuredJsonConclusion(rawAdjudication, true);
    assert(zhParsed, "Expected JSON adjudication payload to parse cleanly");
    const zhJoined = zhParsed.rows.map((r) => `${r.label ?? ""}: ${r.value}`).join("\n");
    assert(zhJoined.includes("评审结论: 候选方案 B"));
    assert(zhJoined.includes("关键依据:"));
    assert(zhJoined.includes("已验证依据:"));
    assert(zhJoined.includes("已知限制:"));
    assert(!zhJoined.includes('{"verdict"'), "Must never dump raw JSON braces into summary preview");
    assert(!zhJoined.includes('"rank": 1'), "Must never dump raw JSON keys into summary preview");
    assert(zhParsed.rawPretty.includes('"winner": "cand_B"'), "Must retain full raw JSON for disclosure");

    const enParsed = parseStructuredJsonConclusion(`\`\`\`json\n${rawAdjudication}\n\`\`\``, false);
    assert(enParsed, "Expected fenced JSON adjudication payload to parse cleanly");
    assert.equal(enParsed.rows[0]?.label, "Winner");
    assert.equal(enParsed.rows[0]?.value, "Candidate B");
  });

  it("summarizes generic structured review JSON objects cleanly", () => {
    const reviewJson = JSON.stringify({
      summary: "All streaming UTF-8 boundaries and revocation checks passed.",
      limitations: "Benchmark ran on Apple Silicon M-series hardware.",
      findings: [],
      clean: true,
    });
    const parsed = parseStructuredJsonConclusion(reviewJson, true);
    assert(parsed);
    assert(parsed.rows.some((r) => r.label === "结论摘要" && r.value.includes("UTF-8")));
    assert(parsed.rows.some((r) => r.label === "限制说明"));
    assert(parsed.rows.some((r) => r.label === "核查结果" && r.value.includes("未发现阻塞性缺陷")));
  });

  it("preserves Markdown paragraph/bullet breaks and clips cleanly at sentence boundaries without breaking versions", () => {
    const md = [
      "### Summary",
      "Verified **Keelbay v1.1.1** streaming at `14.8ms` HTTP P95 and `6.9ms` SSE P95 across 100k messages.",
      "",
      "- Zero regressions in isolated Git worktree creation or dirty-tree guards.",
      "- Revoked context grants immediately clear all search and reader visibility without plaintext residue.",
      "- Additional long trailing rationale sentence explaining secondary diagnostic metadata that should live inside the expand disclosure rather than clipping mid-word or mid-phrase like final...",
    ].join("\n");

    const result = formatProseConclusion(md, 240);
    assert.equal(result.truncated, true);
    assert(result.paragraphs.length >= 2, "Must preserve multiple paragraphs/bullets instead of flattening to 1 wall");
    assert(result.paragraphs.some((p) => p.includes("Keelbay v1.1.1") && p.includes("14.8ms")));
    assert(result.paragraphs.some((p) => p.startsWith("• ")));
    assert(!result.paragraphs.join(" ").includes("**"), "Must strip inline bold markers");
    assert(!result.paragraphs.join(" ").endsWith("final…"), "Must not chop mid-phrase");
  });

  it("clamps overly long objectives cleanly while passing concise objectives through untouched", () => {
    const shortObj = "Add incremental SSE cursor resumption for reconnecting desktop tabs.";
    const shortRes = formatObjectivePreview(shortObj, 136);
    assert.equal(shortRes.truncated, false);
    assert.equal(shortRes.preview, shortObj);

    const longZh =
      "在隔离 Git Worktree 中实现增量流式 Diff 视图与盲审版本签收，补充移动端窄屏交付卡片排版与结构化结论摘要。同时验证 10 万历史消息下的内存占用、撤销授权即时清理以及重启恢复一致性，确保中英文与深浅色主题均无横向溢出。";
    const longRes = formatObjectivePreview(longZh, 120);
    assert.equal(longRes.truncated, true);
    assert(longRes.preview.length <= 121);
    assert(longRes.preview.endsWith("。") || longRes.preview.endsWith("…"));
  });

  it("preserves data-state hooks, clear 3-tier Chinese badges, and single-exit format.ts routing across Delivery and Aside", () => {
    const formatSrc = readFileSync(new URL("../src/format.ts", import.meta.url), "utf8");
    assert(formatSrc.includes("parseStructuredJsonConclusion"));
    assert(formatSrc.includes("formatProseConclusion"));
    assert(formatSrc.includes("formatObjectivePreview"));
    assert(formatSrc.includes("formatReadableExcerpt"));

    const deliverySrc = readFileSync(new URL("../src/workbench-delivery.ts", import.meta.url), "utf8");
    assert(deliverySrc.includes('confirmed: ["Confirmed", "复核通过"]'));
    assert(deliverySrc.includes('<span class="work-tag" data-state="completed">${zh ? "已验收 · 生效中" : "Accepted (active)"}</span>'));
    assert(!deliverySrc.includes("当前有效验收"), "Legacy confusing Chinese acceptance label should be replaced");
    assert(deliverySrc.includes("stripPlainMarkdown(clean)"), "Retains shared stripPlainMarkdown contract");
    assert(!deliverySrc.includes('from "./delivery-conclusion.js"'), "Delivery must route through single-exit format.ts");
    assert(deliverySrc.includes('data-conclusion-format="structured-json"'));
    assert(deliverySrc.includes('class="dlv-objective-more"'));

    const readerSrc = readFileSync(new URL("../src/workbench-reader.ts", import.meta.url), "utf8");
    assert(readerSrc.includes("formatReadableExcerpt"), "Aside citations must route through single-exit format.ts");
    assert(!readerSrc.includes('from "./delivery-conclusion.js"'), "Reader must route through single-exit format.ts");
    assert((readerSrc.match(/formatReadableExcerpt\(/g) ?? []).length >= 3, "All 3 Aside excerpt sites must use formatReadableExcerpt");
    assert(readerSrc.includes("stripPlainMarkdown(c.excerpt)"), "Retains stripPlainMarkdown fallback contract");
  });

  it("formats Aside citation excerpts cleanly for both structured JSON verdicts and Markdown prose", () => {
    const jsonPayload = JSON.stringify({
      verdict: {
        winner: "cand_A",
        reasons: "All 12 streaming UTF-8 and quoted redaction assertions passed with zero leaks.",
      },
    });
    const enAside = formatReadableExcerpt(jsonPayload, false, 220);
    assert(enAside.includes("Winner: Candidate A"));
    assert(enAside.includes("Rationale: All 12 streaming UTF-8"));
    assert(!enAside.includes('{"verdict"'), "Aside excerpt must never dump raw JSON");

    const zhAside = formatReadableExcerpt(jsonPayload, true, 220);
    assert(zhAside.includes("评审结论：候选方案 A"));
    assert(zhAside.includes("关键依据："));

    const mdTable = [
      "# Settlement Fee & Redaction Fix",
      "",
      "Updated `src/settlement.ts` to the statutory **0.05%** sell-only stamp duty.",
      "",
      "| Order | Notional | Stamp Duty |",
      "| --- | ---: | ---: |",
      "| Sell | 100,000.00 | **50.00** |",
    ].join("\n");
    const proseAside = formatReadableExcerpt(mdTable, false, 200);
    assert(proseAside.includes("Settlement Fee & Redaction Fix"));
    assert(proseAside.includes("0.05%"));
    assert(!proseAside.includes("| --- |"), "Aside excerpt must strip Markdown table syntax");
    assert(!proseAside.includes("**"), "Aside excerpt must strip inline Markdown formatting");
  });
});
