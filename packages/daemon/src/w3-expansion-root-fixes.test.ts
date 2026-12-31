import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION, SchemaVersionMismatchError } from "@keelbay/core/node";
import { createRuntime, seedDemoRoom } from "./runtime.js";
import { inspectVault } from "./vault.js";
import {
  isPidAlive,
  readProcessIdentity,
  reapManagedTargets,
  registerWatchdogTarget,
  spawnIndependentWatchdog,
  stopIndependentWatchdog,
  verifyWatchdogHeartbeat,
} from "../../../scripts/verification/watchdog-reap.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

describe("Keelbay Wave 3 Expansion Root-Fix Closure (rev=7 R2)", () => {
  it("P1 a11y-check-NO-SCHEMA-VERSION-DOWNGRADE-GUARD & P2 KEELBAY-V7-Q-P2-01: createRuntime and inspectVault fail closed with zero-byte mutation on future schema DBs", async () => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-w3-schema-rt-"));
    tempDirs.push(root);
    const home = join(root, "home");

    // 1) Normal bootstrap stamps PRAGMA user_version=1 and meta.schema_version='1'.
    const rt = createRuntime({ home, native: () => [], hydrate: true });
    await seedDemoRoom(rt);
    const dbPath = rt.paths.db;
    rt.modules.close();
    rt.store.close();

    {
      const probe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect((probe.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
          CURRENT_SCHEMA_VERSION,
        );
        expect(
          (probe.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
        ).toBe(String(CURRENT_SCHEMA_VERSION));
      } finally {
        probe.close();
      }
    }

    // 2) Future-schema DB stamped (999, '999') on a clean copy (read-only 0444) + live artifact in vault.
    const futureHome = join(root, "future-home");
    const futureRtSeed = createRuntime({ home: futureHome, native: () => [], hydrate: true });
    const futurePaths = futureRtSeed.paths;
    const futureDb = futurePaths.db;
    futureRtSeed.modules.close();
    futureRtSeed.store.close();
    rmSync(futureDb + ".writer", { force: true });

    // Place a valid hash-named artifact in vault artifacts dir to verify inspectVault NEVER scans/deletes it on future schema.
    mkdirSync(futurePaths.artifacts, { recursive: true });
    const artifactBytes = Buffer.from("future-v2-live-artifact-payload", "utf8");
    const artifactName = "h" + createHash("sha256").update(artifactBytes).digest("hex");
    const artifactPath = join(futurePaths.artifacts, artifactName);
    writeFileSync(artifactPath, artifactBytes);

    {
      const mut = new DatabaseSync(futureDb);
      mut.exec("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '999'); PRAGMA user_version = 999;");
      mut.close();
    }
    chmodSync(futureDb, 0o444);
    const shaBefore = createHash("sha256").update(readFileSync(futureDb)).digest("hex");
    try {
      // 2a) createRuntime fails closed without mutating DB or creating .writer.
      let caughtRuntime: unknown;
      try {
        createRuntime({ home: futureHome, native: () => [], hydrate: true });
      } catch (err) {
        caughtRuntime = err;
      }
      expect(caughtRuntime).toBeInstanceOf(SchemaVersionMismatchError);
      expect((caughtRuntime as Error).message).toContain("user_version=999");
      expect((caughtRuntime as Error).message).toContain('meta.schema_version="999"');
      expect(createHash("sha256").update(readFileSync(futureDb)).digest("hex")).toBe(shaBefore);
      expect(existsSync(futureDb + ".writer")).toBe(false);

      // 2b) inspectVault (KEELBAY-V7-Q-P2-01) also fails closed before acquiring WriterLease or touching artifacts.
      let caughtVault: unknown;
      try {
        inspectVault(futurePaths);
      } catch (err) {
        caughtVault = err;
      }
      expect(caughtVault).toBeInstanceOf(SchemaVersionMismatchError);
      expect((caughtVault as Error).message).toContain("user_version=999");
      expect(createHash("sha256").update(readFileSync(futureDb)).digest("hex")).toBe(shaBefore);
      expect(existsSync(futureDb + ".writer")).toBe(false);
      expect(existsSync(artifactPath)).toBe(true);
      expect(readFileSync(artifactPath)).toEqual(artifactBytes);
    } finally {
      chmodSync(futureDb, 0o644);
    }
  });

  it("P2 a11y-check-A11Y-ICON-CLOSE-NO-ARIA-LABEL & ux-check RTL sweep: enforces accessible icon buttons, localized preview controls, and complete RTL @handle isolation", () => {
    const webRoot = join(REPO_ROOT, "apps/web");
    const scanFiles = [
      join(webRoot, "index.html"),
      ...walkFiles(join(webRoot, "src")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")),
    ];

    // 1) Zero symbol-only `<button>` elements (`×`, `✕`, `‹`, `›`, `＋`, `↻`, `☰`, etc.) may omit `aria-label`.
    const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
    const missingIconLabels: string[] = [];
    for (const file of scanFiles) {
      const src = readFileSync(file, "utf8");
      let m: RegExpExecArray | null;
      while ((m = btnRe.exec(src))) {
        const attrs = m[1] ?? "";
        const body = (m[2] ?? "").replace(/\s+/g, " ").trim();
        const stripped = body.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").trim();
        const isSymbolOnly = stripped.length > 0 && /^[×✕‹›↗＋+↻☰▾▴↓↑←→·•\-—…!?*#]+$/.test(stripped);
        const hasAriaLabel = /aria-label\s*=|aria-labelledby\s*=/.test(attrs);
        if (isSymbolOnly && !hasAriaLabel) {
          const line = src.slice(0, m.index).split("\n").length;
          missingIconLabels.push(`${relative(REPO_ROOT, file)}:${line} (${stripped})`);
        }
      }
    }
    expect(missingIconLabels).toEqual([]);

    // 2) workbench-reader.ts explicitly sets localized aria-label on `[data-aside-reset-anchor]`,
    //    `Close preview` close button, and `#queryRecipient` select — and syncs them on language change.
    const readerTs = readFileSync(join(webRoot, "src/workbench-reader.ts"), "utf8");
    expect(readerTs).toContain('aria-label="${h(tr("Close preview"))}"');
    expect(readerTs).toContain('aria-label="${h(tr("Preview recipient"))}"');
    expect(readerTs).toContain('qClose.setAttribute("aria-label", tr("Close preview"))');
    expect(readerTs).toContain('qRecipient.setAttribute("aria-label", tr("Preview recipient"))');
    expect(readerTs).toContain('data-aside-reset-anchor title="${resetLabel}" aria-label="${resetLabel}"');
    expect(readerTs).not.toContain('aria-label="Close preview"');
    expect(readerTs).not.toContain('aria-label="Preview recipient"');
    const langBlock = readerTs.slice(readerTs.indexOf("export function reRenderRightPaneOnLanguageChange()"));
    expect(langBlock.slice(0, 260)).toContain("renderAsideAnchor()");

    // 3) shared-files.ts pagination icon buttons carry initial aria-label even before first updater tick.
    const sharedFilesTs = readFileSync(join(webRoot, "src/shared-files.ts"), "utf8");
    expect(sharedFilesTs).toContain('aria-label="${tr("Previous page")}">‹</button>');
    expect(sharedFilesTs).toContain('aria-label="${tr("Next page")}">›</button>');

    // 4) RTL bidi isolation: `.brand-lockup`, `<kbd>`, `@handle` tokens (including composer wake-name & sidebar session-alias), and logical margin.
    const indexHtml = readFileSync(join(webRoot, "index.html"), "utf8");
    expect(indexHtml).toContain('<span class="brand-lockup" dir="ltr"><span class="brand-mark" aria-hidden="true">');
    expect(indexHtml).toContain('<kbd dir="ltr">⌘ K</kbd>');

    const protoCss = readFileSync(join(webRoot, "src/prototype.css"), "utf8");
    expect(protoCss).toContain(".brand-lockup");
    expect(protoCss).toContain(".handle-token");
    expect(protoCss).toContain("unicode-bidi: isolate;");

    const appearanceCss = readFileSync(join(webRoot, "src/appearance.css"), "utf8");
    expect(appearanceCss).toContain("margin-inline-start: auto;");

    const deliveryTs = readFileSync(join(webRoot, "src/workbench-delivery.ts"), "utf8");
    expect(deliveryTs).toContain('<b class="ltr-isolate" dir="ltr">${h(wtLabel)}</b>');
    expect(deliveryTs).toContain('<small class="handle-token" dir="ltr">@${h(boundLabel)}</small>');

    const chatTs = readFileSync(join(webRoot, "src/chat.ts"), "utf8");
    expect(chatTs).toContain('<b class="handle-token" dir="ltr">@${escapeHtml(s.alias)}</b>');
    expect(chatTs).toContain('class="wake-name${isHandle ? " handle-token" : ""}"${isHandle ? \' dir="ltr"\' : ""}');

    const renderTs = readFileSync(join(webRoot, "src/render.ts"), "utf8");
    expect(renderTs).toContain('<small class="session-alias handle-token" dir="ltr">@${escapeHtml(item.alias)}</small>');

    const inspectorTs = readFileSync(join(webRoot, "src/inspector.ts"), "utf8");
    expect(inspectorTs).toContain('<small class="session-alias handle-token" dir="ltr">@${escapeHtml(item.alias)}</small>');
    expect(inspectorTs).toContain('const isHandle = meta.startsWith("@");');

    const sharingTs = readFileSync(join(webRoot, "src/result-sharing.ts"), "utf8");
    expect(sharingTs).toContain('<span class="handle-token" dir="ltr">@${h(session(id)?.alias)}</span>');
  });

  it("watchdog-check real scripts/verification/watchdog-reap.mjs independent-PGID watchdog & 4-tuple process-group reaper", () => {
    const evDir = mkdtempSync(join(tmpdir(), "keelbay-w3-watchdog-neg-"));
    tempDirs.push(evDir);

    const tokenA = randomBytes(16).toString("hex");
    const tokenB = randomBytes(16).toString("hex");
    const grandchildPidFile = join(evDir, "grandchild.pid");

    // Detached PGID group leader `targetA` spawns a grandchild in the same PGID to prove real `-pgid` group reaping.
    const targetA = spawn(
      process.execPath,
      [
        "-e",
        "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},60000)'], { stdio: 'ignore' }); fs.writeFileSync(process.argv[1], String(g.pid)); setInterval(()=>{},60000);",
        grandchildPidFile,
      ],
      { detached: true, stdio: "ignore", env: { ...process.env, RUN_TAG: "same-tag", RUN_TOKEN: tokenA } },
    );
    const siblingB = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, RUN_TAG: "same-tag", RUN_TOKEN: tokenB },
    });
    const externalDecoy = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)"], {
      detached: true,
      stdio: "ignore",
    });

    let wdDeadPid: number | undefined;
    let wdLivePid: number | undefined;
    let grandchildPid = 0;

    try {
      const waitDeadline = Date.now() + 3000;
      while (Date.now() < waitDeadline && !existsSync(grandchildPidFile)) sleepSync(25);
      grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      expect(grandchildPid).toBeGreaterThan(0);

      const idA = readProcessIdentity(targetA.pid!);
      const idGrandchild = readProcessIdentity(grandchildPid);
      const idB = readProcessIdentity(siblingB.pid!);
      const idDecoy = readProcessIdentity(externalDecoy.pid!);
      expect(idA).not.toBeNull();
      expect(idGrandchild).not.toBeNull();
      expect(idGrandchild!.pgid).toBe(idA!.pgid);
      expect(idB).not.toBeNull();
      expect(idDecoy).not.toBeNull();

      // watchdog-check (OS PID reuse mismatch): real `reapManagedTargets` rejects mismatched `lstart` with 0 kill.
      const reuseReport = reapManagedTargets(
        [
          {
            pid: externalDecoy.pid!,
            pgid: idDecoy!.pgid,
            lstart: "Thu Jan  1 00:00:00 1970",
            runToken: tokenA,
            runTag: "same-tag",
            label: "pid-reuse-probe",
          },
        ],
        { runToken: tokenA, runTag: "same-tag", stopReason: "w-neg-2" },
      );
      expect(reuseReport.reaped_count).toBe(0);
      expect(reuseReport.skipped_mismatch_count).toBe(1);
      expect(reuseReport.mis_kill_count).toBe(0);
      expect(isPidAlive(externalDecoy.pid!)).toBe(true);

      // watchdog-check (same runTag, different runToken) & watchdog-check (external decoy without token):
      // Real independent-PGID watchdog stops & reaps ONLY targetA's process group (leader + grandchild),
      // leaving siblingB and externalDecoy 100% untouched.
      const wdLiveDir = join(evDir, "wd-live");
      const wdLive = spawnIndependentWatchdog({ evDir: wdLiveDir, runToken: tokenA, runTag: "same-tag", pollMs: 150 });
      wdLivePid = wdLive.watchdog_pid;
      expect(wdLive.independent_pgid).toBe(true);
      expect(wdLive.watchdog_pgid).not.toBe(wdLive.parent_pgid);
      const aliveCheck = verifyWatchdogHeartbeat(wdLive.heartbeat_path, {
        maxAgeMs: 5000,
        expectedTokenSha256: wdLive.run_token_sha256,
        requireAliveProcess: true,
      });
      expect(aliveCheck.ok).toBe(true);
      expect(aliveCheck.verdict).toBe("ALIVE");

      registerWatchdogTarget(wdLiveDir, {
        pid: targetA.pid!,
        pgid: idA!.pgid,
        lstart: idA!.lstart,
        runToken: tokenA,
        runTag: "same-tag",
        label: "target-a-group",
      });
      registerWatchdogTarget(wdLiveDir, {
        pid: siblingB.pid!,
        pgid: idB!.pgid,
        lstart: idB!.lstart,
        runToken: tokenB,
        runTag: "same-tag",
        label: "sibling-b-different-token",
      });
      registerWatchdogTarget(wdLiveDir, {
        pid: externalDecoy.pid!,
        pgid: idDecoy!.pgid,
        lstart: idDecoy!.lstart,
        runToken: "",
        runTag: "",
        label: "external-decoy",
      });

      const reapReport = stopIndependentWatchdog({ evDir: wdLiveDir, watchdogPid: wdLive.watchdog_pid, timeoutMs: 6000 });
      expect(reapReport).not.toBeNull();
      expect(reapReport!.independent_pgid).toBe(true);
      expect(reapReport!.reaped_count).toBe(1);
      expect(reapReport!.skipped_mismatch_count).toBe(2);
      expect(reapReport!.mis_kill_count).toBe(0);
      expect(isPidAlive(targetA.pid!)).toBe(false);
      // Wait briefly for OS to reap grandchild after `-pgid` signal.
      const gDeadline = Date.now() + 1500;
      while (Date.now() < gDeadline && isPidAlive(grandchildPid)) sleepSync(25);
      expect(isPidAlive(grandchildPid)).toBe(false);
      expect(isPidAlive(siblingB.pid!)).toBe(true);
      expect(isPidAlive(externalDecoy.pid!)).toBe(true);

      // watchdog-check (Watchdog itself SIGKILLed / stale heartbeat): verifyWatchdogHeartbeat fails closed as WATCHDOG_DEAD.
      const wdDeadDir = join(evDir, "wd-dead");
      const wdDead = spawnIndependentWatchdog({ evDir: wdDeadDir, runToken: tokenB, runTag: "w-neg-1", pollMs: 150 });
      wdDeadPid = wdDead.watchdog_pid;
      expect(wdDead.independent_pgid).toBe(true);
      process.kill(wdDead.watchdog_pid, "SIGKILL");
      const killDeadline = Date.now() + 1500;
      while (Date.now() < killDeadline && isPidAlive(wdDead.watchdog_pid)) sleepSync(25);
      expect(isPidAlive(wdDead.watchdog_pid)).toBe(false);

      const deadByProcessCheck = verifyWatchdogHeartbeat(wdDead.heartbeat_path, {
        maxAgeMs: 5000,
        expectedTokenSha256: wdDead.run_token_sha256,
        requireAliveProcess: true,
      });
      expect(deadByProcessCheck.ok).toBe(false);
      expect(deadByProcessCheck.verdict).toBe("WATCHDOG_DEAD");
      expect(deadByProcessCheck.reason).toBe("watchdog_process_dead");

      // Also verify pure timestamp-staleness detection (`nowMs` past `maxAgeMs`) fails closed as WATCHDOG_DEAD.
      const staleCheck = verifyWatchdogHeartbeat(wdDead.heartbeat_path, {
        maxAgeMs: 5000,
        nowMs: Date.now() + 30_000,
        expectedTokenSha256: wdDead.run_token_sha256,
      });
      expect(staleCheck.ok).toBe(false);
      expect(staleCheck.verdict).toBe("WATCHDOG_DEAD");
      expect(staleCheck.reason).toBe("heartbeat_stale");
    } finally {
      for (const pid of [targetA.pid, grandchildPid, siblingB.pid, externalDecoy.pid, wdDeadPid, wdLivePid]) {
        if (pid && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }
  });
});
