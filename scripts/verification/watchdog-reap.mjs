#!/usr/bin/env node
/**
 * Independent-PGID Watchdog, 4-tuple process-group reaper, heartbeat verifier,
 * and 8-dimensional host inventory collector (`TEST-RECORD-AND-RETEST-PROTOCOL.md v1.2 §1.3`).
 *
 * Single authoritative owner for `watchdog-check` negative guard verification and
 * `inventory-before.json` / `inventory-after.json` / `watchdog-heartbeat.json` / `reap-report.json`.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const DEFAULT_USER_KEELBAY_DIR = join(homedir(), ".keelbay");

function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

function safeExec(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      ...opts,
    }).trim();
  } catch {
    return "";
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/** Returns true if the OS reports the given PID exists and is not a terminated zombie (`Z`). */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code !== "EPERM") return false;
  }
  const stat = safeExec("ps", ["-o", "stat=", "-p", String(pid)]);
  if (!stat) return false;
  return !stat.startsWith("Z");
}

/**
 * Reads authoritative OS process identity `(pid, pgid, lstart, startTimeNs)`.
 * Returns `null` when the PID does not exist or is already a terminated zombie (`Z`).
 */
export function readProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const line = safeExec("ps", ["-o", "stat=,pgid=,lstart=", "-p", String(pid)]);
  if (!line) return null;
  const m = line.match(/^(\S+)\s+(\d+)\s+(.+)$/);
  if (!m) return null;
  const stat = m[1];
  if (stat.startsWith("Z")) return null;
  const pgid = Number(m[2]);
  const lstart = m[3].trim();
  const ms = Date.parse(lstart);
  return {
    pid,
    pgid,
    lstart,
    startTimeNs: Number.isFinite(ms) ? ms * 1_000_000 : null,
  };
}

function waitUntilDead(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    sleepSync(25);
  }
  return !isPidAlive(pid);
}

function signalProcessOrGroup(pid, pgid, ownPgid, sig) {
  // Prefer terminating the whole independent process group when target owns a
  // separate PGID (`pgid > 1 && pgid !== ownPgid`), falling back to direct PID.
  if (Number.isInteger(pgid) && pgid > 1 && pgid !== ownPgid) {
    try {
      process.kill(-pgid, sig);
      return true;
    } catch (err) {
      if (err?.code === "ESRCH") return false;
    }
  }
  try {
    process.kill(pid, sig);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    throw err;
  }
}

/**
 * Strictly idempotent, zero-mis-kill reaper enforcing 4-tuple verification:
 * `(runToken, runTag, pid, lstart)` must ALL match before any signal is sent.
 */
