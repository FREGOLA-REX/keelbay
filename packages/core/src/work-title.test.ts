import { describe, expect, it } from "vitest";
import { workDisplayTitle } from "./work-title.js";

describe("workDisplayTitle (ux-check single source of truth)", () => {
  it("uses explicit non-empty title over objective", () => {
    expect(
      workDisplayTitle({
        title: "R2 快递计费",
        objective: "开发无依赖 ESM 计费模块，按首重 1kg 12 元续重 5 元计算。",
      }),
    ).toBe("R2 快递计费");
  });

  it("extracts clean Chinese first sentence at natural CJK stop instead of mid-sentence chop", () => {
    const title = workDisplayTitle({
      objective:
        "R2 快递计费。开发无依赖 ESM 计费模块，按首重 1kg 12 元续重 5 元计算，件重为 1.5kg 时向上取整并输出完整单测。",
    });
    expect(title).toBe("R2 快递计费");
    expect(title).not.toContain("件重为 1");
  });

  it("extracts clean English first sentence while preserving version and decimal dots", () => {
    expect(
      workDisplayTitle({
        objective: "Ship Keelbay v1.1.0 release with 1.5x margin. Update CLI version flag and audit tests.",
      }),
    ).toBe("Ship Keelbay v1.1.0 release with 1.5x margin");
  });

  it("strips leading Markdown heading/bullet prefixes and picks first non-empty line", () => {
    expect(
      workDisplayTitle({
        objective: "\n## Settlement rounding audit\n\nVerify integer cents across all endpoints.",
      }),
    ).toBe("Settlement rounding audit");
    expect(workDisplayTitle({ objective: "- Verify legacy refund contract\n- Keep integer cents" })).toBe(
      "Verify legacy refund contract",
    );
  });

  it("truncates overlong single English and Chinese sentences on clean boundaries with ellipsis", () => {
    const en = workDisplayTitle({
      objective:
        "Investigate multi-worktree concurrent synchronization race condition during high-frequency reconnect storms",
    });
    expect(en.endsWith("…")).toBe(true);
    expect(en.length).toBeLessThanOrEqual(65);
    // Must not chop a word in half (every word before ellipsis appears verbatim in source)
    const beforeEllipsis = en.slice(0, -1);
    expect(
      "Investigate multi-worktree concurrent synchronization race condition during high-frequency reconnect storms".startsWith(
        beforeEllipsis,
      ),
    ).toBe(true);
    const nextChar =
      "Investigate multi-worktree concurrent synchronization race condition during high-frequency reconnect storms"[
        beforeEllipsis.length
      ];
    expect(nextChar).toBe(" ");

    const zh = workDisplayTitle({
      objective: "全面梳理跨宿主多智能体工作空间在断网重连与多标签并发撤权场景下的状态收敛一致性保障与恢复方案验证",
    });
    expect(zh.endsWith("…")).toBe(true);
    expect(Array.from(zh).length).toBeLessThanOrEqual(33);

    // BT-UX-02: Never end on a dangling conjunction such as `"and…"` / `"with…"`.
    const noDangling = workDisplayTitle(
      { objective: "Parallel billing engine verification and cross-host settlement audit for high-volume ledgers" },
      42,
    );
    expect(noDangling.endsWith("…")).toBe(true);
    expect(noDangling).not.toMatch(/\b(?:and|or|for|with|to|of)…$/i);
  });

  it("remains backwards-compatible with legacy works lacking title", () => {
    expect(workDisplayTitle({ objective: "Check the refund contract for legacy clients" })).toBe(
      "Check the refund contract for legacy clients",
    );
    expect(workDisplayTitle({ title: "   ", objective: "Audit settlement APIs." })).toBe("Audit settlement APIs");
    expect(workDisplayTitle({})).toBe("");
  });
});
