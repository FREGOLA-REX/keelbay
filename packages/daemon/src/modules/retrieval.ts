import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMemorySqlitePath } from "@keelbay/core/node";
import { SemanticUnavailableError, type SemanticChannels } from "./semantic.js";
import { identifierIndex, identifierTerms, matchRange } from "./source-text.js";

// Input is the authorized projection for this request. BM25 collection
// statistics (N, meanDocLen, df) are always computed strictly over the caller's
// authorized chunks — never from cross-reader global index statistics.
export type SearchDocument<T> = { key: string; text: string; value: T; title?: string; weight?: number };
export type Reranker = (query: string, visible: readonly string[]) => readonly number[] | Promise<readonly number[]>;
export type SemanticStatus = {
  status: "applied" | "skipped_exact" | "unavailable";
  revision: string;
  vectors: boolean;
  rerank: boolean;
  rerankStatus?: "applied" | "all_zero_abstain" | "not_run" | "error_degraded";
  reason?: string;
};

export type RankHit<T> = {
  value: T;
  key: string;
  offset: number;
  startByte: number;
  reason: "title" | "literal" | "identifier" | "ranked";
  score: number;
  priority: number;
  demotedTier?: number;
  lexicalScore?: number;
  vectorScore?: number;
  rerankScore?: number;
};

export type RankResult<T> = {
  engine: string;
  incomplete: boolean;
  hits: RankHit<T>[];
  semantic?: SemanticStatus;
};

export function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof (value as Promise<T>).then === "function";
}

export function thenMap<A, B>(value: A | Promise<A>, fn: (a: A) => B | Promise<B>): B | Promise<B> {
  return isPromiseLike(value) ? value.then(fn) : fn(value);
}

const SCHEMA_VERSION = "retrieval-index/v6";
const MAX_MEM_DOCS = 4096;
const limits = {
  page: 8000,
  rrf: 60,
  terms: 64,
  characters: 64 * 1024 * 1024,
  chunks: 100_000,
  rerank: 36,
  rerankLong: 24,
  perDocRerank: 2,
  perDocVectors: 4,
  vectorsMax: 256,
  // Bound individual model inputs, keeping every offset in source units.
  semanticPage: 480,
};
const word = /[A-Za-z0-9_]+(?:[./-][A-Za-z0-9_]+)*|\p{Script=Han}+|[\p{L}\p{N}]+/gu;

/**
 * General Traditional → Simplified 1:1 CJK character fold for lexical tokenization (`dag-ui` / `v1.1.1-check`).
 * Strictly 1-to-1 UTF-16 length-preserving (every pair satisfies `trad.length === 1 && simp.length === 1 && trad !== simp`,
 * zero duplicates, zero no-ops) so `matchRange` offsets map 1:1 onto original stored text.
 */
const TRAD_TO_SIMP_SPEC = [
  "稅税", "則则", "規规", "與与", "檢检", "誌志", "錄录", "僅仅", "聲声", "記记",
  "價价", "買买", "賣卖", "賬账", "帳账", "結结", "匯汇", "轉转", "續续", "費费",
  "處处", "數数", "據据", "錯错", "誤误", "復复", "複复", "審审", "驗验", "碼码",
  "檔档", "庫库", "協协", "議议", "設设", "計计", "實实", "現现", "測测", "試试",
  "問问", "題题", "資资", "產产", "權权", "單单", "證证", "銀银", "幣币", "額额",
  "戶户", "執执", "運运", "維维", "護护", "報报", "標标", "準准", "條条", "項项",
  "範范", "圍围", "類类", "別别", "總总", "體体", "係系", "繫系", "統统", "網网",
  "絡络", "連连", "斷断", "開开", "關关", "啟启", "動动", "變变", "刪删", "減减",
  "進进", "傳传", "輸输", "讀读", "寫写", "鎖锁", "釋释", "緩缓", "儲储", "備备",
  "還还", "歷历", "跡迹", "蹤踪", "異异", "敗败", "態态", "況况", "節节", "點点",
  "邊边", "區区", "層层", "級级", "獨独", "並并", "併并", "發发", "隊队", "棧栈",
  "樹树", "圖图", "徑径", "鍵键", "參参", "簽签", "註注", "譯译", "編编", "輯辑",
  "構构", "佈布", "環环", "鑰钥", "書书", "銷销", "過过", "許许", "絕绝", "滿满",
  "違违", "衝冲", "競竞", "爭争", "時时", "壓压", "評评", "監监", "採采", "樣样",
  "顯显", "間间", "隨随", "機机", "訓训", "練练", "語语", "義义", "憶忆", "經经",
  "團团", "駁驳", "納纳", "廢废", "棄弃", "倉仓", "債债", "託托", "紅红", "捨舍",
  "寬宽", "鬆松", "嚴严", "歸归", "視视", "頁页", "籤签", "鈕钮", "選选", "隱隐",
  "疊叠", "縮缩", "滾滚", "亂乱", "訊讯", "頻频", "論论", "員员", "訪访", "專专",
  "說说", "詳详", "細细", "來来", "暫暂", "無无", "為为", "應应", "該该", "須须",
  "讓让", "給给", "從从", "對对", "於于", "這这", "個个", "們们", "裡里", "麼么",
  "嗎吗", "將将", "當当", "後后", "會会", "長长", "門门", "際际", "號号", "國国",
  "華华", "東东", "業业", "務务", "電电", "腦脑", "軟软", "離离", "線线", "內内",
  "確确", "認认", "頭头", "雙双", "濾滤", "種种", "詢询", "訂订", "決决", "優优",
  "劃划", "學学", "習习", "獲获", "觸触", "載载", "調调", "換换", "舊旧", "狀状",
  "憑凭", "綁绑", "掛挂", "熱热", "輕轻", "廣广", "狹狭", "淺浅", "遠远", "終终",
  "屬属", "欄栏", "舉举", "拋抛", "擲掷", "潰溃", "喚唤", "聽听", "閱阅", "負负",
  "災灾", "難难", "迴回", "遲迟", "頸颈", "診诊", "風风", "險险", "預预", "貨货",
  "餘余", "積积", "職职", "責责", "驟骤", "週周", "見见", "覽览", "聯联", "溝沟",
  "討讨", "紀纪", "辦办", "礙碍", "遷迁", "適适", "擴扩", "組组", "賴赖", "蓋盖",
  "繼继", "牆墙", "較较", "軌轨", "鏈链", "雜杂", "湊凑", "脫脱", "洩泄", "攔拦",
  "補补", "齊齐", "獎奖", "勵励", "懲惩", "罰罚", "衛卫", "強强", "盤盘", "驅驱",
  "頒颁", "創创", "毀毁", "壞坏", "導导", "鏡镜", "掃扫", "尋寻", "篩筛", "織织",
  "郵邮", "勝胜", "績绩", "損损", "虧亏", "賺赚", "賠赔", "夾夹", "擇择", "閉闭",
  "階阶", "約约", "佇伫",
] as const;
const TRAD_TO_SIMP_MAP = new Map<string, string>(
  TRAD_TO_SIMP_SPEC.map((pair) => [pair[0]!, pair[1]!] as const).filter(([t, s]) => t !== s),
);