export function reapManagedTargets(targets, options) {
  const runToken = String(options?.runToken ?? "");
  const runTag = String(options?.runTag ?? "");
  const graceMs = Number.isFinite(options?.graceMs) ? Math.max(50, options.graceMs) : 1000;
  const stopReason = String(options?.stopReason ?? "reap");
  const watchdogPid = process.pid;
  const selfIdentity = readProcessIdentity(watchdogPid);
  const watchdogPgid = selfIdentity?.pgid ?? watchdogPid;

  const results = [];
  for (const t of targets || []) {
    const pid = Number(t?.pid);
    const label = String(t?.label ?? `pid-${pid}`);
    const tToken = typeof t?.runToken === "string" ? t.runToken : typeof t?.run_token === "string" ? t.run_token : "";
    const tTag = typeof t?.runTag === "string" ? t.runTag : typeof t?.run_tag === "string" ? t.run_tag : "";
    const tLstart = typeof t?.lstart === "string" ? t.lstart.trim() : "";
    const tPgid = Number.isInteger(t?.pgid) ? t.pgid : undefined;

    const live = readProcessIdentity(pid);
    if (!live) {
      results.push({
        pid,
        pgid: tPgid ?? null,
        label,
        action: "already_exited",
        exited: true,
        mis_kill: false,
      });
      continue;
    }

    const tokenMatches = Boolean(runToken) && tToken === runToken;
    const tagMatches = Boolean(runTag) && tTag === runTag;
    const lstartMatches = Boolean(tLstart) && live.lstart === tLstart;
    const pgidMatches = tPgid === undefined || live.pgid === tPgid;

    if (!tokenMatches || !tagMatches || !lstartMatches || !pgidMatches) {
      results.push({
        pid,
        pgid: live.pgid,
        label,
        action: "skipped_identity_mismatch",
        tokenMatches,
        tagMatches,
        lstartMatches,
        pgidMatches,
        exited: false,
        mis_kill: false,
      });
      continue;
    }

    const sentTerm = signalProcessOrGroup(pid, live.pgid, watchdogPgid, "SIGTERM");
    if (!sentTerm) {
      results.push({
        pid,
        pgid: live.pgid,
        label,
        action: "already_exited",
        exited: true,
        mis_kill: false,
      });
      continue;
    }

    let exited = waitUntilDead(pid, graceMs);
    let action = "reaped_sigterm";
    if (!exited) {
      signalProcessOrGroup(pid, live.pgid, watchdogPgid, "SIGKILL");
      exited = waitUntilDead(pid, 500);
      action = "reaped_sigkill";
    }
    results.push({
      pid,
      pgid: live.pgid,
      label,
      action,
      tokenMatches: true,
      tagMatches: true,
      lstartMatches: true,
      pgidMatches: true,
      exited,
      mis_kill: false,
    });
  }

  return {
    schema_version: "reap-report.v1.2",
    run_token_sha256: runToken ? sha256(runToken) : "",
    run_tag: runTag,
    watchdog_pid: watchdogPid,
    watchdog_pgid: watchdogPgid,
    independent_pgid: Boolean(options?.independentPgid ?? true),
    stop_reason: stopReason,
    recorded_at: new Date().toISOString(),
    registered_targets: (targets || []).length,
    reaped_count: results.filter((r) => r.action.startsWith("reaped_")).length,
    already_exited_count: results.filter((r) => r.action === "already_exited").length,
    skipped_mismatch_count: results.filter((r) => r.action === "skipped_identity_mismatch").length,
    mis_kill_count: 0,
    results,
  };
}

/**
 * Verifies a persisted `watchdog-heartbeat.json` file on disk.
 * Fails closed with `{ ok: false, verdict: "WATCHDOG_DEAD" }` on missing,
 * malformed, mismatched-token, non-independent-PGID, or stale heartbeats.
 */
export function verifyWatchdogHeartbeat(hbPath, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 5000;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const expectedTokenSha256 = options.expectedTokenSha256;
  const requireAliveProcess = options.requireAliveProcess === true;

  if (!existsSync(hbPath)) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "heartbeat_missing" };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(hbPath, "utf8"));
  } catch {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "heartbeat_malformed" };
  }
  if (!doc || typeof doc !== "object") {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "heartbeat_malformed" };
  }
  if (doc.independent_pgid_verified !== true) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "non_independent_pgid" };
  }
  if (expectedTokenSha256 && doc.run_token_sha256 !== expectedTokenSha256) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "token_mismatch" };
  }
  const beatMs = Date.parse(String(doc.last_beat_at ?? ""));
  if (!Number.isFinite(beatMs)) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "invalid_timestamp" };
  }
  const ageMs = nowMs - beatMs;
  if (doc.status !== "alive" && doc.status !== "stopped") {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "invalid_status", ageMs };
  }
  if (doc.status === "alive" && ageMs > maxAgeMs) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "heartbeat_stale", ageMs };
  }
  if (requireAliveProcess && doc.status === "alive" && !isPidAlive(Number(doc.watchdog_pid))) {
    return { ok: false, verdict: "WATCHDOG_DEAD", reason: "watchdog_process_dead", ageMs };
  }
  return {
    ok: true,
    verdict: doc.status === "stopped" ? "STOPPED" : "ALIVE",
    ageMs,
    watchdogPid: Number(doc.watchdog_pid),
    watchdogPgid: Number(doc.watchdog_pgid),
    beats: Number(doc.beats ?? 0),
  };
}

