import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WEB_SRC = join(REPO_ROOT, "apps/web/src");

const CJK_RE = /[\u4e00-\u9fff]/;
const SNAKE_TOKEN_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/i;

type ErrorMessagesModule = {
  CODE_MESSAGES: Readonly<Record<string, { readonly zh: string; readonly en: string }>>;
  localizeErrorMessage: (error: unknown, lang?: "zh-CN" | "en") => string;
};

type ApiWatchdogModule = {
  HEARTBEAT_TIMEOUT_MS: number;
  openEventStream: (
    since: number,
    onEvent: (event: unknown) => void,
    onState: (open: boolean, reason?: "error" | "heartbeat_timeout") => void,
    onProgress?: unknown,
    options?: { heartbeatTimeoutMs?: number; EventSourceCtor?: typeof EventSource },
  ) => () => void;
};

/**
 * Deterministic virtual-clock harness (promoted from Wave 6 `dogfood-df02.patch`)
 * testing `openEventStream` 7.5s silence timeout, heartbeat/bus resets, and clean close disposal.
 */
function withMockStream(
  apiMod: ApiWatchdogModule,
  verify: (ctx: {
    advance: (ms: number) => void;
    close: () => void;
    events: unknown[];
    source: {
      closeCalls: number;
      onopen: (() => void) | null;
      onerror: (() => void) | null;
      emit: (type: string, data?: string) => void;
    };
    states: Array<[boolean, string | undefined]>;
    timers: Map<number, unknown>;
  }) => void,
  options?: { heartbeatTimeoutMs?: number },
) {
  const originalEventSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<number, { dueAt: number; callback: (...args: unknown[]) => void; args: unknown[] }>();
  const states: Array<[boolean, string | undefined]> = [];
  const events: unknown[] = [];
  let now = 0;
  let nextTimerId = 0;
  let source!: MockEventSource;

  class MockEventSource {
    listeners = new Map<string, Array<(ev: { data?: string }) => void>>();
    closeCalls = 0;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((ev: { data?: string }) => void) | null = null;

    constructor() {
      source = this;
    }

    addEventListener(type: string, listener: (ev: { data?: string }) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    emit(type: string, data?: string) {
      for (const listener of this.listeners.get(type) ?? []) listener({ data });
    }

    close() {
      this.closeCalls += 1;
    }
  }

  function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      let next: [number, { dueAt: number; callback: (...args: unknown[]) => void; args: unknown[] }] | undefined;
      for (const entry of timers) {
        if (entry[1].dueAt <= end && (!next || entry[1].dueAt < next[1].dueAt)) {
          next = entry;
        }
      }
      if (!next) break;
      const [id, { dueAt, callback, args }] = next;
      now = dueAt;
      timers.delete(id);
      callback(...args);
    }
    now = end;
  }

  try {
    Object.defineProperty(globalThis, "EventSource", {
      configurable: true,
      writable: true,
      value: MockEventSource,
    });
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      const id = ++nextTimerId;
      timers.set(id, { dueAt: now + Number(delay), callback, args });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;

    const close = apiMod.openEventStream(
      0,
      (event) => events.push(event),
      (open, reason) => states.push([open, reason]),
      undefined,
      options,
    );
    verify({ advance, close, events, source, states, timers });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    if (originalEventSource) {
      Object.defineProperty(globalThis, "EventSource", originalEventSource);
    } else {
      delete (globalThis as { EventSource?: unknown }).EventSource;
    }
  }
}