export function normalizeHanVariants(text: string): string {
  if (!/\p{Script=Han}/u.test(text)) return text;
  let changed = false;
  const out: string[] = [];
  for (const ch of text) {
    const mapped = TRAD_TO_SIMP_MAP.get(ch);
    if (mapped) {
      changed = true;
      out.push(mapped);
    } else {
      out.push(ch);
    }
  }
  return changed ? out.join("") : text;
}

const stopWords = new Set(
  "and the an in do a how what when why which are is has to does can should it on for or this of from with that if by at only every be would about".split(
    " ",
  ),
);

function splitCodeSubtokens(raw: string): string[] {
  const parts: string[] = [];
  for (const seg of raw.split(/[._/-]+/)) {
    if (!seg) continue;
    const camel = seg.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    for (const piece of camel.split(/\s+/)) {
      const lower = piece.toLowerCase();
      if (lower.length >= 2) parts.push(lower);
    }
  }
  return parts;
}

export function tokenizeText(
  text: string,
  opts?: { hanMode?: "both" | "bigram_or_single"; minLatinLen?: number; splitCode?: boolean },
): string[] {
  const hanMode = opts?.hanMode ?? "both";
  const minLatinLen = opts?.minLatinLen ?? 1;
  const splitCode = opts?.splitCode ?? true;
  const out: string[] = [];
  const normalized = normalizeHanVariants(text);
  for (const [part] of normalized.matchAll(word)) {
    if (!/^\p{Script=Han}/u.test(part)) {
      const lower = part.toLowerCase();
      if (lower.length >= minLatinLen || /\d/.test(lower)) out.push(lower);
      // Dual-layer code tokenization: keep composite token AND emit camelCase/snake_case/kebab-case sub-tokens.
      if (splitCode && /[A-Z._/-]/.test(part)) {
        const subs = splitCodeSubtokens(part);
        const emitted = new Set([lower]);
        for (const sub of subs) {
          if (!emitted.has(sub) && (sub.length >= minLatinLen || /\d/.test(sub))) {
            emitted.add(sub);
            out.push(sub);
          }
        }
      }
    } else {
      const chars = [...part];
      for (let i = 0; i < chars.length; i++) {
        if (hanMode === "both") {
          out.push(chars[i]!);
          if (i) out.push(chars[i - 1]! + chars[i]!);
        } else {
          if (i) out.push(chars[i - 1]! + chars[i]!);
          else if (chars.length === 1) out.push(chars[0]!);
        }
      }
    }
  }
  return out;
}

function tokenize(text: string): string[] {
  return tokenizeText(text);
}

const KEY_HEX_RE = /^[0-9a-f]{64}$/i;

function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update("retrieval-key-fp/v1:").update(key).digest("hex").slice(0, 16);
}

