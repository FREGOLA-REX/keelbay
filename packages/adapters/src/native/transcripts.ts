import {readPage} from "./history-reader.js";
import { readHead, scanTail, type TranscriptFile } from "./transcript-file.js";
import { readdir, readFile, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { NativeObservation } from "@keelbay/core";

/** What a native transcript says about its session. */
export type NativeSessionInfo = {
  nativeSessionId: string;
  path: string;
  workdir: string;
  host: "terminal" | "vscode_cli" | "app" | "headless";
  title: string;
  updatedAt: string;
  /** Only a positive idle observation permits a managed ACP resume. */
  idle?: boolean;
};

/**
 * How the session itself last ran its turns. A headless resume does not inherit it (Codex falls back
 * to a read-only sandbox, Claude to default permissions), so a Keelbay turn passes it on explicitly.
 */
export type NativeTurnPolicy = {
  /** Codex `sandbox_mode`: read-only | workspace-write | danger-full-access. */
  sandbox?: string;
  networkAccess?: boolean;
  /** Claude `--permission-mode`. */
  permissionMode?: string;
};

/**
 * One CLI's on-disk transcript format. Both CLIs append one JSON record per line; the byte offset
 * of a line is a stable cursor and a stable native event id.
 */
export type TranscriptDialect = {
  provider: "codex" | "claude" | "antigravity";
  /** Newest transcripts first, at most `limit`. */
  recent(limit: number): Promise<string[]>;
  locate(nativeSessionId: string): Promise<string | undefined>;
  describe(path: string, file?: TranscriptFile): Promise<NativeSessionInfo | undefined>;
  parse(record: Record<string, any>, offset: number): NativeObservation[];
  /** The policy a record states, if it states one; the newest such record wins. */
  policyOf(record: Record<string, any>): NativeTurnPolicy | undefined;
  /** Whether a record opens or closes a turn; the newest such record says whether one is running. */
  turnOf(record: Record<string, any>): "open" | "closed" | undefined;
  /** The title the session's own app or CLI shows (renamed or generated), if it has one. */
  title(path: string, nativeSessionId: string, file?: TranscriptFile): Promise<string | undefined>;
  /** The file whose change can change `title`, so callers re-read it only then. */
  titleSource(path: string): string;
};

const TITLE_CHARS = 60;

// A user record can establish a boundary without containing searchable
// text. Only the first readable input can supply a fallback title.
function firstTextInput(dialect: TranscriptDialect, records: readonly Record<string, unknown>[]) {
  for (const [i, record] of records.entries()) {
    const input = dialect.parse(record, i).find(o => o.kind === "input" && o.text);
    if (input) return input;
  }
}

// ── Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl ─────────────────────────────

/** Context Codex itself injects as a "user" message; not something anyone typed. */
const CODEX_INJECTED = /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<user_shell_command>|<turn_aborted>)/;

