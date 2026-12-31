import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function seedHome(home: string, id: string, opts?: { title?: string; workdir?: string; nesting?: number }) {
  const logs = join(home, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  writeFileSync(
    transcript,
    `${JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-23T01:00:00Z",
      content: "<USER_REQUEST>\nHello from fixture\n</USER_REQUEST>",
    })}\n${JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-23T01:00:01Z",
      content: "Hi there",
    })}\n`,
  );
  const db = new DatabaseSync(join(home, "conversation_summaries.db"));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    step_count INTEGER NOT NULL DEFAULT 0,
    last_modified_time TEXT NOT NULL,
    workspace_uris TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '',
    nesting_depth INTEGER NOT NULL DEFAULT 0
  )`);
  db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, nesting_depth)
     VALUES (?, ?, ?, 2, ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?)`,
  ).run(
    id,
    opts?.title ?? "Fixture session",
    "Hello from fixture",
    "2026-11-23 01:00:01.000000+00:00",
    JSON.stringify([`file://${opts?.workdir ?? "/tmp/agy-work"}`]),
    opts?.nesting ?? 0,
  );
  db.close();
  return transcript;
}