function writeSecretKeyFile(path: string, hex: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, hex + "\n", { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function loadOrCreateKeyFile(path: string): Buffer {
  try {
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8").trim();
      if (KEY_HEX_RE.test(raw)) return Buffer.from(raw, "hex");
    }
  } catch {
    // Regenerate fresh 256-bit key below if unreadable or corrupt.
  }
  const key = randomBytes(32);
  try {
    writeSecretKeyFile(path, key.toString("hex"));
  } catch {
    // Keep ephemeral key in RAM if filesystem is read-only.
  }
  return key;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

type ChunkMeta = {
  rowid: number;
  chunkIdx: number;
  bodyLen: number;
  /** Keyed strictly by hashed `tokenCode(t)` (zero plaintext tokens stored on disk). */
  tf: Record<string, number>;
};

export type RetrievalDiagnostic = {
  at: string;
  stage: string;
  code: string;
};

/**
 * Rebuildable incremental SQLite FTS5 + keyed-HMAC-TF index cache (`KEELBAY-P0-004`).
 *
 * - Opened lazily on first ranked query (zero disk/CPU overhead when off or unused).
 * - Persists `policy_epoch` and a one-way `key_fp` in `index_meta` so revocations/expiries
 *   or HMAC key rotations across restarts wipe stale rows on disk immediately upon reopen.
 * - Stores ONLY per-workspace 256-bit HMAC-SHA256 `tokenCode` keys in `chunks.tf_json` and
 *   `chunks_fts` (zero plaintext words and zero unkeyed SHA-256 hashes on disk).
 * - The 256-bit workspace HMAC key lives exclusively in an owner-only `0o600` secret file
 *   outside SQLite and is never exported in snapshots, audits, or handoff briefs.
 * - FTS5 posting lists are used strictly for boolean candidate narrowing against the
 *   caller's pre-authorized allowlist; BM25 IDF/meanLen are ALWAYS computed exclusively
 *   over the caller's authorized chunks so cross-reader statistics can never leak.
 */
export class RetrievalIndex {
  private db?: DatabaseSync;
  private fts5 = false;
  private closed = false;
  private epoch = -1;
  private epochResetOccurred = false;
  private lastError?: RetrievalDiagnostic;
  private readonly memDocs = new Map<string, { hash: string; chunks: ChunkMeta[] }>();
  private readonly tokenCodeCache = new Map<string, string>();
  private hmacKey: Buffer;
  private readonly keyPath?: string;

  constructor(private readonly dbPath?: string, explicitKey?: Buffer) {
    this.keyPath = dbPath && !isMemorySqlitePath(dbPath) ? `${dbPath}.key` : undefined;
    this.hmacKey =
      explicitKey && explicitKey.byteLength === 32
        ? Buffer.from(explicitKey)
        : this.keyPath
          ? loadOrCreateKeyFile(this.keyPath)
          : randomBytes(32);
  }

  private tokenCode(tok: string): string {
    const existing = this.tokenCodeCache.get(tok);
    if (existing) return existing;
    const code = "t" + createHmac("sha256", this.hmacKey).update(tok).digest("hex").slice(0, 16);
    if (this.tokenCodeCache.size > 50_000) this.tokenCodeCache.clear();
    this.tokenCodeCache.set(tok, code);
    return code;
  }

  private setMemDoc(memKey: string, entry: { hash: string; chunks: ChunkMeta[] }) {
    if (this.memDocs.has(memKey)) this.memDocs.delete(memKey);
    else if (this.memDocs.size >= MAX_MEM_DOCS) {
      const oldest = this.memDocs.keys().next().value;
      if (oldest !== undefined) this.memDocs.delete(oldest);
    }
    this.memDocs.set(memKey, entry);
  }

  /** Rotate this workspace's 256-bit HMAC key, atomically wiping all cached/disk index rows so queries rebuild cleanly. */
  rotateKey(): void {
    const next = randomBytes(32);
    this.hmacKey = next;
    this.tokenCodeCache.clear();
    if (this.keyPath) {
      try {
        writeSecretKeyFile(this.keyPath, next.toString("hex"));
      } catch (err) {
        this.recordError("rotate_key_write", err);
      }
    }
    if (!this.db && this.dbPath && !isMemorySqlitePath(this.dbPath) && existsSync(this.dbPath)) {
      this.open();
    }
    this.clear();
    if (this.db && !this.closed) {
      try {
        this.db
          .prepare("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('key_fp', ?)")
          .run(keyFingerprint(this.hmacKey));
      } catch (err) {
        this.recordError("rotate_key_meta", err);
        this.reset();
      }
    }
  }

  private recordError(stage: string, err: unknown) {
    const raw = err instanceof Error ? err.message : String(err ?? "unknown");
    this.lastError = {
      at: new Date().toISOString(),
      stage,
      code: raw.slice(0, 120),
    };
  }

  recentError(): RetrievalDiagnostic | undefined {
    return this.lastError;
  }

  private writeEpochMeta(db: DatabaseSync, epoch: number) {
    if (epoch < 0) return;
    db.prepare("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('policy_epoch', ?)").run(String(epoch));
  }

  syncEpoch(currentEpoch: number, onEpochChange?: () => void) {
    const changedInMemory = this.epoch !== -1 && this.epoch !== currentEpoch;
    this.epoch = currentEpoch;
    if (changedInMemory) {
      // If a persistent retrieval file exists on disk, ensure stale rows are actively wiped on disk
      // even if this process hasn't opened it yet since restart.
      if (!this.db && this.dbPath && !isMemorySqlitePath(this.dbPath) && existsSync(this.dbPath)) {
        this.open();
      }
      this.clear();
      if (this.db && !this.closed) {
        try {
          this.writeEpochMeta(this.db, currentEpoch);
        } catch (err) {
          this.recordError("write_epoch", err);
          this.reset();
        }
      }
      onEpochChange?.();
      return;
    }
    // Even on first syncEpoch after a restart (`this.epoch` was -1), if an existing persistent
    // retrieval DB file sits on disk, open it immediately so initDb() compares persisted
    // `policy_epoch` and wipes any revoked/expired rows on disk without waiting for a query!
    if (!this.db && this.dbPath && !isMemorySqlitePath(this.dbPath) && existsSync(this.dbPath)) {
      this.open();
    }
    if (this.epochResetOccurred) {
      this.epochResetOccurred = false;
      onEpochChange?.();
      return;
    }
    if (this.db && !this.closed) {
      try {
        const stored = this.db.prepare("SELECT value FROM index_meta WHERE key='policy_epoch'").get() as
          | { value?: string }
          | undefined;
        if (stored?.value !== undefined && stored.value !== String(currentEpoch)) {
          this.clear();
          this.writeEpochMeta(this.db, currentEpoch);
          onEpochChange?.();
        } else if (stored?.value === undefined) {
          this.writeEpochMeta(this.db, currentEpoch);
        }
      } catch (err) {
        this.recordError("sync_epoch", err);
        this.reset();
      }
    }
  }

  private open(): DatabaseSync | undefined {
    if (this.closed) return undefined;
    if (this.db) return this.db;
    const target = this.dbPath && !isMemorySqlitePath(this.dbPath) ? this.dbPath : ":memory:";
    try {
      this.db = this.initDb(target);
      return this.db;
    } catch (err) {
      this.recordError("open_primary", err);
      if (!isMemorySqlitePath(target)) {
        for (const suffix of ["", "-wal", "-shm"]) {
          try {
            if (existsSync(target + suffix)) unlinkSync(target + suffix);
          } catch (unlinkErr) {
            this.recordError("unlink_corrupt", unlinkErr);
          }
        }
        try {
          this.db = this.initDb(target);
          return this.db;
        } catch (reopenErr) {
          this.recordError("reopen_primary", reopenErr);
        }
      }
      try {
        this.db = this.initDb(":memory:");
        return this.db;
      } catch (memErr) {
        this.recordError("open_memory_fallback", memErr);
        return undefined;
      }
    }
  }

  private initDb(target: string): DatabaseSync {
    const db = new DatabaseSync(target);
    try {
      if (!isMemorySqlitePath(target)) {
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;");
      } else {
        db.exec("PRAGMA temp_store = MEMORY;");
      }
      this.fts5 = !!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get();
      db.exec(`
        CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS docs (
          doc_key TEXT NOT NULL,
          page_size INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (doc_key, page_size)
        );
        CREATE TABLE IF NOT EXISTS chunks (
          rowid INTEGER PRIMARY KEY,
          doc_key TEXT NOT NULL,
          page_size INTEGER NOT NULL,
          chunk_idx INTEGER NOT NULL,
          body_len INTEGER NOT NULL,
          tf_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_key, page_size, chunk_idx);
      `);
      const row = db.prepare("SELECT value FROM index_meta WHERE key='schema_version'").get() as
        | { value?: string }
        | undefined;
      const epochRow = db.prepare("SELECT value FROM index_meta WHERE key='policy_epoch'").get() as
        | { value?: string }
        | undefined;
      const keyFpRow = db.prepare("SELECT value FROM index_meta WHERE key='key_fp'").get() as
        | { value?: string }
        | undefined;
      const currentKeyFp = keyFingerprint(this.hmacKey);
      const epochMismatch =
        this.epoch !== -1 && epochRow?.value !== undefined && epochRow.value !== String(this.epoch);
      const keyMismatch = keyFpRow?.value !== currentKeyFp;
      const needReset = row?.value !== SCHEMA_VERSION || epochMismatch || keyMismatch;
      if (epochMismatch) this.epochResetOccurred = true;
      if (needReset) {
        db.exec("DELETE FROM docs; DELETE FROM chunks;");
        if (this.fts5) db.exec("DROP TABLE IF EXISTS chunks_fts;");
      }
      if (this.fts5) {
        db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(terms, content='', contentless_delete=1);");
      }
      if (needReset) {
        db.prepare("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
        db.prepare("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('key_fp', ?)").run(currentKeyFp);
      }
      if (this.epoch !== -1) {
        this.writeEpochMeta(db, this.epoch);
      }
      return db;
    } catch (error) {
      try {
        db.close();
      } catch (closeErr) {
        this.recordError("init_close", closeErr);
      }
      throw error;
    }
  }

  clear() {
    this.memDocs.clear();
    if (!this.db || this.closed) return;
    try {
      this.db.exec("BEGIN; DELETE FROM docs; DELETE FROM chunks;");
      if (this.fts5) this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('delete-all');");
      this.db.exec("COMMIT;");
    } catch (err) {
      this.recordError("clear", err);
      this.reset();
    }
  }

  purge(docKeys: Iterable<string>) {
    const keys = [...docKeys];
    if (!keys.length) return;
    for (const k of keys) {
      for (const mk of this.memDocs.keys()) {
        if (mk.startsWith(k + "\0")) this.memDocs.delete(mk);
      }
    }
    if (this.closed) return;
    if (!this.db && this.dbPath && !isMemorySqlitePath(this.dbPath) && existsSync(this.dbPath)) {
      this.open();
    }
    if (!this.db) return;
    try {
      const db = this.db;
      const findRows = db.prepare("SELECT rowid FROM chunks WHERE doc_key = ?");
      const delFts = this.fts5 ? db.prepare("DELETE FROM chunks_fts WHERE rowid = ?") : undefined;
      const delChunks = db.prepare("DELETE FROM chunks WHERE doc_key = ?");
      const delDocs = db.prepare("DELETE FROM docs WHERE doc_key = ?");
      db.exec("BEGIN");
      for (const k of keys) {
        if (delFts) {
          for (const row of findRows.all(k) as { rowid: number }[]) delFts.run(row.rowid);
        }
        delChunks.run(k);
        delDocs.run(k);
      }
      db.exec("COMMIT");
    } catch (err) {
      this.recordError("purge", err);
      this.reset();
    }
  }

  private reset() {
    this.memDocs.clear();
    if (this.db) {
      try {
        this.db.close();
      } catch (err) {
        this.recordError("reset_close", err);
      }
      this.db = undefined;
    }
  }

  close() {
    this.closed = true;
    this.reset();
  }

  /**
   * Synchronize authorized document chunks incrementally and score matching
   * authorized chunks using strictly authorized-set BM25 statistics.
   */
  scoreAuthorized(
    docs: { key: string; contentHash: string; pageSize: number; chunkTexts: string[] }[],
    wanted: string[],
  ): { engine: string; chunkScores: Map<string, number[]> } {
    const chunkScores = new Map<string, number[]>();
    for (const d of docs) chunkScores.set(d.key, new Array(d.chunkTexts.length).fill(0));
    if (!docs.length || !wanted.length) {
      return { engine: this.fts5 ? "fts5-bm25" : "portable-bm25", chunkScores };
    }

    const db = this.open();
    if (!db) {
      return this.scoreInMemory(docs, wanted, chunkScores);
    }

    const wantedCodes = [...new Set(wanted.map((t) => this.tokenCode(t)))];
    try {
      const getDoc = db.prepare("SELECT content_hash FROM docs WHERE doc_key = ? AND page_size = ?");
      const getChunks = db.prepare(
        "SELECT rowid, chunk_idx, body_len, tf_json FROM chunks WHERE doc_key = ? AND page_size = ? ORDER BY chunk_idx ASC",
      );
      const delFts = this.fts5 ? db.prepare("DELETE FROM chunks_fts WHERE rowid = ?") : undefined;
      const delChunks = db.prepare("DELETE FROM chunks WHERE doc_key = ? AND page_size = ?");
      const insChunk = db.prepare(
        "INSERT INTO chunks(doc_key, page_size, chunk_idx, body_len, tf_json) VALUES (?, ?, ?, ?, ?)",
      );
      const insFts = this.fts5 ? db.prepare("INSERT INTO chunks_fts(rowid, terms) VALUES (?, ?)") : undefined;
      const upsertDoc = db.prepare("INSERT OR REPLACE INTO docs(doc_key, page_size, content_hash) VALUES (?, ?, ?)");

      const toUpdate: typeof docs = [];
      const docMetas = new Map<string, ChunkMeta[]>();

      for (const d of docs) {
        const memKey = d.key + "\0" + d.pageSize;
        const cached = this.memDocs.get(memKey);
        if (cached && cached.hash === d.contentHash && cached.chunks.length === d.chunkTexts.length) {
          docMetas.set(d.key, cached.chunks);
          continue;
        }
        const row = getDoc.get(d.key, d.pageSize) as { content_hash?: string } | undefined;
        if (row?.content_hash === d.contentHash) {
          const rows = getChunks.all(d.key, d.pageSize) as {
            rowid: number;
            chunk_idx: number;
            body_len: number;
            tf_json: string;
          }[];
          if (rows.length === d.chunkTexts.length) {
            const metas: ChunkMeta[] = rows.map((r) => ({
              rowid: Number(r.rowid),
              chunkIdx: Number(r.chunk_idx),
              bodyLen: Number(r.body_len),
              tf: JSON.parse(r.tf_json) as Record<string, number>,
            }));
            this.setMemDoc(memKey, { hash: d.contentHash, chunks: metas });
            docMetas.set(d.key, metas);
            continue;
          }
        }
        toUpdate.push(d);
      }

      if (toUpdate.length) {
        db.exec("BEGIN");
        try {
          for (const d of toUpdate) {
            if (delFts) {
              const old = getChunks.all(d.key, d.pageSize) as { rowid: number }[];
              for (const r of old) delFts.run(r.rowid);
            }
            delChunks.run(d.key, d.pageSize);
            const metas: ChunkMeta[] = [];
            for (let idx = 0; idx < d.chunkTexts.length; idx++) {
              const tokens = tokenize(d.chunkTexts[idx]!);
              // Persist ONLY per-workspace HMAC tokenCode keys in tf_json — zero plaintext or unkeyed sha256 on disk!
              const tf: Record<string, number> = {};
              const uniqueCodes: string[] = [];
              for (const t of tokens) {
                const code = this.tokenCode(t);
                const prev = tf[code];
                if (prev === undefined) {
                  tf[code] = 1;
                  uniqueCodes.push(code);
                } else {
                  tf[code] = prev + 1;
                }
              }
              const res = insChunk.run(d.key, d.pageSize, idx, tokens.length, JSON.stringify(tf));
              const rowid = Number(res.lastInsertRowid);
              if (insFts && uniqueCodes.length) insFts.run(rowid, uniqueCodes.join(" "));
              metas.push({ rowid, chunkIdx: idx, bodyLen: tokens.length, tf });
            }
            upsertDoc.run(d.key, d.pageSize, d.contentHash);
            const memKey = d.key + "\0" + d.pageSize;
            this.setMemDoc(memKey, { hash: d.contentHash, chunks: metas });
            docMetas.set(d.key, metas);
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch (rbErr) {
            this.recordError("score_rollback", rbErr);
          }
          throw err;
        }
      }

      // Compute authorized corpus totals strictly over the caller's authorized chunks!
      let totalChunks = 0;
      let totalLen = 0;
      const authorizedByRowid = new Map<number, { docKey: string; meta: ChunkMeta }>();
      for (const d of docs) {
        const metas = docMetas.get(d.key) ?? [];
        for (const meta of metas) {
          totalChunks++;
          totalLen += meta.bodyLen;
          authorizedByRowid.set(meta.rowid, { docKey: d.key, meta });
        }
      }
      const meanLen = totalChunks ? totalLen / totalChunks : 1;

      // Narrow candidate chunks via FTS5 boolean posting list, then intersect strictly
      // with authorizedByRowid. Never read FTS5 global bm25() statistics!
      const candidates: { docKey: string; meta: ChunkMeta }[] = [];
      if (this.fts5) {
        const matchExpr = wantedCodes.join(" OR ");
        const hitRows = db.prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?").all(matchExpr) as {
          rowid: number;
        }[];
        for (const r of hitRows) {
          const entry = authorizedByRowid.get(Number(r.rowid));
          if (entry) candidates.push(entry);
        }
      } else {
        for (const entry of authorizedByRowid.values()) {
          for (const code of wantedCodes) {
            if (entry.meta.tf[code] !== undefined) {
              candidates.push(entry);
              break;
            }
          }
        }
      }

      // Authorized-only document frequencies (mathematically 0 cross-reader leakage).
      const df = new Map<string, number>();
      for (const { meta } of candidates) {
        for (const code of wantedCodes) {
          if (meta.tf[code] !== undefined) df.set(code, (df.get(code) ?? 0) + 1);
        }
      }
      for (const { docKey, meta } of candidates) {
        let score = 0;
        for (const code of wantedCodes) {
          const tf = meta.tf[code];
          if (!tf) continue;
          const hits = df.get(code) ?? 1;
          const idf = Math.log((totalChunks - hits + 0.5) / (hits + 0.5));
          score += ((idf > 0 ? idf : 1e-6) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * meta.bodyLen) / meanLen));
        }
        chunkScores.get(docKey)![meta.chunkIdx] = score;
      }
      return { engine: this.fts5 ? "fts5-bm25" : "portable-bm25", chunkScores };
    } catch (err) {
      this.recordError("score_authorized", err);
      this.reset();
      return this.scoreInMemory(docs, wanted, chunkScores);
    }
  }

  private scoreInMemory(
    docs: { key: string; contentHash: string; pageSize: number; chunkTexts: string[] }[],
    wanted: string[],
    chunkScores: Map<string, number[]>,
  ) {
    return scoreAuthorizedStateless(docs, wanted, chunkScores);
  }
}

/**
 * Pure stateless single-call BM25 scorer (`C2V6-02` / `KEELBAY-P0-004`):
 * retains ZERO cross-call RAM cache (`memDocs`), preventing any caller that omits `options.index`
 * from leaking revoked/prior document text across calls.
 */
function scoreAuthorizedStateless(
  docs: { key: string; contentHash: string; pageSize: number; chunkTexts: string[] }[],
  wanted: string[],
  existingScores?: Map<string, number[]>,
): { engine: "portable-bm25"; chunkScores: Map<string, number[]> } {
  const chunkScores = existingScores ?? new Map<string, number[]>();
  for (const d of docs) {
    if (!chunkScores.has(d.key)) chunkScores.set(d.key, d.chunkTexts.map(() => 0));
  }
  if (!docs.length || !wanted.length) return { engine: "portable-bm25", chunkScores };
  const querySet = new Set(wanted);
  let totalChunks = 0;
  let totalLen = 0;
  const df = new Map<string, number>();
  const entries: { docKey: string; chunkIdx: number; len: number; tf: Map<string, number> }[] = [];
  for (const d of docs) {
    for (let i = 0; i < d.chunkTexts.length; i++) {
      const toks = tokenize(d.chunkTexts[i]!);
      totalChunks++;
      totalLen += toks.length;
      const tf = new Map<string, number>();
      for (const t of toks) if (querySet.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
      if (tf.size) {
        for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
        entries.push({ docKey: d.key, chunkIdx: i, len: toks.length, tf });
      }
    }
  }
  const meanLen = totalChunks ? totalLen / totalChunks : 1;
  for (const entry of entries) {
    let score = 0;
    for (const [term, tf] of entry.tf) {
      const hits = df.get(term)!;
      const idf = Math.log((totalChunks - hits + 0.5) / (hits + 0.5));
      score += ((idf > 0 ? idf : 1e-6) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * entry.len) / meanLen));
    }
    chunkScores.get(entry.docKey)![entry.chunkIdx] = score;
  }
  return { engine: "portable-bm25", chunkScores };
}