export function codexDialect(root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions")): TranscriptDialect {
  // Codex names threads (renamed, or titled by the app) in an append-only index beside `sessions/`.
  const index = join(dirname(root), "session_index.jsonl");
  let names: { mtime: number; byId: Map<string, string> } | undefined;
  const threadNames = async () => {
    const info = await stat(index).catch(() => undefined);
    if (!info) return new Map<string, string>();
    if (names?.mtime !== info.mtimeMs) {
      const byId = new Map<string, string>();
      for (const line of (await readFile(index, "utf8").catch(() => "")).split("\n")) {
        try {
          const entry = JSON.parse(line);
          if (entry.id && typeof entry.thread_name === "string" && entry.thread_name.trim()) byId.set(String(entry.id), entry.thread_name.trim());
        } catch {
          // a torn last line while Codex appends
        }
      }
      names = { mtime: info.mtimeMs, byId };
    }
    return names.byId;
  };
  const days = async () => {
    const out: string[] = [];
    for (const year of await listDesc(root))
      for (const month of await listDesc(join(root, year)))
        for (const day of await listDesc(join(root, year, month))) out.push(join(root, year, month, day));
    return out;
  };
  return {
    provider: "codex",
    async recent(limit) {
      const files: Array<{ path: string; mtime: number }> = [];
      for (const day of await days()) {
        for (const name of await listDesc(day)) {
          if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
          const path = join(day, name);
          files.push({ path, mtime: (await stat(path)).mtimeMs });
        }
        if (files.length >= limit * 3) break;
      }
      return files.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((f) => f.path);
    },
    async locate(id) {
      // Codex may keep writing a forked rollout (`…-<threadId>_<forkId>.jsonl`) while the
      // original `…-<threadId>.jsonl` stays frozen — always follow the newest file for this id.
      const matches: Array<{ path: string; mtime: number }> = [];
      for (const day of await days()) {
        for (const name of await listDesc(day)) {
          if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
          if (!(name.endsWith(`-${id}.jsonl`) || name.includes(`-${id}_`))) continue;
          const path = join(day, name);
          matches.push({ path, mtime: (await stat(path)).mtimeMs });
        }
      }
      if (matches.length>1) {
        // A single thread may advance from a frozen original to one fork.
        // Duplicate originals, unrelated accounts and competing forks cannot
        // be disambiguated by title, directory or most recent modification.
        const originals=matches.filter(m=>m.path.endsWith(`-${id}.jsonl`));
        if(originals.length!==1 || matches.length!==2)throw Error("ambiguous_native_identity");
        const contexts=await Promise.all(matches.map(async ({path})=>{
          const first=(await readHead(path)).records[0];
          const meta=first?.type==="session_meta" ? first.payload:undefined;
          if(meta?.id!==id || meta.thread_source==="subagent")throw Error("native_identity_changed");
          return JSON.stringify([meta.cwd,meta.account_id,meta.user_id,meta.git?.branch,meta.git?.repository_url]);
        }));
        if(contexts[0]!==contexts[1])throw Error("ambiguous_native_identity");
      }
      return matches.sort((a, b) => b.mtime - a.mtime)[0]?.path;
    },
    async describe(path, file) {
      const { records, mtime } = await readHead(file ?? path);
      const meta = records[0]?.type === "session_meta" ? records[0].payload : undefined;
      if (!meta?.id || meta.thread_source === "subagent") return undefined;
      const firstInput = firstTextInput(this, records);
      const originator = String(meta.originator ?? "");
      return {
        nativeSessionId: String(meta.id),
        path,
        workdir: String(meta.cwd ?? ""),
        // A CLI launched from the editor inherits its originator. An explicit
        // exec source identifies the headless thread, not the parent editor.
        host: meta.source === "exec" || originator.includes("exec") ? "headless" : originator.includes("vscode") ? "vscode_cli" : "terminal",
        title: (await this.title(path, String(meta.id), file)) ?? titleOf(firstInput?.text),
        updatedAt: new Date(mtime).toISOString(),
      };
    },
    async title(_path, id) {
      return (await threadNames()).get(id);
    },
    titleSource: () => index,
    turnOf(record) {
      if (record.type !== "event_msg") return undefined;
      const type = record.payload?.type;
      if (type === "task_started") return "open";
      if (type === "task_complete" || type === "turn_aborted") return "closed";
      return undefined;
    },
    policyOf(record) {
      if (record.type !== "turn_context") return undefined;
      const sandbox = record.payload?.sandbox_policy;
      if (!sandbox?.type) return undefined;
      return {
        sandbox: String(sandbox.type),
        networkAccess: sandbox.network_access === true,
      };
    },
    parse(record, offset) {
      const payload = record.payload ?? {};
      const at = String(record.timestamp ?? "");
      const id = `L${offset}`;
      if (record.type === "response_item" && payload.type === "message") {
        const text = (payload.content ?? [])
          .filter((c: any) => c.type === "input_text" || c.type === "output_text")
          .map((c: any) => c.text)
          .join("\n")
          .trim();
        if (payload.role === "user") return CODEX_INJECTED.test(text) ? [] : [{ nativeEventId: id, nativeTime: at, kind: "input", text }];
        if (payload.role === "assistant") {
          const cleaned = cleanHostMarkup(text) || text;
          const phase = payload.phase === "commentary" || payload.phase === "final_answer" ? payload.phase : undefined;
          return cleaned ? [{ nativeEventId: id, nativeTime: at, kind: "output", text: cleaned, phase }] : [];
        }
        return [];
      }
      if (record.type === "event_msg") {
        if (payload.type === "task_started") return [{ nativeEventId: id, nativeTime: at, kind: "turn_started", text: "" }];
        if (payload.type === "task_complete") return [{ nativeEventId: id, nativeTime: at, kind: "turn_completed", text: "" }];
        if (payload.type === "turn_aborted" || payload.type === "error")
          return [{ nativeEventId: id, nativeTime: at, kind: "turn_failed", text: String(payload.message ?? payload.reason ?? payload.type) }];
      }
      return [];
    },
  };
}