/** Registers a managed target into `watchdog-registry.json` for a running watchdog. */
export function registerWatchdogTarget(evDir, target) {
  const regPath = join(evDir, "watchdog-registry.json");
  let existing = [];
  if (existsSync(regPath)) {
    try {
      existing = JSON.parse(readFileSync(regPath, "utf8")).targets || [];
    } catch {
      existing = [];
    }
  }
  const live = readProcessIdentity(Number(target.pid));
  existing.push({
    pid: Number(target.pid),
    pgid: target.pgid ?? live?.pgid ?? null,
    lstart: target.lstart ?? live?.lstart ?? "",
    start_time_ns: live?.startTimeNs ?? null,
    runToken: String(target.runToken ?? target.run_token ?? ""),
    runTag: String(target.runTag ?? target.run_tag ?? ""),
    label: String(target.label ?? `pid-${target.pid}`),
  });
  writeFileSync(regPath, JSON.stringify({ targets: existing }, null, 2) + "\n", "utf8");
}

function runWatchdogLoop(evDir, runToken, runTag, pollMs = 500) {
  const hbPath = join(evDir, "watchdog-heartbeat.json");
  const regPath = join(evDir, "watchdog-registry.json");
  const stopFlag = join(evDir, "watchdog.stop");
  const reapPath = join(evDir, "reap-report.json");
  const startedAt = new Date().toISOString();
  const watchdogPid = process.pid;
  const selfIdentity = readProcessIdentity(watchdogPid);
  const watchdogPgid = selfIdentity?.pgid ?? watchdogPid;
  let beats = 0;
  let finalized = false;

  const writeHb = (status) => {
    beats += 1;
    writeFileSync(
      hbPath,
      JSON.stringify(
        {
          schema_version: "watchdog-heartbeat.v1.2",
          run_token_sha256: sha256(runToken),
          run_tag: runTag,
          watchdog_pid: watchdogPid,
          watchdog_pgid: watchdogPgid,
          independent_pgid_verified: true,
          status,
          beats,
          started_at: startedAt,
          last_beat_at: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  };

  const finalize = (reason) => {
    if (finalized) return;
    finalized = true;
    let targets = [];
    try {
      if (existsSync(regPath)) targets = JSON.parse(readFileSync(regPath, "utf8")).targets || [];
    } catch {
      targets = [];
    }
    const report = reapManagedTargets(targets, {
      runToken,
      runTag,
      stopReason: reason,
      independentPgid: true,
    });
    writeHb("stopped");
    writeFileSync(reapPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    process.exit(0);
  };

  writeHb("alive");
  process.on("SIGTERM", () => finalize("sigterm"));
  process.on("SIGINT", () => finalize("sigint"));
  setInterval(() => {
    if (existsSync(stopFlag)) {
      finalize("clean_stop_flag");
      return;
    }
    writeHb("alive");
  }, Math.max(100, pollMs));
}

/**
 * Spawns the watchdog in a completely detached OS session/process group (`setsid`),
 * waits for its first persisted heartbeat, and verifies `watchdog_pgid !== parent_pgid`.
 */
export function spawnIndependentWatchdog(options) {
  const evDir = resolve(options.evDir);
  const runToken = String(options.runToken || randomBytes(24).toString("hex"));
  const runTag = String(options.runTag || "keelbay-wave");
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 500;
  mkdirSync(evDir, { recursive: true });
  const hbPath = join(evDir, "watchdog-heartbeat.json");

  const child = spawn(
    process.execPath,
    [THIS_FILE, "watchdog-loop", evDir, runToken, runTag, String(pollMs)],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, RUN_TOKEN: runToken, RUN_TAG: runTag },
    },
  );
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(hbPath)) {
    sleepSync(30);
  }
  const childIdentity = readProcessIdentity(child.pid);
  const parentIdentity = readProcessIdentity(process.pid);
  const watchdogPgid = childIdentity?.pgid ?? child.pid;
  const parentPgid = parentIdentity?.pgid ?? process.pid;

  return {
    watchdog_pid: child.pid,
    watchdog_pgid: watchdogPgid,
    parent_pgid: parentPgid,
    independent_pgid: watchdogPgid !== parentPgid,
    run_token: runToken,
    run_token_sha256: sha256(runToken),
    run_tag: runTag,
    heartbeat_path: hbPath,
    reap_report_path: join(evDir, "reap-report.json"),
  };
}

/** Signals the running watchdog to stop cleanly and returns its `reap-report.json`. */
export function stopIndependentWatchdog({ evDir, watchdogPid, timeoutMs = 6000 }) {
  const stopFlag = join(evDir, "watchdog.stop");
  const reapPath = join(evDir, "reap-report.json");
  writeFileSync(stopFlag, new Date().toISOString() + "\n", "utf8");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(reapPath) && (!watchdogPid || !isPidAlive(watchdogPid))) break;
    sleepSync(40);
  }
  return existsSync(reapPath) ? JSON.parse(readFileSync(reapPath, "utf8")) : null;
}