const QUANTITY_UNIT_RE =
  /^\d+(?:\.\d+)?(?:ns|us|µs|ms|s|sec|secs|min|mins|m|h|hr|hrs|d|w|kb|mb|gb|tb|pb|kib|mib|gib|px|em|rem|fps|rpm|bps|kbps|mbps|gbps|hz|khz|mhz|ghz|x)$/;
const VERSION_SHORT_RE = /^v\d+(?:\.\d+){0,2}$/;
const SOFT_TECH_TERMS = new Set([
  "k8s",
  "i18n",
  "l10n",
  "a11y",
  "o11y",
  "b2b",
  "b2c",
  "c2c",
  "p2p",
  "w3c",
  "s3",
  "ec2",
  "http2",
  "http3",
  "h2",
  "es5",
  "es6",
  "es2015",
  "es2016",
  "es2017",
  "es2018",
  "es2019",
  "es2020",
  "es2021",
  "es2022",
  "es2023",
  "es2024",
  "es2025",
  "es2026",
  "utf8",
  "utf16",
  "utf32",
  "base64",
  "base32",
  "sha1",
  "sha256",
  "sha512",
  "md5",
  "ipv4",
  "ipv6",
  "oauth2",
  "tls1.2",
  "tls1.3",
  "py3",
  "node20",
  "node22",
  "node24",
  "2d",
  "3d",
  "4k",
  "8k",
  "4g",
  "5g",
]);