// ── Claude Code: ~/.claude/projects/<encoded cwd>/<id>.jsonl ──────────────────────────────────

const CLAUDE_TURN_ENDS = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

export function claudeDialect(root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")): TranscriptDialect {
  return {
    provider: "claude",
    async recent(limit) {
      const projects: Array<{ dir: string; mtime: number }> = [];
      for (const name of await listDesc(root)) {
        const dir = join(root, name);
        const info = await stat(dir).catch(() => undefined);
        if (info?.isDirectory()) projects.push({ dir, mtime: info.mtimeMs });
      }
      projects.sort((a, b) => b.mtime - a.mtime);
      const files: Array<{ path: string; mtime: number }> = [];
      for (const { dir } of projects.slice(0, limit)) {
        for (const name of await listDesc(dir)) {
          if (!name.endsWith(".jsonl")) continue;
          const path = join(dir, name);
          files.push({ path, mtime: (await stat(path)).mtimeMs });
        }
      }
      return files.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((f) => f.path);
    },
    async locate(id) {
      if(!id || /[\\/]/.test(id))throw Error("invalid_native_identity");
      const matches:string[]=[];
      for (const name of await listDesc(root)) {
        const path = join(root, name, `${id}.jsonl`);
        if (await stat(path).catch(() => undefined)) matches.push(path);
      }
      if (matches.length>1) throw new Error("ambiguous_native_identity");
      return matches[0];
    },
    async describe(path, file) {
      const { records, mtime } = await readHead(file ?? path);
      const first = records.find((r) => r.type === "user" && r.sessionId && r.cwd);
      if (!first) return undefined;
      const firstInput = firstTextInput(this, records);
      const entry = String(first.entrypoint ?? "");
      return {
        nativeSessionId: String(first.sessionId),
        path,
        workdir: String(first.cwd),
        host: entry.includes("sdk") ? "headless" : entry.includes("vscode") ? "vscode_cli" : "terminal",
        title: (await this.title(path, String(first.sessionId), file)) ?? titleOf(firstInput?.text),
        updatedAt: new Date(mtime).toISOString(),
      };
    },
    // Claude re-appends the session's title every few records; a `/rename` title outranks its generated one.
    async title(path, _id, file) {
      let generated: string | undefined;
      let renamed: string | undefined;
      await scanTail(file ?? path, (record) => {
        if (record.type === "custom-title" && typeof record.customTitle === "string" && record.customTitle.trim()) renamed = record.customTitle.trim();
        else if (!generated && record.type === "ai-title" && typeof record.aiTitle === "string" && record.aiTitle.trim()) generated = record.aiTitle.trim();
        return Boolean(renamed);
      });
      return renamed ?? generated;
    },
    titleSource: (path) => path,
    turnOf(record) {
      if (record.isSidechain || record.isMeta) return undefined;
      if (record.type === "assistant") {
        if (record.isApiErrorMessage) return "closed";
        return CLAUDE_TURN_ENDS.has(record.message?.stop_reason) ? "closed" : "open";
      }
      if (record.type !== "user") return undefined;
      const content = record.message?.content;
      const text = typeof content === "string" ? content : Array.isArray(content) ? String(content.find((c: any) => c.type === "text")?.text ?? "") : "";
      if (text.startsWith("[Request interrupted")) return "closed";
      // local slash commands (/rename, /clear …) never reach the model
      if (text.startsWith("<command-") || text.startsWith("<local-command")) return undefined;
      return "open";
    },
    policyOf(record) {
      return record.type === "user" && typeof record.permissionMode === "string" ? { permissionMode: record.permissionMode } : undefined;
    },
    parse(record, offset) {
      if (record.isSidechain || record.isMeta) return [];
      const at = String(record.timestamp ?? "");
      const id = String(record.uuid ?? `L${offset}`);
      const content = record.message?.content;
      const text = (typeof content === "string" ? content : Array.isArray(content) ? content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n") : "").trim();
      if (record.type === "user" && !text.startsWith("<command-") && !text.startsWith("<local-command")) {
        // Claude encodes tool returns as user messages within the same turn.
        if (Array.isArray(content) && content.length && content.every(c => c.type === "tool_result")) return [];
        return [{ nativeEventId: id, nativeTime: at, kind: "input", text }];
      }
      if (record.type === "assistant") {
        if (record.isApiErrorMessage) return [{ nativeEventId: id, nativeTime: at, kind: "turn_failed", text: text || String(record.error ?? "api error") }];
        if (text) {
          const cleaned = cleanHostMarkup(text) || text;
          return cleaned ? [{ nativeEventId: id, nativeTime: at, kind: "output", text: cleaned }] : [];
        }
      }
      return [];
    },
  };
}

// ── Antigravity: ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript*.jsonl ─────

const USER_REQUEST = /^<USER_REQUEST>\n?([\s\S]*?)(?:\n?<\/USER_REQUEST>|$)/;

/** Strip Antigravity's USER_REQUEST envelope so native-record bodies stay human-readable. */
export function unwrapAntigravityUserText(text: string) {
  const match = USER_REQUEST.exec(text);
  if (match) return match[1]!.trim();
  return text.replace(/<\/?USER_REQUEST>/g, "").trim();
}

function antigravityTranscriptPath(brainRoot: string, id: string) {
  const logs = join(brainRoot, id, ".system_generated", "logs");
  return { full: join(logs, "transcript_full.jsonl"), clipped: join(logs, "transcript.jsonl") };
}

async function antigravityExistingTranscript(brainRoot: string, id: string) {
  const { full, clipped } = antigravityTranscriptPath(brainRoot, id);
  if (await stat(full).then(() => true, () => false)) return full;
  if (await stat(clipped).then(() => true, () => false)) return clipped;
  return undefined;
}

function fileUriToPath(uri: string) {
  try {
    const url = new URL(uri);
    if (url.protocol === "file:") return decodeURIComponent(url.pathname);
  } catch {
    // not a URL
  }
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice("file://".length)) : uri;
}

