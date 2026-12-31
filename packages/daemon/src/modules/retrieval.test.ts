import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isNaturalLanguageQuery, rankVisible, RetrievalIndex } from "./retrieval.js";
import { SemanticUnavailableError } from "./semantic.js";
const doc = (key: string, text: string) => ({ key, text, value: key });
it("preserves complete identifiers, conjunctions, hashes and paths through fusion", () => {
  const rows = [doc("b", "A170 A17-B CA17 A17.2"), doc("c", "A17 but only A190"),
    doc("a", "A17 and A19 in src/lib/a.ts on 2026-10-01")];
  expect(rankVisible(rows, "A17 A19", { revision: "test", vectors: (_, visible) => visible.map(() => 10) }).hits.map(h => h.key)).toEqual(["a"]);
  expect(rankVisible(rows, "A17 src/lib/a.ts 2026-10-02").hits).toEqual([]);
  expect(rankVisible(rows, "lib/a.ts").hits).toEqual([]);
  expect(rankVisible(rows, "A17").hits.map(h => h.key).sort()).toEqual(["a", "c"]);
  const hash = "abcdef".repeat(8);
  expect(rankVisible([doc("a", hash), doc("b", hash + "a")], hash).hits.map(h => h.key)).toEqual(["a"]);
});
it("keeps all pages, UTF-8 byte coordinates and independent ranking channels", () => {
  const prefix = "🚚".repeat(4060);
  const result = rankVisible([doc("a", prefix + "例外 ZX-213 完成"), doc("b", "ZX-2130")], "ZX-213");
  expect(result.hits).toMatchObject([{ key: "a", startByte: Buffer.byteLength(prefix + "例外 ") }]);
  const plugin = vi.fn((_: string, rows: readonly string[]) => rows.map(row => row.includes("freight") ? 0.9 : 0));
  const terms = [doc("a", "freight prerequisites"), doc("b", "货物审批条件")];
  expect(rankVisible(terms, "货物审批条件", { revision: "test", rerank: plugin }).hits.map(h => h.key)).toEqual(["b", "a"]);
  expect(plugin).toHaveBeenCalledOnce();
  expect(rankVisible(terms, "审批 货物").hits[0]?.key).toBe("b");
});
it("pins split identifiers, tracks original positions and prevents reranking incomplete identities", () => {
  for (const size of [480, 8000]) {
    const prefix = "İ".repeat(size - 2) + " ";
    const good = doc("good", prefix + "ZX-213 条件\n委托日期 2026-12-11");
    const poison = doc("poison", prefix + "ZX-213-A 条件 2026-12-11");
    const seen: string[] = [];
    const ranked = rankVisible([poison, good], "ZX-213 2026-12-11", size === 480 ? {
      revision: "one", vectors: (_, body) => { seen.push(...body); return body.map(() => 0.7); },
    } : undefined);
    expect(ranked.hits).toMatchObject([{ key: "good", startByte: Buffer.byteLength(prefix) }]);
    expect(seen.join("")).not.toContain("ZX-213-A");
  }
});

it("keeps consecutive native pages within the escaped payload budget without skipping a single UTF-8 byte", async () => {
  const { originalPage } = await import("./source-text.js");
  for (const text of ['🛶'.repeat(7800), '\n\\\u0001中文'.repeat(5050), 'a'.repeat(5597) + '🧊\r\n下一页']) {
    const chunks = [];
    let next: number | null = 0, byte = 0;
    while (next !== null) {
      const result: ReturnType<typeof originalPage> = originalPage(text, next, 8000, true);
      expect(Buffer.byteLength(JSON.stringify(result.page.text))).toBeLessThanOrEqual(5600);
      expect(result.receipt.start).toBe(byte);
      expect(result.receipt.end).toBeGreaterThan(byte);
      chunks.push(result.page.text);
      byte = result.receipt.end;
      next = result.page.nextOffset;
    }
    expect(chunks.join("")).toBe(text);
    expect(byte).toBe(Buffer.byteLength(text));
  }
});

it("skips rerank on exact identifiers and short exact literals while falling back visibly when unavailable", () => {
  const vectors = vi.fn((_: string, rows: readonly string[]) => rows.map(() => 0.5));
  const rerank = vi.fn((_: string, rows: readonly string[]) => rows.map(() => 0.5));
  const rows = [doc("a", "QC-27 requires a negative lab test before dispatch."), doc("b", "QC-270 releases immediately.")];
  const exactId = rankVisible(rows, "QC-27", { revision: "mlx-test", vectors, rerank });
  expect(exactId.hits.map(h => h.key)).toEqual(["a"]);
  expect(exactId.semantic).toMatchObject({ status: "skipped_exact", vectors: false, rerank: false });
  expect(vectors).not.toHaveBeenCalled();
  expect(rerank).not.toHaveBeenCalled();

  const shortLit = rankVisible([doc("a", "dispatch timeout threshold is 30s")], "timeout", { revision: "mlx-test", vectors, rerank });
  expect(shortLit.hits.map(h => h.key)).toEqual(["a"]);
  expect(shortLit.semantic?.rerank).toBe(false);
  expect(rerank).not.toHaveBeenCalled();

  const unavailChannel = rankVisible(rows, "negative lab test", { revision: "unconfigured", unavailable: "semantic_adapter_not_configured" });
  expect(unavailChannel.hits.map(h => h.key)).toEqual(["a"]);
  expect(unavailChannel.semantic).toEqual({
    status: "unavailable",
    reason: "semantic_adapter_not_configured",
    revision: "unconfigured",
    vectors: false,
    rerank: false,
    rerankStatus: "not_run",
  });

  const runtimeFail = rankVisible(rows, "negative lab test", {
    revision: "mlx-test",
    vectors: () => { throw new SemanticUnavailableError("missing_model_cache:jina"); },
    rerank,
  });
  expect(runtimeFail.hits.map(h => h.key)).toEqual(["a"]);
  expect(runtimeFail.semantic).toEqual({
    status: "unavailable",
    reason: "missing_model_cache:jina",
    revision: "mlx-test",
    vectors: false,
    rerank: false,
    rerankStatus: "error_degraded",
  });
});