function isSoftTechnicalTerm(term: string): boolean {
  const t = term.toLowerCase();
  return QUANTITY_UNIT_RE.test(t) || VERSION_SHORT_RE.test(t) || SOFT_TECH_TERMS.has(t);
}

function isFilePathConstraint(term: string): boolean {
  const slashes = term.split("/").length - 1;
  if (slashes >= 2) return true;
  // Require a file extension (e.g. `lib/a.ts`) or leading dot-segment (`./foo`) so natural pairs like `ci/cd` or `a/b` stay soft.
  return term.startsWith(".") || /\.[a-z0-9]{1,8}$/i.test(term);
}

export function constraints(q: string) {
  const lower = q.toLowerCase();
  const rawIds = (identifierTerms(lower) ?? []).filter((t) => !isSoftTechnicalTerm(t));
  const keys = [...rawIds];
  for (const [term] of lower.matchAll(/[\w.-]+(?:\/[\w.-]+)+|\b[a-f0-9]{32,64}\b|\b\d{4}-\d{2}-\d{2}\b/g)) {
    if (term.includes("/") && !isFilePathConstraint(term)) continue;
    keys.push(term);
  }
  return [...new Set(keys)];
}

/**
 * Determine whether an omitted `ranked` flag should default to ranked retrieval
 * (FTS5/BM25 + Hybrid MLX when ready) rather than raw literal substring matching.
 *
 * Exact identifiers (A17, ZX-213, paths, hashes, dates) and short 1-2 word numbered literals
 * ("decision 1499") keep exact literal matching; natural language questions (including those
 * containing numbers or identifiers, e.g. "超过 30 天怎么处理？" or "What are the 3 rules?")
 * and multi-word natural language sentences automatically route to ranked search.
 */
