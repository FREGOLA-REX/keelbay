import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "../packages/daemon/src/server.ts";
import { NativeTurnAdapter, codexCli, codexDialect } from "../packages/adapters/src/index.ts";

export function refundFixture() {
  const dir = mkdtempSync(join(tmpdir(), "keelbay-refund-"));
  const home = (process.env.KEELBAY_HOME = join(dir, "daemon"));
  const day = join(dir, "sessions", "2026", "12", "13");
  mkdirSync(day, { recursive: true });
  const roomId = "room_dev",
    B = "s_builder",
    C = "s_reviewer",
    D = "s_lead";
  const scope = { kind: "room", id: roomId };
  const original = "退款兼容性 · v1 客户端使用整数分，旧评审只验证过 v1。编号 R-219。";
  const revised = "退款决定 · v2 改为以元传递，固定两位，舍入规则待确认。编号 R-220。";
  const final = "refund · v1 整数分保留，v2 元固定两位，非负金额四舍五入。";
  const fixture = (id, i) =>
    i === 2
      ? id === "payments"
        ? original
        : "退款私人对照 · PRIVATE-DO-NOT-RETURN"
      : i === 15 && id === "payments"
        ? revised
        : "unrelated " + i;
  for (const id of ["payments", "private"]) {
    const events = Array.from({ length: 73 }, (_, i) => ({
      type: "response_item",
      timestamp: new Date(1780000000000 + i * 1000).toISOString(),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: fixture(id, i) }] },
    }));
    writeFileSync(
      join(day, "rollout-2026-12-13-" + id + ".jsonl"),
      [{ type: "session_meta", payload: { id, cwd: dir } }, ...events].map((t) => JSON.stringify(t)).join("\n") + "\n",
    );
  }
  const launch = () =>
    startServer(0, {
      seedDemo: true,
      native: (onTurnEnd) => [
        new NativeTurnAdapter({
          id: "codex-native",
          dialect: codexDialect(join(dir, "sessions")),
          cli: codexCli,
          mcp: { command: "", args: [] },
          onTurnEnd,
        }),
      ],
    });
  return { dir, home, roomId, B, C, D, scope, original, revised, final, launch };
}

// Non-negative amounts in thousandths of a yuan. Integer arithmetic avoids float rounding.
export const check = (spec) => {
  const exercise = (api, mills) => {
    const cents = Math.floor((mills + (spec.round === "half-up" ? 5 : 0)) / 10);
    return spec[api] === "minor" ? cents : spec[api] === "fixed2" ? (cents / 100).toFixed(2) : null;
  };
  return [
    ["v1", 10025, 1003],
    ["v2", 10025, "10.03"],
    ["v2", 10024, "10.02"],
    ["v2", 9995, "10.00"],
    ["v1", 0, 0],
    ["v2", 0, "0.00"],
  ].map(([api, mills, expected]) => {
    const actual = exercise(api, mills);
    return { api, mills, expected, actual, ok: actual === expected };
  });
};