it("persistent incremental RetrievalIndex prevents cross-reader IDF leakage, survives restart, and purges on revocation", () => {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-ridx-"));
  const dbPath = join(dir, "retrieval.db");
  try {
    const idx = new RetrievalIndex(dbPath);
    const readerADocs = [
      doc("a1", "settlement currency rounding uses half-even precision"),
      doc("a2", "settlement batch schedule runs nightly"),
    ];
    // Baseline ranking for Reader A alone
    const baseline = rankVisible(readerADocs, "settlement rounding", undefined, { index: idx });
    expect(baseline.hits.map((h) => h.key)).toEqual(["a1", "a2"]);

    // Reader B indexes 100 unauthorized documents saturated with "rounding" and "settlement"
    const readerBDocs = Array.from({ length: 100 }, (_, i) =>
      doc(`b${i}`, `unauthorized secret rounding settlement document ${i}`),
    );
    const bHit = rankVisible(readerBDocs, "secret rounding", undefined, { index: idx });
    expect(bHit.hits.length).toBe(100);

    // Reader A's ranking & exact authorized scores must remain 100% unaffected by Reader B's corpus!
    const afterB = rankVisible(readerADocs, "settlement rounding", undefined, { index: idx });
    expect(afterB.hits).toEqual(baseline.hits);
    expect(afterB.hits.some((h) => h.key.startsWith("b"))).toBe(false);

    // Close and reopen persistent SQLite cache — warm incremental cache works seamlessly
    idx.close();
    const reopened = new RetrievalIndex(dbPath);
    const afterReopen = rankVisible(readerADocs, "settlement rounding", undefined, { index: reopened });
    expect(afterReopen.hits).toEqual(baseline.hits);

    // Epoch bump (revocation) clears stale index entries cleanly
    reopened.syncEpoch(1);
    reopened.syncEpoch(2);
    const afterPurge = rankVisible([readerADocs[1]!], "settlement rounding", undefined, { index: reopened });
    expect(afterPurge.hits.map((h) => h.key)).toEqual(["a2"]);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("isNaturalLanguageQuery defaults natural language to ranked while preserving exact identifiers and numbered literals", () => {
  expect(isNaturalLanguageQuery("")).toBe(false);
  expect(isNaturalLanguageQuery("A17")).toBe(false);
  expect(isNaturalLanguageQuery("ZX-213")).toBe(false);
  expect(isNaturalLanguageQuery("decision 1499")).toBe(false);
  expect(isNaturalLanguageQuery("退款", false)).toBe(false);
  expect(isNaturalLanguageQuery("退款", true)).toBe(true);
  expect(isNaturalLanguageQuery("foreign exchange rounding rule", false)).toBe(true);
  expect(isNaturalLanguageQuery("外币结算汇率与舍入规则", false)).toBe(true);
});

it("keeps un-reranked tail candidates outside the top-36 shortlist while dropping shortlist items scored <= 0", () => {
  // Build 45 ranked (non-literal, priority === 0) candidate documents matching query terms so 9 sit outside top-36 shortlist.
  const docs = Array.from({ length: 45 }, (_, i) =>
    doc(`d${String(i).padStart(2, "0")}`, `ledger note ${i} covers settlement rules for reconciliation and policy review`),
  );
  const rerank = vi.fn((_query: string, texts: readonly string[]) => {
    // Score first 30 positively, last 6 of the shortlist <= 0.
    return texts.map((_, idx) => (idx < 30 ? 0.9 - idx * 0.01 : idx % 2 === 0 ? 0 : -0.25));
  });
  const res = rankVisible(docs, "settlement ledger reconciliation policy", {
    revision: "mlx-test",
    rerank,
  });
  expect(rerank).toHaveBeenCalledTimes(1);
  expect(rerank.mock.calls[0]![1].length).toBe(36);
  // 30 positive shortlist hits + 9 un-reranked tail docs MUST survive = 39 total (6 shortlist <= 0 dropped).
  expect(res.hits.length).toBe(39);
  const tailHits = res.hits.filter((h) => h.rerankScore === undefined);
  expect(tailHits.length).toBe(9);
  for (const h of res.hits) {
    expect(h.priority).toBe(0);
    if (h.rerankScore !== undefined) expect(h.rerankScore).toBeGreaterThan(0);
  }
  expect(res.semantic?.rerankStatus).toBe("applied");

  // Rerank runtime failure MUST emit explicit `rerankStatus: "error_degraded"`.
  const rerankFail = rankVisible(docs.slice(0, 10), "settlement ledger reconciliation policy", {
    revision: "mlx-test",
    rerank: () => { throw new SemanticUnavailableError("rerank_model_oom"); },
  });
  expect(rerankFail.hits.length).toBe(10);
  expect(rerankFail.semantic).toMatchObject({
    status: "unavailable",
    rerank: false,
    rerankStatus: "error_degraded",
  });
});