const QUESTION_INTERROGATIVE =
  /[?？]|^(?:what|how|why|when|where|which|who|does|do|is|are|can|should)\b|(?:什么|怎么|如何|为什么|哪些|多少|是否|能否|[吗呢]$)/u;

export function isNaturalLanguageQuery(query: string, hasSemantic = false): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  // Natural language questions (including numbered/identifier questions like
  // "What are the 3 rules for A17?" or "超过 30 天怎么处理？") always route to ranked retrieval.
  if (QUESTION_INTERROGATIVE.test(q)) return true;
  if (constraints(q).length > 0) return false;
  const words = q.split(/\s+/u).filter(Boolean);
  const hasCjk = /\p{Script=Han}/u.test(q);
  // Strip softened technical terms (`v2`, `k8s`, `30s`, etc.) before checking bare numbered literals
  // so `"migrate k8s service to v2 with 30s timeout"` routes to ranked while `"decision 1499"` stays exact.
  const withoutSoftTech = words.filter((w) => !isSoftTechnicalTerm(w)).join(" ");
  if (/\d+/.test(withoutSoftTech) && (!hasCjk || (words.length <= 2 && [...q.replace(/\s+/g, "")].length <= 6))) {
    return false;
  }
  if (hasSemantic && [...q].length >= 2) return true;
  if (words.length >= 3) return true;
  if (hasCjk && [...q.replace(/\s+/g, "")].length >= 5) return true;
  return false;
}

// Automatic guidance is a disclosure. Require an exact code, a complete
// topic, or several independent content terms before ranking; a weak BM25
// hit remains available only on an explicit search.
export function relevant(query: string, topic: string, text: string, options?: { general?: boolean }) {
  const q = normalizeHanVariants(query).toLowerCase();
  const title = normalizeHanVariants(topic).toLowerCase();
  const body = normalizeHanVariants(text).toLowerCase();
  const keys = constraints(q);
  const topicKeys = constraints(title);
  if (topicKeys.length && !topicKeys.every((k) => identifierIndex(q, k) >= 0)) return false;
  if (keys.length) {
    if (keys.every((k) => identifierIndex(title, k) >= 0 || identifierIndex(body, k) >= 0)) return true;
    // Pure identifier queries (e.g. "A17" or "ZX-213") remain strict; multi-topic natural-language questions
    // that also mention an identifier (e.g. comparing rule A vs code B) fall through to multi-signal overlap.
    if (!options?.general && pureIdentifierQuery(q, keys)) return false;
  }
  const signals = new Set(
    tokenize(q).filter((t) => !stopWords.has(t) && (t.length > 3 || /^\p{Script=Han}{2}$/u.test(t) || /^\d{2,}$/.test(t))),
  );
  let matches = 0;
  for (const t of signals) {
    // v1.1.1-check: Match numeric signals on token boundaries so e.g. "10" / "00" never substring-match "1000".
    const hit = /^\d{2,}$/.test(t)
      ? identifierIndex(title, t) >= 0 || identifierIndex(body, t) >= 0
      : title.includes(t) || body.includes(t);
    if (hit) {
      if (++matches >= 2) return true;
    }
  }
  return false;
}

function pureIdentifierQuery(q: string, required: string[]) {
  if (!required.length) return false;
  const reqTokens = new Set(required.flatMap(tokenize));
  const qTokens = tokenize(q).filter((t) => !stopWords.has(t));
  return qTokens.length > 0 && qTokens.every((t) => reqTokens.has(t));
}

function shortExactLiteral(q: string, candidates: readonly { priority: number }[]) {
  if (!q || q.length > 16 || /\p{Script=Han}/u.test(q)) return false;
  if (q.split(/\s+/).filter(Boolean).length > 2) return false;
  return candidates.some((c) => c.priority >= 2);
}

/**
 * Core hybrid ranking engine supporting both synchronous channels (zero Promise overhead)
 * and asynchronous MLX Promise channels (completely outside SQLite write transactions).
 */