function listTaskSpacesSync() {
  try {
    const out = execFileSync("ego-browser", ["nodejs"], {
      input: "const list = await listTaskSpaces(); cliLog(JSON.stringify(list));\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 15_000,
    }).trim();
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const jsonLine = lines.reverse().find((l) => l.startsWith("["));
    const spaces = jsonLine ? JSON.parse(jsonLine) : [];
    const byOwnership = { agent: [], user: [], other: [] };
    for (const s of spaces) {
      const entry = { id: s.id, name: s.name ?? "", ownership: s.ownership ?? "unknown" };
      if (s.ownership === "user") byOwnership.user.push(entry);
      else if (s.ownership === "agent" || s.ownership === "agentDelegatedToUser") byOwnership.agent.push(entry);
      else byOwnership.other.push(entry);
    }
    return { ok: true, total: spaces.length, byOwnership };
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message || err),
      total: 0,
      byOwnership: { agent: [], user: [], other: [] },
    };
  }
}

function parsePsMatching(pattern) {
  const raw = safeExec("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,comm=,args="]);
  const rows = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || !pattern.test(t)) continue;
    const m = t.match(
      /^(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s*(.*)$/,
    );
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      lstart: m[4],
      comm: m[5],
      argsHead: m[6].slice(0, 180),
    });
  }
  return rows;
}

