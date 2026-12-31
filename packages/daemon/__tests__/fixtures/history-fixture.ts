import { afterEach, beforeEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeTurnAdapter, codexCli, codexDialect } from "@keelbay/adapters";
import { createRuntime, type DaemonRuntime } from "../../src/runtime.js";

export let rt: DaemonRuntime, home: string, path: string;
export const source = "source",
  recipient = "reader";
export const line = (text: string, i: number) =>
  JSON.stringify({
    type: "response_item",
    timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
    payload: {
      type: "message",
      role: i % 2 ? "user" : "assistant",
      content: [{ type: i % 2 ? "input_text" : "output_text", text }],
    },
  }) + "\n";
export function seed(count = 60) {
  const meta = JSON.stringify({ type: "session_meta", payload: { id: "history", cwd: home } }) + "\n";
  writeFileSync(
    path,
    meta +
      Array.from({ length: count }, (_, n) =>
        line(
          n === 2 ? "采用退款契约 · 金额按分 /v1/refund.ts ERR_X-18" : n === 3 ? "PRIVATE CONTROL" : "decision " + n,
          n,
        ),
      ).join(""),
  );
}
export function open(observeNative = false, dialect = codexDialect(join(home, "sessions"))) {
  rt = createRuntime({
    observeNative,
    hydrate: true,
    native: (onTurnEnd) => [
      new NativeTurnAdapter({
        id: "codex-native",
        dialect,
        cli: codexCli,
        mcp: { command: "none", args: [] },
        onTurnEnd,
      }),
    ],
  });
}
export function close() {
  rt.modules.close();
  rt.store.close();
}
export function reopenAfter(change: (db: DatabaseSync) => void) {
  const dbFile = rt.paths.db;
  rt.persist();
  close();
  const db = new DatabaseSync(dbFile);
  try {
    change(db);
  } finally {
    db.close();
    open();
  }
}
export const tool = async (name: string, input: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + name, input);
export const search = (query: string, options: object = {}, actor = recipient) => tool("search", { query, ...options }, actor);
export const index = (action = "start") => tool("history_index", { source, action });
export const publish = async (selection: object, k = "publish") => {
  const body = { source, recipient, objective: "Compatibility", ...selection };
  const { preview } = await tool("context_preview", body);
  return tool("context_grant", { selection: body, preview, idempotencyKey: k });
};

// Each test file installs this once. The live bindings follow close/open cycles.
export function useHistoryFixture() {
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-hist-"));
    vi.stubEnv("KEELBAY_HOME", join(home, "bus"));
    const folder = join(home, "sessions", "2026", "12", "13");
    mkdirSync(folder, { recursive: true });
    path = join(folder, "rollout-now-history.jsonl");
    seed();
    open();
    for (const id of [source, recipient, "other"])
      rt.bus.registerSession({
        session: {
          id,
          provider: id === source ? "codex" : "claude",
          harness: "cli",
          host: "terminal",
          alias: id,
          displayName: "Identical",
          nativeIdentity: id === source ? "history" : id,
          workdir: home,
          communicationEnabled: true,
          adapterId: id === source ? "codex-native" : undefined,
        },
        participantId: "p_" + id,
      });
    await rt.syncNative(source);
    rt.persist();
  });
  afterEach(() => {
    close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });
}