describe("Keelbay Wave 6 Dogfood Root-Fix Closure (W6-DEFECT-01 · rev=9)", () => {
  it("CODE_MESSAGES enforces 100% bilingual parity with zero snake_case leaks and covers all previously missing + user-reachable daemon codes", async () => {
    const { CODE_MESSAGES, localizeErrorMessage } = (await import(join(WEB_SRC, "error-messages.ts"))) as ErrorMessagesModule;

    const keys = Object.keys(CODE_MESSAGES);
    expect(keys.length).toBeGreaterThanOrEqual(150);

    // Every entry must have non-empty Chinese (with CJK) and non-empty English, with zero leaked snake_case tokens.
    for (const key of keys) {
      const entry = CODE_MESSAGES[key]!;
      expect(entry.zh.trim().length, `${key}.zh empty`).toBeGreaterThan(0);
      expect(entry.en.trim().length, `${key}.en empty`).toBeGreaterThan(0);
      expect(entry.zh, `${key}.zh missing CJK`).toMatch(CJK_RE);
      expect(entry.zh, `${key}.zh leaks snake_case`).not.toMatch(SNAKE_TOKEN_RE);
      expect(entry.en, `${key}.en leaks snake_case`).not.toMatch(SNAKE_TOKEN_RE);
      expect(localizeErrorMessage(key, "zh-CN")).toBe(entry.zh);
      expect(localizeErrorMessage(key, "en")).toBe(entry.en);
    }

    // Explicitly verify the 11 codes previously missing in EN + W6 original_not_read + all audit-cited user-reachable codes.
    const requiredCodes = [
      // 11 previously missing in EN_CODE_MESSAGES
      "independent_reviewer_required",
      "input_review_required",
      "local_origin_required",
      "local_owner_required",
      "offline_write_blocked",
      "publication_too_large",
      "publication_unavailable",
      "review_downgrade",
      "symlink_escape",
      "upload_unavailable",
      "worktree_outside_root",
      // W6 live encounter & audit-cited daemon codes
      "original_not_read",
      "work_revoked",
      "work_unavailable",
      "local_file_unavailable",
      "digest_mismatch",
      "source_revoked",
      "grant_denied",
      "input_changed",
      "uncertain_submission",
      "downgrade_fenced",
      "release_approval_required",
      "attempt_limit_reached",
      "submission_selection_stale",
      "capability_disabled",
      "not_active_member",
      "memory_revival_blocked",
      "owner_acceptance_required",
      "stale_selection_read_work_get",
    ];
    for (const code of requiredCodes) {
      expect(CODE_MESSAGES[code], `Missing required code: ${code}`).toBeDefined();
      const zh = localizeErrorMessage(code, "zh-CN");
      const en = localizeErrorMessage(code, "en");
      expect(zh).toBe(CODE_MESSAGES[code]!.zh);
      expect(en).toBe(CODE_MESSAGES[code]!.en);
      expect(zh).not.toMatch(SNAKE_TOKEN_RE);
      expect(en).not.toMatch(SNAKE_TOKEN_RE);
    }

    // Real W6 formatted error: `original_not_read: output:<uuid>/audit_report`
    expect(localizeErrorMessage("original_not_read: output:be1735fc-8d15-458c-9dca-3c04c254b900/audit_report", "zh-CN"))
      .toBe(CODE_MESSAGES.original_not_read!.zh);
    expect(localizeErrorMessage("original_not_read: output:be1735fc-8d15-458c-9dca-3c04c254b900/audit_report", "en"))
      .toBe(CODE_MESSAGES.original_not_read!.en);
  });

  it("strips colon-, space-, and bare HTTP prefixes BEFORE empty/3-digit status fallback (blocks empty toast for 'HTTP 500:' and bare '502')", async () => {
    const { CODE_MESSAGES, localizeErrorMessage } = (await import(join(WEB_SRC, "error-messages.ts"))) as ErrorMessagesModule;

    // Empty / whitespace inputs -> clean non-empty fallback
    for (const input of ["", "   ", null, undefined]) {
      expect(localizeErrorMessage(input, "zh-CN")).toBe("操作未能完成，请稍后重试。");
      expect(localizeErrorMessage(input, "en")).toBe("Action failed. Please try again.");
    }

    // Bare HTTP prefixes & bare 3-digit status codes (e.g. api.ts:381 non-JSON 502) -> never empty, never raw digits
    for (const input of ["HTTP 500:", "HTTP 500", "HTTP 502:   ", "HTTP 503 ", "502", "503", "404", new Error("502")]) {
      const zh = localizeErrorMessage(input, "zh-CN");
      const en = localizeErrorMessage(input, "en");
      expect(zh.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(zh).toBe("操作未能完成，请刷新后重试。");
      expect(en).toBe("Action failed. Refresh and try again.");
    }

    // Colon-delimited & space-delimited HTTP prefixes with known codes map symmetrically in both locales
    for (const input of ["HTTP 404: not_found", "HTTP 404 not_found", "http 404   not_found"]) {
      expect(localizeErrorMessage(input, "zh-CN")).toBe(CODE_MESSAGES.not_found!.zh);
      expect(localizeErrorMessage(input, "en")).toBe(CODE_MESSAGES.not_found!.en);
    }
    expect(localizeErrorMessage("HTTP 401: owner_required", "zh-CN")).toBe(CODE_MESSAGES.owner_required!.zh);
    expect(localizeErrorMessage("HTTP 401: owner_required", "en")).toBe(CODE_MESSAGES.owner_required!.en);
    expect(localizeErrorMessage("HTTP 403 purpose_denied", "zh-CN")).toBe(CODE_MESSAGES.purpose_denied!.zh);
    expect(localizeErrorMessage("HTTP 403 purpose_denied", "en")).toBe(CODE_MESSAGES.purpose_denied!.en);

    // Colon-delimited HTTP prefix with clean English sentence preserves readable English, falls back cleanly in zh-CN
    expect(localizeErrorMessage("HTTP 500: Unexpected server response.", "en")).toBe("Unexpected server response.");
    expect(localizeErrorMessage("HTTP 500: Unexpected server response.", "zh-CN")).toBe("操作未能完成，请刷新后重试。");
  });

  it("localizes network/abort errors in BOTH zh-CN and en, and blocks 1–2 letter and long snake_case leaks in BOTH locales", async () => {
    const { localizeErrorMessage } = (await import(join(WEB_SRC, "error-messages.ts"))) as ErrorMessagesModule;

    // Network/abort runtime errors map to friendly copy in BOTH locales (never raw Failed to fetch / ERR_INTERNET_DISCONNECTED)
    for (const input of [
      "Failed to fetch",
      "ERR_INTERNET_DISCONNECTED",
      "ERR_CONNECTION_REFUSED",
      new Error("AbortError"),
      new TypeError("NetworkError when attempting to fetch resource."),
      "Load failed",
    ]) {
      expect(localizeErrorMessage(input, "zh-CN")).toBe("本地服务连接暂时中断，请稍后重试。");
      expect(localizeErrorMessage(input, "en")).toBe("Connection to the local service was interrupted. Please try again.");
    }

    // 1–2 letter prefix snake_case (`db_error`, `id_mismatch`, `wt_busy`, `io_error`, `a_b`) and mixed sentences are blocked in BOTH locales
    const leakyInputs = [
      "db_error",
      "id_mismatch",
      "wt_busy",
      "io_error",
      "a_b",
      "保存失败: db_error",
      "保存失败: id_mismatch",
      "保存失败: wt_busy",
      "保存失败: io_error",
      "保存失败: stale_token_leak",
      "Failed due to unmapped_internal_code",
      "HTTP 500 unmapped_backend_code",
    ];
    for (const input of leakyInputs) {
      const zh = localizeErrorMessage(input, "zh-CN");
      const en = localizeErrorMessage(input, "en");
      expect(zh, `zh leaked on ${input}`).toBe("操作未能完成，请刷新后重试。");
      expect(en, `en leaked on ${input}`).toBe("Action failed. Refresh and try again.");
      expect(zh).not.toMatch(SNAKE_TOKEN_RE);
      expect(en).not.toMatch(SNAKE_TOKEN_RE);
    }

    // Clean human-readable messages still pass through untouched in their respective locale
    expect(localizeErrorMessage("自定义中文提示", "zh-CN")).toBe("自定义中文提示");
    expect(localizeErrorMessage("  Please select another session.  ", "en")).toBe("Please select another session.");

    // Prototype keys (`constructor`, `toString`, `__proto__`) must NEVER match Object.prototype properties or return undefined
    for (const protoInput of ["constructor", "toString", "toString: detail", "__proto__", "valueOf"]) {
      const zh = localizeErrorMessage(protoInput, "zh-CN");
      const en = localizeErrorMessage(protoInput, "en");
      expect(typeof zh, `zh type on ${protoInput}`).toBe("string");
      expect(typeof en, `en type on ${protoInput}`).toBe("string");
      expect(zh.length, `zh empty on ${protoInput}`).toBeGreaterThan(0);
      expect(en.length, `en empty on ${protoInput}`).toBeGreaterThan(0);
      expect(zh).toBe("操作未能完成，请刷新后重试。");
      expect(zh).not.toMatch(SNAKE_TOKEN_RE);
      expect(en).not.toMatch(SNAKE_TOKEN_RE);
    }

    // Single-word codes (`cancelled`, `unavailable`) map on exact match & `code: detail`, while preserving full English sentences
    expect(localizeErrorMessage("cancelled", "en")).toBe("This work was cancelled.");
    expect(localizeErrorMessage("cancelled: user requested stop", "en")).toBe("This work was cancelled.");
    expect(localizeErrorMessage("cancelled: user requested stop", "zh-CN")).toBe("该工作已取消，无法继续提交。");
    expect(localizeErrorMessage("Cancelled by user during export", "en")).toBe("Cancelled by user during export");
    expect(localizeErrorMessage("unavailable", "en")).toBe("This resource is currently unavailable.");
    expect(localizeErrorMessage("unavailable: backend offline", "en")).toBe("This resource is currently unavailable.");
    expect(localizeErrorMessage("unavailable: backend offline", "zh-CN")).toBe("目标资源当前不可访问。");
    expect(localizeErrorMessage("Unavailable in offline mode", "en")).toBe("Unavailable in offline mode");
  });

  it("deterministic virtual-clock SSE watchdog closes once at 7500ms, resets on heartbeat/bus, and disposes timers on close (from dogfood-df02.patch)", async () => {
    const apiMod = (await import(join(WEB_SRC, "api.ts"))) as ApiWatchdogModule;
    expect(apiMod.HEARTBEAT_TIMEOUT_MS).toBe(7_500);

    // 1) Default 7500ms silence deadline fires [false, 'heartbeat_timeout'] and closes exactly once
    withMockStream(apiMod, ({ advance, source, states, timers }) => {
      source.onopen?.();
      expect(states).toEqual([[true, undefined]]);
      expect(timers.size).toBe(1);

      advance(apiMod.HEARTBEAT_TIMEOUT_MS - 1);
      expect(states).toEqual([[true, undefined]]);
      expect(source.closeCalls).toBe(0);

      advance(1);
      expect(states).toEqual([
        [true, undefined],
        [false, "heartbeat_timeout"],
      ]);
      expect(source.closeCalls).toBe(1);
      expect(timers.size).toBe(0);

      advance(2 * apiMod.HEARTBEAT_TIMEOUT_MS);
      expect(states).toHaveLength(2);
      expect(source.closeCalls).toBe(1);
      expect(timers.size).toBe(0);
    });

    // 2) 80ms custom timeout fires once and ignores subsequent onerror after close
    withMockStream(
      apiMod,
      ({ advance, source, states, timers }) => {
        advance(79);
        expect(states).toEqual([]);
        expect(source.closeCalls).toBe(0);

        advance(1);
        expect(states).toEqual([[false, "heartbeat_timeout"]]);
        expect(source.closeCalls).toBe(1);

        source.onerror?.();
        advance(160);
        expect(states).toEqual([[false, "heartbeat_timeout"]]);
        expect(source.closeCalls).toBe(1);
        expect(timers.size).toBe(0);
      },
      { heartbeatTimeoutMs: 80 },
    );

    // 3) Named heartbeat event replaces pending deadline with a full 7500ms silence window
    withMockStream(apiMod, ({ advance, source, states, timers }) => {
      advance(apiMod.HEARTBEAT_TIMEOUT_MS - 1);
      source.emit("heartbeat");
      expect(timers.size).toBe(1);

      advance(1);
      expect(states).toEqual([]);
      expect(source.closeCalls).toBe(0);

      advance(apiMod.HEARTBEAT_TIMEOUT_MS - 2);
      expect(states).toEqual([]);
      expect(source.closeCalls).toBe(0);

      advance(1);
      expect(states).toEqual([[false, "heartbeat_timeout"]]);
      expect(source.closeCalls).toBe(1);
      expect(timers.size).toBe(0);
    });

    // 4) Named bus event resets watchdog and close() disposes pending timers with zero post-close callbacks
    withMockStream(
      apiMod,
      ({ advance, close, events, source, states, timers }) => {
        const event = { seq: 1, type: "test" };
        advance(40);
        source.emit("bus", JSON.stringify(event));
        expect(events).toEqual([event]);
        expect(timers.size).toBe(1);

        advance(40);
        expect(states).toEqual([]);
        expect(source.closeCalls).toBe(0);
        expect(timers.size).toBe(1);

        close();
        expect(source.closeCalls).toBe(1);
        expect(timers.size).toBe(0);

        source.emit("heartbeat");
        source.emit("bus", JSON.stringify(event));
        source.onopen?.();
        source.onerror?.();
        advance(2 * apiMod.HEARTBEAT_TIMEOUT_MS);
        expect(events).toEqual([event]);
        expect(states).toEqual([]);
        expect(source.closeCalls).toBe(1);
        expect(timers.size).toBe(0);
      },
      { heartbeatTimeoutMs: 80 },
    );
  });
});