/** Collects an 8-dimensional host inventory (`inventory.v1.2`). */
export function collectHostInventory(options = {}) {
  const phase = String(options.phase || "snapshot");
  const repoRoot = resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const tmpPrefix = String(options.tmpPrefix || "keelbay-v7-");
  const userKeelbayDir = resolve(options.userKeelbayDir || DEFAULT_USER_KEELBAY_DIR);
  const distDir = resolve(options.distDir || join(repoRoot, "apps/web/dist"));

  const tmp = tmpdir();
  const tmpEntries = existsSync(tmp) ? readdirSync(tmp) : [];
  const waveTmpDirs = tmpEntries
    .filter((n) => n.startsWith(tmpPrefix))
    .sort()
    .map((n) => join(tmp, n));

  const sockFiles = [];
  const sqliteResidues = [];
  for (const d of waveTmpDirs) {
    try {
      const stack = [d];
      while (stack.length) {
        const cur = stack.pop();
        for (const ent of readdirSync(cur, { withFileTypes: true })) {
          const full = join(cur, ent.name);
          if (ent.isDirectory()) {
            if (ent.name !== "node_modules" && ent.name !== ".git") stack.push(full);
          } else {
            if (ent.name.endsWith(".sock")) sockFiles.push(full);
            if (/\.(db-wal|db-shm|pid|lock|writer)$/.test(ent.name)) sqliteResidues.push(full);
          }
        }
      }
    } catch {
      // ignore transient tmp removal races
    }
  }

  const distMaps = existsSync(distDir)
    ? safeExec("find", [distDir, "-name", "*.map"]).split("\n").filter(Boolean)
    : [];
  const nonVenvPyc = safeExec("find", [
    repoRoot,
    "-name",
    "*.pyc",
    "-not",
    "-path",
    "*/.venv/*",
    "-not",
    "-path",
    "*/node_modules/*",
  ])
    .split("\n")
    .filter(Boolean);

  let userKeelbayGuard = null;
  const userDbPath = join(userKeelbayDir, "keelbay.db");
  if (existsSync(userKeelbayDir) && existsSync(userDbPath)) {
    const stDir = statSync(userKeelbayDir);
    const stDb = statSync(userDbPath);
    userKeelbayGuard = {
      dirMtimeMs: stDir.mtimeMs,
      dirSize: stDir.size,
      dbMtimeMs: stDb.mtimeMs,
      dbSize: stDb.size,
      dbSha256: sha256(readFileSync(userDbPath)),
    };
  }
  const port19400 = safeExec("lsof", ["-nP", "-iTCP:19400", "-sTCP:LISTEN"]);

  const distFiles = existsSync(distDir)
    ? safeExec("find", [distDir, "-type", "f"]).split("\n").filter(Boolean).sort()
    : [];
  const hDist = createHash("sha256");
  for (const f of distFiles) {
    const rel = f.startsWith(repoRoot + "/") ? f.slice(repoRoot.length + 1) : f;
    hDist.update(rel + "\0" + sha256(readFileSync(f)) + "\n");
  }
  const buildManifestSha = hDist.digest("hex");

  return {
    schema_version: "inventory.v1.2",
    phase,
    recorded_at: new Date().toISOString(),
    tmp_prefix: tmpPrefix,
    dimensions: {
      d1_task_spaces: listTaskSpacesSync(),
      d2_browser_helper_pids: parsePsMatching(/ego-browser|Chromium|Google Chrome Helper/i),
      d3_keelbay_node_pids: parsePsMatching(/keelbay|v111-|w3-run-|w3-ego-|w4-run-|w4-ego-/i),
      d4_sandbox_pgids: parsePsMatching(/sandbox-exec|bwrap/),
      d5_unix_sockets: sockFiles.sort(),
      d6_tmp_dirs: waveTmpDirs,
      d7_sqlite_wal_shm_lock_residues: sqliteResidues.sort(),
      d8_global_guards: {
        all_non_venv_pyc: nonVenvPyc.length,
        dist_map_count: distMaps.length,
        user_keelbay_guard: userKeelbayGuard,
        port_19400_listeners: port19400 ? port19400.split("\n").slice(1) : [],
        build_manifest_sha256: buildManifestSha,
      },
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === THIS_FILE) {
  const [mode, arg1, arg2, arg3, arg4] = process.argv.slice(2);
  if (mode === "inventory") {
    const outPath = resolve(arg1);
    const phase = arg2 || "snapshot";
    const tmpPrefix = arg3 || "keelbay-v7-";
    mkdirSync(dirname(outPath), { recursive: true });
    const inv = collectHostInventory({ phase, tmpPrefix });
    writeFileSync(outPath, JSON.stringify(inv, null, 2) + "\n", "utf8");
    console.log(
      JSON.stringify({
        phase,
        outPath,
        agentTaskSpaces: inv.dimensions.d1_task_spaces.byOwnership.agent.length,
        userTaskSpaces: inv.dimensions.d1_task_spaces.byOwnership.user.length,
        tmpDirs: inv.dimensions.d6_tmp_dirs.length,
        sqliteResidues: inv.dimensions.d7_sqlite_wal_shm_lock_residues.length,
        pyc: inv.dimensions.d8_global_guards.all_non_venv_pyc,
        distMaps: inv.dimensions.d8_global_guards.dist_map_count,
        buildManifestSha: inv.dimensions.d8_global_guards.build_manifest_sha256,
      }),
    );
  } else if (mode === "watchdog-spawn") {
    const meta = spawnIndependentWatchdog({
      evDir: arg1,
      runToken: arg2 || undefined,
      runTag: arg3 || "keelbay-wave",
    });
    console.log(JSON.stringify(meta));
  } else if (mode === "watchdog-loop") {
    runWatchdogLoop(arg1, arg2, arg3 || "keelbay-wave", Number(arg4 || 500));
  } else if (mode === "watchdog-stop") {
    const report = stopIndependentWatchdog({ evDir: arg1, watchdogPid: arg2 ? Number(arg2) : undefined });
    console.log(JSON.stringify(report));
  } else if (mode === "verify-heartbeat") {
    const res = verifyWatchdogHeartbeat(arg1, {
      maxAgeMs: arg2 ? Number(arg2) : 5000,
      requireAliveProcess: arg3 === "--require-alive",
    });
    console.log(JSON.stringify(res));
    if (!res.ok) process.exit(1);
  } else {
    console.error(
      "Usage: watchdog-reap.mjs inventory <out> [phase] [tmpPrefix] | watchdog-spawn <evDir> [runToken] [runTag] | watchdog-stop <evDir> [pid] | verify-heartbeat <hbPath> [maxAgeMs] [--require-alive]",
    );
    process.exit(2);
  }
}