type AntigravitySummary = {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  nesting_depth: number;
  status: string;
};

/**
 * Antigravity conversations live under `~/.gemini/antigravity` (IDE) and
 * `~/.gemini/antigravity-cli` (CLI). Titles and workspaces come from each root's
 * `conversation_summaries.db`; the step log Keelbay reads back is `transcript_full.jsonl`
 * (falling back to the clipped `transcript.jsonl`). Nested research subagents
 * (`nesting_depth > 0`) are skipped.
 */
export function antigravityDialect(
  roots: string | string[] = [
    join(homedir(), ".gemini", "antigravity"),
    join(homedir(), ".gemini", "antigravity-cli"),
  ],
): TranscriptDialect {
  const rootList = (Array.isArray(roots) ? roots : [roots]).map((root) => ({
    root,
    brain: join(root, "brain"),
    summaries: join(root, "conversation_summaries.db"),
  }));
  const openSummaries = (summaries: string) => {
    try {
      return new DatabaseSync(summaries, { readOnly: true });
    } catch {
      return undefined;
    }
  };
  const rootForPath = (path: string) =>
    rootList.find(({ brain }) => path.startsWith(brain + "/") || path.startsWith(brain + "\\")) ?? rootList[0]!;
  // Resolve identity and metadata in the same host root. A duplicate
  // IDE summary can never authorize a terminal conversation.
  const summaryRow = (id: string, path: string): AntigravitySummary | undefined => {
    const db = openSummaries(rootForPath(path).summaries);
    if (!db) return;
    try {
      return db.prepare(
        `SELECT conversation_id, title, preview, last_modified_time, workspace_uris, nesting_depth, status
         FROM conversation_summaries WHERE conversation_id = ?`,
      ).get(id) as AntigravitySummary | undefined;
    } finally {
      db.close();
    }
  };
  return {
    provider: "antigravity",
    async recent(limit) {
      const ranked: Array<{ path: string; mtime: number }> = [];
      const seen = new Set<string>();
      for (const { brain, summaries } of rootList) {
        const db = openSummaries(summaries);
        if (db) {
          try {
            const rows = db
              .prepare(
                `SELECT conversation_id, last_modified_time FROM conversation_summaries
                 WHERE IFNULL(nesting_depth, 0) = 0
                 ORDER BY last_modified_time DESC LIMIT ?`,
              )
              .all(limit) as Array<{ conversation_id: string; last_modified_time: string }>;
            for (const row of rows) {
              if (seen.has(row.conversation_id)) continue;
              const path = await antigravityExistingTranscript(brain, row.conversation_id);
              if (!path) continue;
              seen.add(row.conversation_id);
              ranked.push({ path, mtime: Date.parse(row.last_modified_time) || 0 });
            }
          } finally {
            db.close();
          }
        }
        // When the summaries DB is missing, fall back to brain folders (nesting unknown).
        if (!db) {
          for (const name of await listDesc(brain)) {
            if (seen.has(name)) continue;
            const path = await antigravityExistingTranscript(brain, name);
            if (!path) continue;
            seen.add(name);
            ranked.push({ path, mtime: (await stat(path)).mtimeMs });
          }
        }
      }
      return ranked.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((f) => f.path);
    },
    async locate(id) {
      for (const { brain } of rootList) {
        const path = await antigravityExistingTranscript(brain, id);
        if (path) return path;
      }
      return undefined;
    },
    async describe(path, file) {
      const parts = path.split(/[/\\]/);
      const sys = parts.lastIndexOf(".system_generated");
      const id = sys > 0 ? parts[sys - 1] : undefined;
      if (!id) return undefined;
      const row = summaryRow(id, path);
      if (row && Number(row.nesting_depth ?? 0) > 0) return undefined;
      const { records, mtime } = await readHead(file ?? path);
      const firstInput = firstTextInput(this, records);
      let workdir = "";
      try {
        const uris = JSON.parse(row?.workspace_uris || "[]") as string[];
        workdir = uris[0] ? fileUriToPath(uris[0]) : "";
      } catch {
        workdir = "";
      }
      const title =
        (row?.title && row.title.trim()) ||
        (row?.preview && row.preview.trim()) ||
        titleOf(firstInput?.text);
      return {
        nativeSessionId: id,
        path,
        workdir,
        host: basename(rootForPath(path).root) === "antigravity-cli" ? "terminal" : "app",
        idle: row?.status === "CASCADE_RUN_STATUS_IDLE",
        title: title || `Antigravity · ${id.slice(0, 8)}`,
        updatedAt: row?.last_modified_time
          ? new Date(row.last_modified_time).toISOString()
          : new Date(mtime).toISOString(),
      };
    },
    async title(path, nativeSessionId, file) {
      const row = summaryRow(nativeSessionId, path);
      if (row?.title?.trim()) return row.title.trim();
      if (row?.preview?.trim()) return row.preview.trim();
      const { records } = await readHead(file ?? path);
      const firstInput = firstTextInput(this, records);
      return titleOf(firstInput?.text);
    },
    titleSource: (path) => rootForPath(path).summaries,
    turnOf(record) {
      if (record.type === "USER_INPUT") return "open";
      if (record.type === "PLANNER_RESPONSE")
        return record.status === "RUNNING" || (record.status==="DONE" && record.tool_calls?.length) ? "open" : "closed";
      return undefined;
    },
    policyOf() {
      return undefined;
    },
    parse(record, offset) {
      const at = String(record.created_at ?? "");
      const id = String(record.step_index ?? `L${offset}`);
      if (record.type === "USER_INPUT") {
        const text = typeof record.content === "string" ? unwrapAntigravityUserText(record.content) : "";
        return [{ nativeEventId: id, nativeTime: at, kind: "input", text }];
      }
      if (record.type === "PLANNER_RESPONSE") {
        const text = String(record.content ?? "").trim();
        // A planner step with tool calls is internal to this turn. No
        // receipt, completion, or display of internal tool arguments.
        if (record.status === "CANCELED" || record.status === "ERROR")
          return [{ nativeEventId: id, nativeTime: at, kind: "turn_failed", text: record.status === "CANCELED" ? "Turn cancelled" : "Turn failed" }];
        if (record.status === "RUNNING" || record.tool_calls?.length) return [];
        if (text) return [{ nativeEventId: id, nativeTime: at, kind: "output", text: cleanHostMarkup(text) || text }];
        if (record.status === "DONE") return [{ nativeEventId: id, nativeTime: at, kind: "turn_completed", text: "" }];
      }
      return [];
    },
  };
}

