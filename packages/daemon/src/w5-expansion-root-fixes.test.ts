import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownerKeyPath } from "./identity.js";
import { SSE_HEARTBEAT_INTERVAL_MS } from "./server-sse.js";
import { startServer } from "./server.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WEB_SRC = join(REPO_ROOT, "apps/web/src");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walkCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out;
}

describe("Keelbay Wave 5 Expansion Root-Fix Closure (rev=8)", () => {
  it("P1 web-check: apps/web recursive CSS & viewer typography contain 0 hardcoded px font-size, 0 px font shorthands, and 0 px line-height", () => {
    const cssFiles = walkCssFiles(WEB_SRC);
    expect(cssFiles.length).toBeGreaterThanOrEqual(25);

    const pxFontViolations: string[] = [];
    const pxLineHeightViolations: string[] = [];
    let remFontCount = 0;

    for (const fullPath of cssFiles) {
      const file = fullPath.slice(WEB_SRC.length + 1);
      const content = readFileSync(fullPath, "utf8");
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        if (/font-size\s*:\s*[^;}{]*\d+(?:\.\d+)?px\b/.test(line)) {
          pxFontViolations.push(`${file}:${idx + 1}: ${line.trim()}`);
        }
        if (/\bfont\s*:\s*[^;}{]*\d+(?:\.\d+)?px\b/.test(line)) {
          pxFontViolations.push(`${file}:${idx + 1}: ${line.trim()}`);
        }
        if (/line-height\s*:\s*\d+(?:\.\d+)?px\b/.test(line)) {
          pxLineHeightViolations.push(`${file}:${idx + 1}: ${line.trim()}`);
        }
        for (const _ of line.matchAll(/(?:font-size|\bfont)\s*:\s*[^;}{]*rem\b/g)) {
          remFontCount += 1;
        }
      });
    }

    expect(pxFontViolations).toEqual([]);
    expect(pxLineHeightViolations).toEqual([]);
    expect(remFontCount).toBeGreaterThanOrEqual(500);

    // Inline viewer font sizes must also use rem rather than px.
    const viewerData = readFileSync(join(WEB_SRC, "viewer/data.ts"), "utf8");
    const viewerDiagram = readFileSync(join(WEB_SRC, "viewer/diagram.ts"), "utf8");
    expect(viewerData).not.toMatch(/fontSize\s*:\s*["']\d+px["']/);
    expect(viewerDiagram).not.toMatch(/fontSize\s*:\s*["']\d+px["']/);
    expect(viewerData).toContain('fontSize: "0.75rem"');
    expect(viewerDiagram).toContain('fontSize: "0.875rem"');
  });

  it("P2 web-check: server-sse emits 3s named heartbeat events and api.ts 7.5s watchdog detects silent blackholes cleanly", async () => {
    const apiMod = (await import(join(WEB_SRC, "api.ts"))) as {
      HEARTBEAT_TIMEOUT_MS: number;
      openEventStream: (
        since: number,
        onEvent: (event: unknown) => void,
        onState: (open: boolean, reason?: string) => void,
        onProgress?: unknown,
        options?: { heartbeatTimeoutMs?: number; EventSourceCtor?: unknown },
      ) => () => void;
    };
    const { HEARTBEAT_TIMEOUT_MS, openEventStream } = apiMod;
    expect(SSE_HEARTBEAT_INTERVAL_MS).toBe(3_000);
    expect(HEARTBEAT_TIMEOUT_MS).toBe(7_500);

    // 1) Real HTTP SSE stream emits named `event: heartbeat\ndata: {}\n\n` frames on interval.
    const root = mkdtempSync(join(tmpdir(), "keelbay-w5-sse-hb-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [], sseHeartbeatIntervalMs: 80 });
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const ac = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${started.port}/api/events/stream?since=0`, {
        headers: { Authorization: `Bearer ${ownerKey}` },
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let heartbeatCount = 0;
      const deadline = Date.now() + 1500;
      while (heartbeatCount < 2 && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        heartbeatCount = (buf.match(/event: heartbeat\ndata: \{\}\n\n/g) ?? []).length;
      }
      ac.abort();
      await reader.cancel().catch(() => {});
      expect(heartbeatCount).toBeGreaterThanOrEqual(2);
    } finally {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
      started.runtime.modules.close();
      started.runtime.store.close();
    }

    // 2) Client `openEventStream` sliding watchdog resets on `heartbeat` and closes dead silent sockets after timeout.
    class FakeEventSource {
      static instances: FakeEventSource[] = [];
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      closed = false;
      private listeners = new Map<string, Array<(ev: Event) => void>>();
      constructor(public readonly url: string) {
        FakeEventSource.instances.push(this);
      }
      addEventListener(type: string, fn: (ev: Event) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, data = "{}") {
        for (const fn of this.listeners.get(type) ?? []) fn({ data } as MessageEvent);
      }
      close() {
        this.closed = true;
      }
    }

    const states: Array<{ open: boolean; reason?: string }> = [];
    const close = openEventStream(
      0,
      () => {},
      (open, reason) => states.push({ open, reason }),
      undefined,
      { heartbeatTimeoutMs: 70, EventSourceCtor: FakeEventSource as unknown as typeof EventSource },
    );
    const es = FakeEventSource.instances.at(-1)!;
    es.onopen?.();
    // Heartbeats keep the stream alive past the 70ms timeout window.
    await new Promise((r) => setTimeout(r, 40));
    es.emit("heartbeat");
    await new Promise((r) => setTimeout(r, 40));
    es.emit("heartbeat");
    expect(es.closed).toBe(false);
    expect(states).toEqual([{ open: true, reason: undefined }]);

    // Silent blackhole > 70ms triggers automatic close + `heartbeat_timeout` callback once!
    await new Promise((r) => setTimeout(r, 110));
    expect(es.closed).toBe(true);
    expect(states).toEqual([
      { open: true, reason: undefined },
      { open: false, reason: "heartbeat_timeout" },
    ]);
    // Subsequent error on already-closed socket must not double-fire.
    es.onerror?.();
    expect(states).toHaveLength(2);
    close();

    // 3) Verify `data.ts` registers removable `offline`/`online` lifecycle with hard `owner_required` lock guard.
    const dataSrc = readFileSync(join(WEB_SRC, "data.ts"), "utf8");
    expect(dataSrc).toContain("export function bindNetworkLifecycle");
    expect(dataSrc).toContain("export function unbindNetworkLifecycle");
    expect(dataSrc).toContain('target.addEventListener("offline", handleWindowOffline)');
    expect(dataSrc).toContain('target.addEventListener("online", handleWindowOnline)');
    expect(dataSrc).toContain('boundNetworkTarget.removeEventListener("offline", handleWindowOffline)');
    expect(dataSrc).toContain('boundNetworkTarget.removeEventListener("online", handleWindowOnline)');
    expect(dataSrc).toContain("if (isOwnerLockActive()) return;");
    expect(dataSrc).toContain('offlineReason === "owner_required"');
  });

  it("P2 web-check: #inspector connection badge binds to renderConnection single source of truth", () => {
    const inspectorSrc = readFileSync(join(WEB_SRC, "inspector.ts"), "utf8");
    const renderSrc = readFileSync(join(WEB_SRC, "render.ts"), "utf8");
    const keelbayCss = readFileSync(join(WEB_SRC, "keelbay.css"), "utf8");

    expect(inspectorSrc).toContain("connectionStatusDescriptor()");
    expect(inspectorSrc).toContain("data-inspector-conn");
    expect(inspectorSrc).toContain("data-inspector-conn-label");
    expect(inspectorSrc).not.toContain('<span class="live-tag"><i class="live-dot"></i>${tr("Live")}</span>');
    expect(renderSrc).toContain("export function connectionStatusDescriptor()");
    expect(renderSrc).toContain('document.querySelectorAll<HTMLElement>("[data-inspector-conn]")');
    expect(keelbayCss).toContain(".live-dot.offline");
    expect(keelbayCss).toContain(".live-dot.syncing");
    expect(keelbayCss).toContain(".live-tag.offline");
  });

  it("P3 ux-check: localizeErrorMessage prevents raw English/snake_case leaks in ZH while preserving EN, and covers all 8 toast sites", async () => {
    const { localizeErrorMessage } = (await import(join(WEB_SRC, "error-messages.ts"))) as {
      localizeErrorMessage: (error: unknown, lang?: "zh-CN" | "en") => string;
    };
    const zhCases: Array<[unknown, RegExp]> = [
      [new Error("reassignment_changed"), /步骤或接收成员已变化/],
      [new Error("external_reader_present"), /外部只读读者/],
      [new Error("model_not_authorized"), /模型未获授权/],
      [new Error("room_audience_changed"), /房间成员或可见范围已变化/],
      [new Error("patch_manifest_mismatch"), /补丁清单校验未通过/],
      [new TypeError("Failed to fetch"), /连接暂时中断/],
      [new Error("HTTP 403: purpose_denied"), /无权执行此操作/],
      [new Error("unexpected_backend_error_xyz"), /^[\u4e00-\u9fff，。！？；：·\s]+$/],
      [new Error("Unhandled English runtime error from library"), /^[\u4e00-\u9fff，。！？；：·\s]+$/],
    ];
    for (const [err, pattern] of zhCases) {
      const out = localizeErrorMessage(err, "zh-CN");
      expect(out).toMatch(pattern);
      expect(out).not.toMatch(/\b[a-z]{3,}_[a-z0-9_]+\b/);
      expect(out).not.toMatch(/Failed to fetch|Unhandled English/i);
    }

    // Already-localized Chinese message stays intact.
    expect(localizeErrorMessage(new Error("配对码无效或已过期"), "zh-CN")).toBe("配对码无效或已过期");

    // English preserves readable English and humanizes snake_case codes.
    expect(localizeErrorMessage(new Error("external_reader_present"), "en")).toContain("external reader");
    expect(localizeErrorMessage(new Error("Custom English message"), "en")).toBe("Custom English message");

    // All 8 previously raw `toast(error.message, "error")` sites now route through `localizeErrorMessage`.
    for (const file of ["data.ts", "main.ts", "dialogs.ts", "actions.ts", "workbench-delivery.ts"]) {
      const src = readFileSync(join(WEB_SRC, file), "utf8");
      expect(src).toContain("localizeErrorMessage(");
      expect(src).not.toMatch(/toast\((?:err|error) instanceof Error \? (?:err|error)\.message : String\((?:err|error)\), "error"\)/);
    }
  });

  it("P3 ux-check: @alias handles isolate LTR and composer/dialog textareas support dir=auto + unicode-bidi plaintext", () => {
    const proseSrc = readFileSync(join(WEB_SRC, "viewer/prose.ts"), "utf8");
    const stageCss = readFileSync(join(WEB_SRC, "stage.css"), "utf8");
    const chatSrc = readFileSync(join(WEB_SRC, "chat.ts"), "utf8");
    const formatSrc = readFileSync(join(WEB_SRC, "format.ts"), "utf8");
    const indexHtml = readFileSync(join(REPO_ROOT, "apps/web/index.html"), "utf8");
    const protoCss = readFileSync(join(WEB_SRC, "prototype.css"), "utf8");

    expect(proseSrc).toContain('button.dir = "ltr"');
    expect(stageCss).toMatch(/\.mention-chip\s*\{[^}]*direction:\s*ltr;[^}]*unicode-bidi:\s*isolate;/s);
    expect(formatSrc).toContain("export function senderNameHtml(");
    expect(formatSrc).toContain('class="handle-token" dir="ltr"');
    expect(chatSrc).toContain("senderNameHtml(d.recipient)");
    expect(chatSrc).toContain("senderNameHtml(item.sender)");
    expect(indexHtml).toMatch(/id="messageInput"[^>]*dir="auto"/s);
    expect(indexHtml).toMatch(/id="rulesEditor"[^>]*dir="auto"/);
    expect(indexHtml).toMatch(/id="confirmTextarea"[^>]*dir="auto"/);
    expect(indexHtml).toMatch(/id="editBody"[^>]*dir="auto"/);
    expect(protoCss).toMatch(/textarea\s*\{\s*unicode-bidi:\s*plaintext;\s*\}/);
  });
});