export function rankVisibleMaybeAsync<T>(
  documents: Iterable<SearchDocument<T>>,
  query: string,
  channels?: SemanticChannels,
  options?: { general?: boolean; index?: RetrievalIndex },
): RankResult<T> | Promise<RankResult<T>> {
  const q = normalizeHanVariants(query.trim()).toLowerCase();
  const required = options?.general ? [] : constraints(q);
  let length = 0,
    incomplete = false;
  const activeChannels = channels && !channels.unavailable ? channels : undefined;
  const pageSize = activeChannels ? (activeChannels.maxChars ?? limits.semanticPage) : limits.page;
  const candidates: {
    doc: SearchDocument<T>;
    body: string;
    chunkIdx: number;
    offset: number;
    priority: number;
    score: number;
    lexicalScore: number;
    vectorScore: number;
    rerankScore: number | undefined;
  }[] = [];
  const docBatches: { key: string; contentHash: string; pageSize: number; chunkTexts: string[] }[] = [];

  scan: for (const doc of documents) {
    length += doc.text.length + (doc.title?.length ?? 0);
    if (length > limits.characters) {
      incomplete = true;
      break;
    }
    const foldedTitle = normalizeHanVariants(doc.title ?? "");
    const foldedText = normalizeHanVariants(doc.text);
    const title = foldedTitle.toLowerCase();
    const lower = foldedText.toLowerCase();
    if (!required.every((key) => identifierIndex(lower, key) >= 0 || identifierIndex(title, key) >= 0)) continue;
    const hit = matchRange(foldedText, q, required.length > 0);
    const titleHit = !!q && !!matchRange(title, q, required.length > 0);
    const anchors = required.flatMap((key) => {
      const span = matchRange(foldedText, key, true);
      return span ? [span.start] : [];
    });
    const chunkTexts: string[] = [];
    let chunkIdx = 0;
    for (let i = 0; i < Math.max(1, doc.text.length); ) {
      if (candidates.length >= limits.chunks) {
        incomplete = true;
        break scan;
      }
      let end = Math.min(i + pageSize, doc.text.length);
      if (end < doc.text.length && /[\ud800-\udbff]/.test(doc.text[end - 1]!)) end--;
      const body = doc.text.slice(i, end);
      const exact = hit && hit.start >= i && hit.start < end;
      // The first exact term identifies the primary locator. A date on a
      // later page must not replace that offset after fusion.
      const anchor = anchors[0] !== undefined && anchors[0] >= i && anchors[0] < end ? anchors[0] : undefined;
      const priority = titleHit ? 3 : exact ? 2 : anchor !== undefined || (required.length && !anchors.length) ? 1 : 0;
      chunkTexts.push((doc.title ?? "") + "\n" + body);
      candidates.push({
        doc,
        body,
        chunkIdx,
        offset: exact ? hit.start : anchor ?? i,
        priority,
        score: 0,
        lexicalScore: 0,
        vectorScore: 0,
        rerankScore: undefined,
      });
      chunkIdx++;
      if (end === doc.text.length) break;
      i = end;
    }
    if (chunkTexts.length) {
      docBatches.push({
        key: doc.key,
        contentHash: hashText((doc.title ?? "") + "\0" + doc.text),
        pageSize,
        chunkTexts,
      });
    }
  }

  const distinct = [...new Set(tokenize(query))];
  const informative = distinct.filter((t) => !stopWords.has(t) && !/^\p{Script=Han}$/u.test(t));
  const wanted = (informative.length ? informative : distinct).slice(0, limits.terms);

  const { engine, chunkScores } = options?.index
    ? options.index.scoreAuthorized(docBatches, wanted)
    : scoreAuthorizedStateless(docBatches, wanted);
  const scores = candidates.map((c) => chunkScores.get(c.doc.key)?.[c.chunkIdx] ?? 0);
  scores.forEach((sc, idx) => {
    candidates[idx]!.lexicalScore = sc;
  });

  function fuse(channel: readonly number[]) {
    if (channel.length !== candidates.length || !channel.every(Number.isFinite)) throw Error("invalid_ranker_response");
    channel
      .map((score, idx) => ({ score, index: idx }))
      .filter((hit) => hit.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          candidates[a.index]!.doc.key.localeCompare(candidates[b.index]!.doc.key) ||
          a.index - b.index,
      )
      .forEach(({ index: idx }, rank) => {
        candidates[idx]!.score += 1 / (limits.rrf + rank + 1);
      });
  }
  fuse(scores);
  const weightedScore = (c: (typeof candidates)[number]) => c.score * (c.doc.weight ?? 1);
  const demotedTier = (c: (typeof candidates)[number]) => ((c.doc.weight ?? 1) < 0.8 ? 1 : 0);
  const byScore = (a: (typeof candidates)[number], b: (typeof candidates)[number]) =>
    demotedTier(a) - demotedTier(b) ||
    b.priority - a.priority ||
    weightedScore(b) - weightedScore(a) ||
    a.doc.key.localeCompare(b.doc.key);
  const texts = candidates.map((c) => (c.doc.title ?? "") + "\n" + c.body);

  const pureId = pureIdentifierQuery(q, required);
  const skipRerank = required.length > 0 || shortExactLiteral(q, candidates);
  let vectorsUsed = false;
  let rerankUsed = false;
  let rerankAllZeroAbstain = false;

  const selectDiverseTop = (limit: number, perDocCap: number) => {
    const sorted = candidates.map((row, idx) => ({ row, idx })).sort((a, b) => byScore(a.row, b.row));
    const counts = new Map<string, number>();
    const picked: typeof sorted = [];
    const overflow: typeof sorted = [];
    for (const item of sorted) {
      const k = item.row.doc.key;
      const n = counts.get(k) ?? 0;
      if (n < perDocCap) {
        counts.set(k, n + 1);
        picked.push(item);
        if (picked.length >= limit) break;
      } else {
        overflow.push(item);
      }
    }
    if (picked.length < limit) {
      for (const item of overflow) {
        picked.push(item);
        if (picked.length >= limit) break;
      }
    }
    return picked;
  };

  const finalize = (semantic?: SemanticStatus): RankResult<T> => {
    const seen = new Set<string>();
    const hits: RankHit<T>[] = candidates
      .sort(byScore)
      .filter(({ doc, priority, score, rerankScore }) => {
        if ((!priority && !score) || seen.has(doc.key)) return false;
        // Explicit all-zero cross-encoder abstain: drop non-priority candidates instead of returning unranked hits.
        if (rerankAllZeroAbstain && priority === 0) return false;
        // Drop shortlist candidates actively rejected by the cross-encoder reranker (<= 0 after floor)
        // when they have no exact/literal/identifier priority match.
        if (rerankUsed && rerankScore !== undefined && rerankScore <= 0 && priority === 0) return false;
        seen.add(doc.key);
        return true;
      })
      .map((c) => ({
        value: c.doc.value,
        key: c.doc.key,
        offset: c.offset,
        startByte: Buffer.byteLength(c.doc.text.slice(0, c.offset)),
        reason: c.priority === 3 ? "title" : c.priority === 2 ? "literal" : c.priority === 1 ? "identifier" : "ranked",
        score: c.score * (c.doc.weight ?? 1),
        priority: c.priority,
        demotedTier: demotedTier(c),
        lexicalScore: c.lexicalScore,
        vectorScore: c.vectorScore,
        ...(c.rerankScore !== undefined ? { rerankScore: c.rerankScore } : {}),
      }));
    return { engine, incomplete, hits, ...(semantic && { semantic }) };
  };

  if (!channels) return finalize(undefined);
  if (channels.unavailable) {
    return finalize({
      status: "unavailable",
      reason: channels.unavailable,
      revision: channels.revision,
      vectors: false,
      rerank: false,
      rerankStatus: "not_run",
    });
  }

  const runRerank = (): RankResult<T> | Promise<RankResult<T>> => {
    if (texts.length && channels.rerank && !skipRerank) {
      const rerankLimit = pageSize > 1000 ? limits.rerankLong : limits.rerank;
      const shortlist = selectDiverseTop(rerankLimit, limits.perDocRerank);
      const applyRerank = (reranked: readonly number[]) => {
        if (reranked.length !== shortlist.length || !reranked.every(Number.isFinite))
          throw Error("invalid_ranker_response");
        const channel = candidates.map(() => 0);
        shortlist.forEach(({ idx }, i) => {
          channel[idx] = reranked[i]!;
          candidates[idx]!.rerankScore = reranked[i]!;
        });
        const hasRerankSignal = reranked.some((s) => s > 0);
        let rerankStatus: SemanticStatus["rerankStatus"];
        if (hasRerankSignal) {
          fuse(channel);
          rerankUsed = true;
          rerankStatus = "applied";
        } else {
          rerankAllZeroAbstain = true;
          rerankStatus = "all_zero_abstain";
        }
        return finalize({
          status: pureId || (skipRerank && !vectorsUsed) ? "skipped_exact" : "applied",
          revision: channels.revision,
          vectors: vectorsUsed,
          rerank: rerankUsed,
          rerankStatus,
        });
      };
      try {
        const raw = channels.rerank(
          query,
          shortlist.map(({ idx }) => texts[idx]!),
        );
        if (isPromiseLike(raw)) {
          return raw.then(applyRerank).catch((error: unknown) => {
            if (!(error instanceof SemanticUnavailableError)) throw error;
            return finalize({
              status: "unavailable",
              reason: error.reason,
              revision: channels.revision,
              vectors: vectorsUsed,
              rerank: false,
              rerankStatus: "error_degraded",
            });
          });
        }
        return applyRerank(raw);
      } catch (error) {
        if (!(error instanceof SemanticUnavailableError)) throw error;
        return finalize({
          status: "unavailable",
          reason: error.reason,
          revision: channels.revision,
          vectors: vectorsUsed,
          rerank: false,
          rerankStatus: "error_degraded",
        });
      }
    }
    return finalize({
      status: pureId || (skipRerank && !vectorsUsed) ? "skipped_exact" : "applied",
      revision: channels.revision,
      vectors: vectorsUsed,
      rerank: rerankUsed,
      rerankStatus: "not_run",
    });
  };

  try {
    if (texts.length && channels.vectors && !pureId) {
      if (texts.length <= limits.vectorsMax) {
        const raw = channels.vectors(query, texts);
        const applyVec = (vecScores: readonly number[]) => {
          if (vecScores.length === candidates.length) {
            vecScores.forEach((sc, idx) => {
              candidates[idx]!.vectorScore = sc;
            });
          }
          fuse(vecScores);
          vectorsUsed = true;
          return runRerank();
        };
        if (isPromiseLike(raw)) {
          return raw.then(applyVec).catch((error: unknown) => {
            if (!(error instanceof SemanticUnavailableError)) throw error;
            return finalize({
              status: "unavailable",
              reason: error.reason,
              revision: channels.revision,
              vectors: vectorsUsed,
              rerank: false,
              rerankStatus: "error_degraded",
            });
          });
        }
        return applyVec(raw);
      } else {
        const vecList = selectDiverseTop(limits.vectorsMax, limits.perDocVectors);
        const raw = channels.vectors(
          query,
          vecList.map(({ idx }) => texts[idx]!),
        );
        const applyVec = (vecScores: readonly number[]) => {
          if (vecScores.length !== vecList.length || !vecScores.every(Number.isFinite))
            throw Error("invalid_ranker_response");
          const channel = candidates.map(() => 0);
          vecList.forEach(({ idx }, i) => {
            channel[idx] = vecScores[i]!;
            candidates[idx]!.vectorScore = vecScores[i]!;
          });
          fuse(channel);
          vectorsUsed = true;
          return runRerank();
        };
        if (isPromiseLike(raw)) {
          return raw.then(applyVec).catch((error: unknown) => {
            if (!(error instanceof SemanticUnavailableError)) throw error;
            return finalize({
              status: "unavailable",
              reason: error.reason,
              revision: channels.revision,
              vectors: vectorsUsed,
              rerank: false,
              rerankStatus: "error_degraded",
            });
          });
        }
        return applyVec(raw);
      }
    }
    return runRerank();
  } catch (error) {
    if (!(error instanceof SemanticUnavailableError)) throw error;
    return finalize({
      status: "unavailable",
      reason: error.reason,
      revision: channels.revision,
      vectors: vectorsUsed,
      rerank: false,
      rerankStatus: "error_degraded",
    });
  }
}

export function rankVisible<T>(
  documents: Iterable<SearchDocument<T>>,
  query: string,
  channels?: SemanticChannels,
  options?: { general?: boolean; index?: RetrievalIndex },
): RankResult<T> {
  const result = rankVisibleMaybeAsync(documents, query, channels, options);
  if (isPromiseLike(result)) {
    throw Error("async_semantic_channel_requires_rankVisibleMaybeAsync");
  }
  return result;
}