// ── shared ────────────────────────────────────────────────────────────────────────────────────

/**
 * Parse complete lines after byte `cursor`. A trailing partial line (the CLI is mid-write) is left
 * for the next read, so the returned cursor always sits on a line boundary.
 */
export async function readTranscript(
  dialect: TranscriptDialect,
  path: string,
  cursor: number,
): Promise<{ observations: NativeObservation[]; cursor: number }> {
  const observations:NativeObservation[]=[];
  let page=await readPage(dialect,path,{cursor});
  for (;;) {
    observations.push(...page.observations);
    if (page.progress!=="more") return {observations,cursor:page.cursor};
    const next=await readPage(dialect,path,page);
    if(next.reset) throw new Error("record_changed_during_read");
    page=next;
  }
}

/** The newest policy the transcript states (looked up from the end; falls back to the head). */
export async function readPolicy(dialect: TranscriptDialect, path: string | TranscriptFile): Promise<NativeTurnPolicy> {
  let policy: NativeTurnPolicy | undefined;
  const whole = await scanTail(path, (record) => Boolean((policy = dialect.policyOf(record))));
  if (policy) return policy;
  if (!whole) {
    const { records } = await readHead(path);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const stated = dialect.policyOf(records[i]!);
      if (stated) return stated;
    }
  }
  return {};
}

/** Whether the transcript's newest turn is still running ("open"), per its own turn records. */
export async function turnState(dialect: TranscriptDialect, path: string): Promise<"open" | "closed" | undefined> {
  let state: "open" | "closed" | undefined;
  await scanTail(path, (record) => Boolean((state = dialect.turnOf(record))));
  return state;
}

async function listDesc(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort().reverse();
  } catch {
    return [];
  }
}

const IDE_CONTEXT = /<(ide_[a-z_]+|system-reminder|pasted_content)\b[^>]*>[\s\S]*?(<\/\1>|$)/g;
/** Host chrome that should never show as agent speech (citations, rollout ids, IDE companion XML). */
const HOST_MARKUP =
  /<(oai-mem-citation|rollout_ids|mem_citation|citation|external_codex_apps_[a-z0-9_]+)\b[^>]*>[\s\S]*?(<\/\1>|$)|<\/?(?:oai-mem-citation|rollout_ids|external_codex_apps_[a-z0-9_]+)\b[^>]*>/gi;

/** Strip IDE / provider markup so titles and native-record bodies stay human-readable. */
export function cleanHostMarkup(text: string) {
  return text
    .replace(IDE_CONTEXT, " ")
    .replace(HOST_MARKUP, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .trim();
}

function titleOf(text?: string) {
  const raw = text ?? "";
  const human = cleanHostMarkup(raw) || raw.replace(/<[^>]+>/g, " ");
  const line = human
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&(amp|lt|gt|quot);/g, (_, n) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[n as "amp"])
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS)}…` : line;
}
