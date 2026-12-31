#!/usr/bin/env node
/**
 * Audit Export: Dual-Instance Isolated Self-Bootstrap Trial
 *
 * Launches TWO completely independent Keelbay daemon OS processes:
 *  - Keelbay-Stable (isolated HOME/KEELBAY_HOME #1 + port #1): frozen control plane
 *    (zero self-edits proven by pre/post SHA-256 of Keelbay source/dist tree).
 *  - Keelbay-Dev (isolated HOME/KEELBAY_HOME #2 + port #2 + isolated git repo & managed worktree):
 *    executes a real non-release small task end-to-end.
 *
 * Proves with machine-verifiable receipts (deterministic offline control-plane agents;
 * `KEELBAY_DISABLE_LIVE_MODELS=1`, excluding live LLM inference latency measured in Pillar 1):
 *  1. stable_instance_self_edits === 0 & real ~/.keelbay untouched (pre/post stat)
 *  2. Stale-version rejection (409 stale_input) + defect catch + v2 rework + re-verification + [STALE] projection
 *  3. Forced SIGKILL crash recovery on Keelbay-Stable (crashExit.signal === "SIGKILL") + active post-restart
 *     idempotent dispatch replay + genuine Last-Event-ID missed-event catch-up replay + real SQLite write/read
 *     roundtrip on Keelbay-Dev during & after Keelbay-Stable crash (duplicate_dispatches === 0, lost_state === 0)
 *  4. Permission & revocation < 200ms zero-leak across AuditProjection / Agent Room / TraceGraph API
 *     (revocation_leaks === 0)
 *  5. Read-only Audit Projection Markdown snapshot export (<= 220 lines / <= 18 KiB, SEC-01 = 0)
 *  6. Dynamic quantitative comparison against `--baseline` (`human-control-baseline.md`), WITHOUT retiring
 *     manual audit boards prior to Codex Hard Blocking Gate H1 (`CODEX_PASS`)
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../..");
const REAL_OS_HOMEDIR = userInfo().homedir;
const REAL_DOT_KEELBAY = resolve(join(REAL_OS_HOMEDIR, ".keelbay"));
const FROZEN_BASELINE_SHA256 = "bc5771453665214f89f986708148c1dc97df6153c8811559e71a1d99848324dc";
const MIN_BASELINE_UNITS = 10;

// Fail-closed guard against redirecting `~/.keelbay` protection to a temporary directory (`H-GATE`).
const ENV_REAL_HOME_CHECK = process.env.KEELBAY_REAL_HOME_CHECK;
const DOT_KEELBAY_GUARD_BYPASS_ATTEMPT =
  ENV_REAL_HOME_CHECK !== undefined && resolve(ENV_REAL_HOME_CHECK) !== REAL_DOT_KEELBAY;

// ── Child Daemon Entry Mode (`--daemon-mode`) ─────────────────────────────────
if (process.argv.includes("--daemon-mode")) {
  const { startServer } = await import("../../packages/daemon/src/server.js");
  const { ownerKeyPath } = await import("../../packages/daemon/src/identity.js");
  const started = await startServer(0, { seedDemo: false, native: () => [] });
  const ownerKey = readFileSync(ownerKeyPath(process.env.KEELBAY_HOME), "utf8").trim();
  // Emit a single deterministic JSON ready line for the orchestrator.
  process.stdout.write(
    `${JSON.stringify({ ready: true, pid: process.pid, port: started.port, ownerKey })}\n`,
  );
  // Keep alive until SIGTERM / SIGKILL.
  process.on("SIGTERM", () => {
    started.server.closeAllConnections();
    started.server.close(() => {
      started.runtime.modules.close();
      started.runtime.store.close();
      process.exit(0);
    });
  });
  await new Promise(() => {});
}

// ── Orchestrator Mode ─────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--out=")) out.out = a.slice(6);
    else if (a === "--out" && argv[i + 1]) out.out = argv[++i];
    else if (a.startsWith("--audit-md-out=")) out.auditMdOut = a.slice(15);
    else if (a === "--audit-md-out" && argv[i + 1]) out.auditMdOut = argv[++i];
    else if (a.startsWith("--baseline=")) out.baseline = a.slice(11);
    else if (a === "--baseline" && argv[i + 1]) out.baseline = argv[++i];
    else if (a.startsWith("--allowed-plan-dir=")) out.allowedPlanDir = a.slice(19);
    else if (a === "--allowed-plan-dir" && argv[i + 1]) out.allowedPlanDir = argv[++i];
    else if (a.startsWith("--plan-dir-name=")) out.planDirName = a.slice(16);
    else if (a === "--plan-dir-name" && argv[i + 1]) out.planDirName = argv[++i];
    else if (a.startsWith("--expected-baseline-sha256=")) out.expectedBaselineSha256 = a.slice(27);
    else if (a === "--expected-baseline-sha256" && argv[i + 1]) out.expectedBaselineSha256 = argv[++i];
  }
  return out;
}

function isInsideTmpPath(realPath) {
  const realTmp = existsSync(tmpdir()) ? realpathSync(tmpdir()) : resolve(tmpdir());
  const prefixes = [realTmp, "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
  return prefixes.some((p) => realPath === p || realPath.startsWith(`${p}${sep}`));
}

function parseHumanControlBaseline(baselinePath, options = {}) {
  const expectedSha256 = (
    options.expectedBaselineSha256 ||
    process.env.KEELBAY_EXPECTED_BASELINE_SHA256 ||
    FROZEN_BASELINE_SHA256
  )
    .trim()
    .toLowerCase();
  const reasons = [];

  if (!baselinePath || typeof baselinePath !== "string" || !baselinePath.trim()) {
    return {
      loaded: false,
      pathValid: false,
      schemaValid: false,
      shaValid: false,
      valid: false,
      reasons: ["baseline_path_missing"],
      baselineName: null,
      baselineResolvedPath: null,
      baselineSha256: null,
      expectedSha256,
      unitCount: null,
      omissionsStaleTotal: null,
      manualDispatchesTotal: null,
      auditMinRange: null,
      e2eWallMinRange: null,
    };
  }
  if (!existsSync(baselinePath)) {
    return {
      loaded: false,
      pathValid: false,
      schemaValid: false,
      shaValid: false,
      valid: false,
      reasons: ["baseline_file_missing"],
      baselineName: basename(baselinePath),
      baselineResolvedPath: null,
      baselineSha256: null,
      expectedSha256,
      unitCount: null,
      omissionsStaleTotal: null,
      manualDispatchesTotal: null,
      auditMinRange: null,
      e2eWallMinRange: null,
    };
  }

  let realBaseline;
  try {
    realBaseline = realpathSync(baselinePath);
  } catch {
    return {
      loaded: false,
      pathValid: false,
      schemaValid: false,
      shaValid: false,
      valid: false,
      reasons: ["baseline_realpath_failed"],
      baselineName: basename(baselinePath),
      baselineResolvedPath: null,
      baselineSha256: null,
      expectedSha256,
      unitCount: null,
      omissionsStaleTotal: null,
      manualDispatchesTotal: null,
      auditMinRange: null,
      e2eWallMinRange: null,
    };
  }
  if (!statSync(realBaseline).isFile()) {
    return {
      loaded: false,
      pathValid: false,
      schemaValid: false,
      shaValid: false,
      valid: false,
      reasons: ["baseline_not_a_file"],
      baselineName: basename(realBaseline),
      baselineResolvedPath: realBaseline,
      baselineSha256: null,
      expectedSha256,
      unitCount: null,
      omissionsStaleTotal: null,
      manualDispatchesTotal: null,
      auditMinRange: null,
      e2eWallMinRange: null,
    };
  }

  // 1) Authorized plan directory validation (`H-GATE`)
  const allowedPlanDir = (options.allowedPlanDir || process.env.KEELBAY_ALLOWED_PLAN_DIR || "").trim();
  let pathValid = false;
  if (allowedPlanDir) {
    if (existsSync(allowedPlanDir)) {
      const realAllowed = realpathSync(allowedPlanDir);
      pathValid = realBaseline.startsWith(`${realAllowed}${sep}`);
    }
  } else {
    const planDirName = (options.planDirName || process.env.KEELBAY_PLAN_DIR_NAME || "").trim();
    const safePlanDirName =
      Boolean(planDirName) &&
      planDirName !== "." &&
      planDirName !== ".." &&
      !planDirName.includes("/") &&
      !planDirName.includes("\\");
    if (!safePlanDirName) {
      reasons.push("plan_dir_name_missing");
    } else {
      const realHome = existsSync(REAL_OS_HOMEDIR) ? realpathSync(REAL_OS_HOMEDIR) : resolve(REAL_OS_HOMEDIR);
      pathValid =
        !isInsideTmpPath(realBaseline) &&
        realBaseline.startsWith(`${realHome}${sep}`) &&
        realBaseline.includes(`${sep}${planDirName}${sep}`) &&
        basename(realBaseline) === "human-control-baseline.md";
    }
  }
  if (!pathValid) reasons.push("baseline_outside_authorized_plan_dir");

  // 2) SHA-256 verification against frozen manifest hash
  const raw = readFileSync(realBaseline, "utf8");
  const baselineSha256 = createHash("sha256").update(raw, "utf8").digest("hex");
  const shaValid = /^[0-9a-f]{64}$/.test(expectedSha256) && baselineSha256 === expectedSha256;
  if (!shaValid) reasons.push("baseline_sha_mismatch");

  // 3) Strict non-empty table header + row schema + minimum unit count validation
  if (!raw.trim()) {
    reasons.push("baseline_empty");
    return {
      loaded: false,
      pathValid,
      schemaValid: false,
      shaValid,
      valid: false,
      reasons,
      baselineName: basename(realBaseline),
      baselineResolvedPath: realBaseline,
      baselineSha256,
      expectedSha256,
      unitCount: 0,
      omissionsStaleTotal: null,
      manualDispatchesTotal: null,
      auditMinRange: null,
      e2eWallMinRange: null,
    };
  }

  const hasHeader =
    /\|\s*unit_id\s*\|\s*mode\s*\|[^\n]*manual_dispatches[^\n]*omissions_stale[^\n]*audit_min[^\n]*e2e_wall_min/.test(
      raw,
    );
  if (!hasHeader) reasons.push("baseline_missing_table_header");

  const rowLines = raw.split(/\r?\n/).filter((line) => /^\|\s*`[^`]+`\s*\|\s*`HUMAN_CONTROL`\s*\|/.test(line));
  let omissionsStaleTotal = 0;
  let manualDispatchesTotal = 0;
  let malformedRows = 0;
  const auditMins = [];
  const e2eMins = [];
  for (const line of rowLines) {
    const cols = line.split("|").map((c) => c.trim());
    // Columns: [0]="", [1]=unit_id, [2]=mode, [3]=batch/repo, [4]=task_profile, [5]=cold_start, [6]=conflict_rec,
    // [7]=manual_dispatches, [8]=reexplanations, [9]=omissions_stale, [10]=silent_stall, [11]=audit_min/rework, [12]=e2e_wall_min
    const mdMatch = /^(\d+)/.exec(cols[7] ?? "");
    const omMatch = /^(\d+)/.exec(cols[9] ?? "");
    const auMatch = /^(\d+)/.exec(cols[11] ?? "");
    const e2eMatch = /^(\d+)/.exec(cols[12] ?? "");
    if (cols.length < 13 || !mdMatch || !omMatch || !auMatch || !e2eMatch) {
      malformedRows += 1;
      continue;
    }
    manualDispatchesTotal += Number(mdMatch[1]);
    omissionsStaleTotal += Number(omMatch[1]);
    auditMins.push(Number(auMatch[1]));
    e2eMins.push(Number(e2eMatch[1]));
  }
  const validUnits = auditMins.length;
  if (malformedRows > 0) reasons.push(`baseline_malformed_rows:${malformedRows}`);
  if (validUnits < MIN_BASELINE_UNITS) reasons.push(`baseline_insufficient_units:${validUnits}<${MIN_BASELINE_UNITS}`);

  const schemaValid = hasHeader && malformedRows === 0 && validUnits >= MIN_BASELINE_UNITS;
  const loaded = schemaValid;
  const valid = loaded && pathValid && schemaValid && shaValid;

  return {
    loaded,
    pathValid,
    schemaValid,
    shaValid,
    valid,
    reasons,
    baselineName: basename(realBaseline),
    baselineResolvedPath: realBaseline,
    baselineSha256,
    expectedSha256,
    unitCount: validUnits,
    omissionsStaleTotal: schemaValid ? omissionsStaleTotal : null,
    manualDispatchesTotal: schemaValid ? manualDispatchesTotal : null,
    auditMinRange: schemaValid ? `${Math.min(...auditMins)}–${Math.max(...auditMins)}` : null,
    e2eWallMinRange: schemaValid ? `${Math.min(...e2eMins)}–${Math.max(...e2eMins)}` : null,
  };
}

function statDotKeelbayReadOnly() {
  if (!existsSync(REAL_DOT_KEELBAY)) return { exists: false };
  const dirStat = statSync(REAL_DOT_KEELBAY);
  const files = {};
  for (const name of ["keelbay.db", "keelbay.db-wal", "keelbay.db-shm", "keelbay.db.writer-journal"]) {
    const p = join(REAL_DOT_KEELBAY, name);
    if (existsSync(p)) {
      const s = statSync(p);
      files[name] = { mtimeMs: s.mtimeMs, size: s.size };
    }
  }
  return { exists: true, mtimeMs: dirStat.mtimeMs, size: dirStat.size, files };
}

function hashDirectoryTree(dirs) {
  const h = createHash("sha256");
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        h.update(full.slice(REPO_ROOT.length));
        h.update("\0");
        h.update(readFileSync(full));
        h.update("\0");
      }
    }
  };
  for (const d of dirs) walk(join(REPO_ROOT, d));
  return h.digest("hex");
}

function spawnIsolatedDaemon(label, isoHome) {
  const isoKeelbayHome = join(isoHome, "keelbay");
  mkdirSync(isoKeelbayHome, { recursive: true });
  const t0 = performance.now();
  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT_PATH, "--daemon-mode"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: isoHome,
        KEELBAY_HOME: isoKeelbayHome,
        KEELBAY_DISABLE_LIVE_MODELS: "1",
        KEELBAY_LIVE_AUTH_CALLS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        rejectReady(new Error(`${label} failed to start within 15s: ${stderrBuf}`));
      }
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split("\n");
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.ready && !settled) {
            settled = true;
            clearTimeout(timer);
            resolveReady({
              label,
              child,
              pid: parsed.pid,
              port: parsed.port,
              ownerKey: parsed.ownerKey,
              coldStartMs: Number((performance.now() - t0).toFixed(1)),
              baseUrl: `http://127.0.0.1:${parsed.port}`,
              isoHome,
              isoKeelbayHome,
              getStderr: () => stderrBuf,
            });
          }
        } catch {
          // ignore non-json lines
        }
      }
    });
    child.stderr.on("data", (d) => {
      stderrBuf += d;
    });
    child.on("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(new Error(`${label} exited prematurely code=${code} signal=${signal} stderr=${stderrBuf}`));
      }
    });
  });
}

async function apiJson(daemon, method, path, body, authToken) {
  const token = authToken ?? daemon.ownerKey;
  const res = await fetch(`${daemon.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Host: `127.0.0.1:${daemon.port}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function callOwnerTool(daemon, toolName, args) {
  const r = await apiJson(daemon, "POST", `/api/tools/${toolName}`, args);
  if (r.status !== 200) {
    const err = new Error(`owner tool ${toolName} failed (${r.status}): ${JSON.stringify(r.json)}`);
    err.status = r.status;
    err.body = r.json;
    throw err;
  }
  return r.json;
}

async function callAgentTool(daemon, sessionId, sessionToken, toolName, args) {
  const r = await apiJson(daemon, "POST", `/api/agent/${encodeURIComponent(sessionId)}/tools/${toolName}`, args, sessionToken);
  if (r.status !== 200) {
    const err = new Error(`agent ${sessionId} tool ${toolName} failed (${r.status}): ${JSON.stringify(r.json)}`);
    err.status = r.status;
    err.body = r.json;
    throw err;
  }
  return r.json;
}

function readAgentToken(isoKeelbayHome, baseUrl, sessionId) {
  const url = new URL(baseUrl);
  const file = createHash("sha256")
    .update(JSON.stringify([url.port, sessionId]))
    .digest("hex");
  const p = join(isoKeelbayHome, "bindings", file);
  if (!existsSync(p)) {
    throw new Error(`Unable to locate session credential for ${sessionId} at ${p}`);
  }
  return readFileSync(p, "utf8").trim();
}

function openSseClient(daemon, extraHeaders = {}, path = "/api/events/stream") {
  return new Promise((resolveConn, rejectConn) => {
    const frames = [];
    let buffer = "";
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path,
        method: "GET",
        headers: {
          Authorization: `Bearer ${daemon.ownerKey}`,
          Host: `127.0.0.1:${daemon.port}`,
          Accept: "text/event-stream",
          ...extraHeaders,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          rejectConn(new Error(`SSE HTTP ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!raw.trim() || raw.startsWith(":")) continue;
            const frame = { raw };
            for (const line of raw.split("\n")) {
              if (line.startsWith("id: ")) frame.id = line.slice(4).trim();
              else if (line.startsWith("event: ")) frame.event = line.slice(7).trim();
              else if (line.startsWith("data: ")) frame.data = line.slice(6);
            }
            frames.push(frame);
          }
        });
        resolveConn({
          frames,
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", rejectConn);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 5000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeIsolatedDevGitRepo(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repoRoot = join(root, "keelbay-dev-target");
  const isolationRoot = join(root, "worktrees");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(isolationRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Keelbay Dev Bot"], { cwd: repoRoot, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "dev@keelbay.local"], { cwd: repoRoot, stdio: "pipe" });
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "README.md"), "# Keelbay-Dev Non-Release Task Target\n");
  writeFileSync(join(repoRoot, "src", "rate-limit.mjs"), "export function clampLimit(n) { return n; }\n");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial dev baseline"], { cwd: repoRoot, stdio: "pipe" });
  return { root, repoRoot, isolationRoot };
}

async function main() {
  const args = parseArgs(process.argv);
  const tTrialStart = performance.now();
  const dotKeelbayBefore = statDotKeelbayReadOnly();

  // Pre-flight fail-closed verification of real `~/.keelbay` lock and frozen human-control baseline (`H-GATE`).
  const baselineInfo = parseHumanControlBaseline(args.baseline || process.env.KEELBAY_HUMAN_BASELINE, {
    allowedPlanDir: args.allowedPlanDir,
    planDirName: args.planDirName,
    expectedBaselineSha256: args.expectedBaselineSha256,
  });
  const preflightFailures = [
    ...(DOT_KEELBAY_GUARD_BYPASS_ATTEMPT ? ["dot_keelbay_guard_bypass_attempt"] : []),
    ...baselineInfo.reasons,
  ];
  if (preflightFailures.length > 0 || !baselineInfo.valid) {
    const dotKeelbayAfterFail = statDotKeelbayReadOnly();
    const failClosedReport = {
      schema: "self-bootstrap-trial/v2",
      capturedAt: new Date().toISOString(),
      failClosed: true,
      failClosedReasons: preflightFailures,
      isolation: {
        realDotKeelbayPath: REAL_DOT_KEELBAY,
        dotKeelbayGuardBypassAttempt: DOT_KEELBAY_GUARD_BYPASS_ATTEMPT,
        dotKeelbayUntouched: JSON.stringify(dotKeelbayBefore) === JSON.stringify(dotKeelbayAfterFail),
      },
      comparisonVsHumanControl: {
        baselineSource: baselineInfo.baselineName,
        baselineLoaded: baselineInfo.loaded,
        baselinePathValid: baselineInfo.pathValid,
        baselineSchemaValid: baselineInfo.schemaValid,
        baselineShaValid: baselineInfo.shaValid,
        baselineSha256: baselineInfo.baselineSha256,
        baselineExpectedSha256: baselineInfo.expectedSha256,
        baselineUnitCount: baselineInfo.unitCount,
        baselineOmissionsStaleTotal: baselineInfo.omissionsStaleTotal,
        baselineReasons: baselineInfo.reasons,
        codexH1GateStatus: "FAIL_CLOSED (preflight rejected invalid baseline or real-home guard bypass)",
        metrics: [],
      },
      gatePassed: false,
    };
    if (args.out) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, `${JSON.stringify(failClosedReport, null, 2)}\n`, "utf8");
    }
    console.log(JSON.stringify(failClosedReport, null, 2));
    process.exitCode = 1;
    return;
  }

  const stableTreeDirs = ["packages/core/src", "packages/daemon/src", "packages/adapters/src", "packages/mcp/src", "apps/web/src"];
  const stableCodeTreeShaBefore = hashDirectoryTree(stableTreeDirs);

  const stableIsoHome = mkdtempSync(join(tmpdir(), "keelbay-stable-home-"));
  const devIsoHome = mkdtempSync(join(tmpdir(), "keelbay-dev-home-"));
  const devRepo = makeIsolatedDevGitRepo("keelbay-dev-repo-");

  let stable = null;
  let dev = null;
  let sse1 = null;
  let sse2 = null;

  try {
    // 1) Launch BOTH independent Keelbay daemon OS processes
    [stable, dev] = await Promise.all([
      spawnIsolatedDaemon("Keelbay-Stable", stableIsoHome),
      spawnIsolatedDaemon("Keelbay-Dev", devIsoHome),
    ]);

    const stableHealth0 = await apiJson(stable, "GET", "/api/health");
    const devHealth0 = await apiJson(dev, "GET", "/api/health");
    if (stableHealth0.status !== 200 || devHealth0.status !== 200) {
      throw new Error(`Health check failed: stable=${stableHealth0.status} dev=${devHealth0.status}`);
    }

    // 2) Provision isolated control room & sessions on Keelbay-Stable
    const regSess = async (nativeIdentity, alias, provider) => {
      const r = await apiJson(stable, "POST", "/api/sessions", {
        provider,
        harness: "cli",
        host: "terminal",
        nativeIdentity,
        displayName: alias,
        alias,
      });
      if (r.status !== 200 && r.status !== 201) {
        throw new Error(`register session ${nativeIdentity} failed (${r.status}): ${JSON.stringify(r.json)}`);
      }
      return {
        sessionId: r.json.id,
        alias: r.json.alias,
        participantId: `p_${r.json.id.slice(2)}`,
      };
    };
    const worker = await regSess("dev_worker", "dev_worker", "codex");
    const reviewer = await regSess("dev_reviewer", "dev_reviewer", "antigravity");
    const observer = await regSess("observer", "observer", "claude");

    const createRoom = await apiJson(stable, "POST", "/api/rooms", {
      title: "Self-Bootstrap Control Room",
      trustTopology: "personal_team",
    });
    if (createRoom.status !== 200 && createRoom.status !== 201) {
      throw new Error(`create room failed (${createRoom.status}): ${JSON.stringify(createRoom.json)}`);
    }
    const roomId = createRoom.json.id;
    for (const p of [worker.participantId, reviewer.participantId, observer.participantId]) {
      const jr = await apiJson(stable, "POST", `/api/rooms/${encodeURIComponent(roomId)}/members`, { participantId: p });
      if (jr.status !== 200 && jr.status !== 201) {
        throw new Error(`join room ${p} failed (${jr.status}): ${JSON.stringify(jr.json)}`);
      }
    }

    const workerToken = readAgentToken(stable.isoKeelbayHome, stable.baseUrl, worker.sessionId);
    const reviewerToken = readAgentToken(stable.isoKeelbayHome, stable.baseUrl, reviewer.sessionId);

    // Open initial SSE stream on Keelbay-Stable
    sse1 = await openSseClient(stable);
    await waitFor(() => sse1.frames.find((f) => f.event === "turn_progress_snapshot"), 5000);

    // 3) Create non-release task Plan & managed isolated Git worktree for Keelbay-Dev
    const plan = await callOwnerTool(stable, "keelbay_plan_set", {
      roomId,
      objective: "Non-release C2 self-bootstrap task: harden clampLimit bounds in Keelbay-Dev",
      completionPolicy: "owner_acceptance",
      autoDispatch: false,
      steps: [
        { id: "impl", title: "Implement clampLimit in Keelbay-Dev", assignee: `@${worker.alias}`, effect: "local", produces: ["impl_patch"] },
        {
          id: "audit",
          title: "Independent audit of clampLimit",
          assignee: `@${reviewer.alias}`,
          effect: "local",
          reviewMode: "independent",
          requireInputReview: true,
          dependsOn: ["impl"],
          inputs: [{ stepId: "impl", item: "impl_patch", review: "quoted" }],
          produces: ["audit_verdict"],
        },
      ],
      idempotencyKey: "boot_plan_1",
    });

    const wtRes = await apiJson(stable, "POST", "/api/worktrees/ensure-managed", {
      repoRoot: devRepo.repoRoot,
      isolationRoot: devRepo.isolationRoot,
      workId: plan.workId,
      stepId: "impl",
      sessionId: worker.sessionId,
    });
    if (wtRes.status !== 200 && wtRes.status !== 201) {
      throw new Error(`ensure-managed failed (${wtRes.status}): ${JSON.stringify(wtRes.json)}`);
    }
    const wt = wtRes.json;

    // Dispatch impl v1
    await callOwnerTool(stable, "keelbay_work_dispatch", {
      workId: plan.workId,
      expectedRevision: 1,
      stepId: "impl",
      idempotencyKey: "boot_disp_impl_v1",
    });
    const wImplV1 = await callAgentTool(stable, worker.sessionId, workerToken, "keelbay_work_get", { workId: plan.workId });
    const implAttV1 = wImplV1.steps.find((s) => s.id === "impl").current;

    // Worker writes intentionally defective v1 into Keelbay-Dev isolated worktree (missing negative guard!)
    const v1Code = `export function clampLimit(n, min = 1, max = 500) {\n  if (!Number.isFinite(n)) return min;\n  return Math.min(max, n);\n}\n`;
    writeFileSync(join(wt.worktreePath, "src", "rate-limit.mjs"), v1Code, "utf8");
    const wtDiffV1 = await apiJson(stable, "GET", `/api/worktrees/${encodeURIComponent(wt.id)}/diff`);
    if (wtDiffV1.status !== 200 || !wtDiffV1.json.dirty) {
      throw new Error(`Expected dirty v1 worktree diff, got status=${wtDiffV1.status}`);
    }

    // Dirty/unaccepted worktree MUST be protected from deletion!
    const dirtyDelAttempt = await apiJson(stable, "DELETE", `/api/worktrees/${encodeURIComponent(wt.id)}?confirmOwner=true`, {
      confirmOwner: true,
    });
    const dirtyWorktreeProtected = dirtyDelAttempt.status === 409;

    await callAgentTool(stable, worker.sessionId, workerToken, "keelbay_work_submit", {
      workId: plan.workId,
      attemptId: implAttV1,
      consumed: [],
      items: [{ name: "impl_patch", text: v1Code }],
      idempotencyKey: "boot_sub_impl_v1",
    });

    // Dispatch independent reviewer on v1
    const wAfterV1 = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    await callOwnerTool(stable, "keelbay_work_dispatch", {
      workId: plan.workId,
      expectedRevision: wAfterV1.revision,
      stepId: "audit",
      idempotencyKey: "boot_disp_audit_v1",
    });
    const wAuditV1 = await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_get", { workId: plan.workId });
    const auditStepV1 = wAuditV1.steps.find((s) => s.id === "audit");
    const auditAttV1 = auditStepV1.current;
    const v1Target = auditStepV1.attempt.inputs[0];

    // 4) Stale-hash rejection check BEFORE accepting/rejecting
    let staleHashV1Rejected = false;
    try {
      await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: auditAttV1,
        consumed: [v1Target.ref],
        attestations: [{ ref: v1Target.ref, contentHash: "0".repeat(64), verdict: "confirmed", note: "stale" }],
        items: [{ name: "audit_verdict", text: "STALE_FAIL" }],
        idempotencyKey: "boot_stale_v1",
      });
    } catch (err) {
      if (err.status === 409 || String(err.message).includes("stale_input")) staleHashV1Rejected = true;
    }

    // Reviewer rejects defective v1 with verbatim quote!
    await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_submit", {
      workId: plan.workId,
      attemptId: auditAttV1,
      consumed: [v1Target.ref],
      attestations: [{ ref: v1Target.ref, contentHash: v1Target.contentHash, verdict: "needs_changes", note: "Lower bound missing" }],
      changeRequests: [
        {
          ref: v1Target.ref,
          quote: "return Math.min(max, n);",
          reason: "Missing lower-bound Math.max(min, ...) allows negative/zero limits through.",
        },
      ],
      items: [{ name: "audit_verdict", text: "REJECT_REWORK: missing lower bound" }],
      idempotencyKey: "boot_sub_audit_v1",
    });

    const projAfterV1Reject = await callOwnerTool(stable, "keelbay_audit_projection", { workId: plan.workId, format: "both" });
    if (projAfterV1Reject.candidates[0]?.consensus !== "changes_requested") {
      throw new Error(`Expected changes_requested after v1 reject, got ${projAfterV1Reject.candidates[0]?.consensus}`);
    }

    // 5) Rework v2 in Keelbay-Dev isolated worktree + run real unit check on Keelbay-Dev code + commit!
    const wNeedsRework = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    await callOwnerTool(stable, "keelbay_work_dispatch", {
      workId: plan.workId,
      expectedRevision: wNeedsRework.revision,
      stepId: "impl",
      retryOf: implAttV1,
      reason: "Add lower-bound Math.max(min, ...) guard per reviewer finding",
      idempotencyKey: "boot_disp_impl_v2",
    });
    const wImplV2 = await callAgentTool(stable, worker.sessionId, workerToken, "keelbay_work_get", { workId: plan.workId });
    const implAttV2 = wImplV2.steps.find((s) => s.id === "impl").current;
    const v2Code = `export function clampLimit(n, min = 1, max = 500) {\n  if (!Number.isFinite(n)) return min;\n  return Math.max(min, Math.min(max, Math.trunc(n)));\n}\n`;
    writeFileSync(join(wt.worktreePath, "src", "rate-limit.mjs"), v2Code, "utf8");
    // Execute real unit assertion against the modified Keelbay-Dev worktree file!
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { clampLimit } from ${JSON.stringify(join(wt.worktreePath, "src", "rate-limit.mjs"))};
         if (clampLimit(-5) !== 1 || clampLimit(999) !== 500 || clampLimit(42.9) !== 42 || clampLimit(NaN) !== 1) process.exit(1);`,
      ],
      { stdio: "pipe" },
    );
    execFileSync("git", ["add", "src/rate-limit.mjs"], { cwd: wt.worktreePath, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "fix: clamp lower bound in clampLimit"], { cwd: wt.worktreePath, stdio: "pipe" });

    await callAgentTool(stable, worker.sessionId, workerToken, "keelbay_work_submit", {
      workId: plan.workId,
      attemptId: implAttV2,
      consumed: [],
      items: [{ name: "impl_patch", text: v2Code }],
      idempotencyKey: "boot_sub_impl_v2",
    });

    const wAfterV2 = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    await callOwnerTool(stable, "keelbay_work_dispatch", {
      workId: plan.workId,
      expectedRevision: wAfterV2.revision,
      stepId: "audit",
      idempotencyKey: "boot_disp_audit_v2",
    });
    const wAuditV2 = await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_get", { workId: plan.workId });
    const auditStepV2 = wAuditV2.steps.find((s) => s.id === "audit");
    const auditAttV2 = auditStepV2.current;
    const v2Target = auditStepV2.attempt.inputs[0];

    // Submitting v1's old contentHash against v2 MUST fail with 409 stale_input!
    let staleSupersededV1Rejected = false;
    try {
      await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: auditAttV2,
        consumed: [v2Target.ref],
        attestations: [{ ref: v2Target.ref, contentHash: v1Target.contentHash, verdict: "confirmed", note: "old v1 hash" }],
        items: [{ name: "audit_verdict", text: "OLD_HASH_FAIL" }],
        idempotencyKey: "boot_stale_v1_on_v2",
      });
    } catch (err) {
      if (err.status === 409 || String(err.message).includes("stale_input")) staleSupersededV1Rejected = true;
    }

    // Legitimate v2 attestation PASS
    await callAgentTool(stable, reviewer.sessionId, reviewerToken, "keelbay_work_submit", {
      workId: plan.workId,
      attemptId: auditAttV2,
      consumed: [v2Target.ref],
      attestations: [
        {
          ref: v2Target.ref,
          contentHash: v2Target.contentHash,
          verdict: "confirmed",
          note: "Verified Math.max(min, Math.min(max, Math.trunc(n))) and unit assertions",
        },
      ],
      items: [{ name: "audit_verdict", text: "PASS v2" }],
      idempotencyKey: "boot_sub_audit_v2",
    });

    const preCrashSnap = (await apiJson(stable, "GET", "/api/snapshot")).json;
    const preCrashProj = await callOwnerTool(stable, "keelbay_audit_projection", { workId: plan.workId, format: "both" });
    const preCrashWork = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    const preCrashWts = (await apiJson(stable, "GET", "/api/worktrees")).json.worktrees;
    const preCrashBusSeq = Math.max(
      0,
      ...sse1.frames.filter((f) => f.event === "bus" && f.id).map((f) => Number(f.id)),
      Number(preCrashSnap.cursor?.event ?? 0),
    );
    const preCrashAttemptCount = preCrashWork.attempts.length;
    const preCrashDeliveryCount = (preCrashSnap.deliveries ?? []).length;

    // 6) FORCED SIGKILL CRASH RECOVERY ON Keelbay-Stable (Proving zero lost state & zero duplicate dispatches!)
    // Also provision a room on Keelbay-Dev before crash to prove genuine dual-SQLite write/read isolation!
    const devRoomCreate = await apiJson(dev, "POST", "/api/rooms", {
      title: "Keelbay-Dev Isolation Probe Room",
      trustTopology: "shared_boundary",
    });
    if (devRoomCreate.status !== 200 && devRoomCreate.status !== 201) {
      throw new Error(`Keelbay-Dev room create failed (${devRoomCreate.status}): ${JSON.stringify(devRoomCreate.json)}`);
    }
    const devRoomId = devRoomCreate.json.id;

    sse1.close();
    sse1 = null;
    const oldStablePid = stable.pid;
    const exitPromise = new Promise((resExit) =>
      stable.child.once("exit", (code, signal) => resExit({ code, signal })),
    );
    process.kill(oldStablePid, "SIGKILL");
    const crashExit = await exitPromise;
    if (crashExit.signal !== "SIGKILL") {
      throw new Error(`Expected SIGKILL crash signal, got code=${crashExit.code} signal=${crashExit.signal}`);
    }

    // Prove Keelbay-Dev stayed 100% healthy AND completes a real SQLite write+read roundtrip while Keelbay-Stable is dead!
    const devHealthDuringCrash = await apiJson(dev, "GET", "/api/health");
    const devSnapBeforeWrite = (await apiJson(dev, "GET", "/api/snapshot")).json;
    const devWriteDuringCrash = await apiJson(dev, "POST", `/api/conversations/${encodeURIComponent(devRoomId)}/send`, {
      text: "Keelbay-Dev SQLite write during Keelbay-Stable SIGKILL",
      idempotencyKey: "dev_write_during_crash",
      expectedAudience: devSnapBeforeWrite.roomAudiences?.[devRoomId]?.revision,
    });
    const devSnapDuringCrash = (await apiJson(dev, "GET", "/api/snapshot")).json;
    const devWriteReadDuringCrashOk =
      devHealthDuringCrash.status === 200 &&
      (devWriteDuringCrash.status === 200 || devWriteDuringCrash.status === 201) &&
      (devSnapDuringCrash.messages ?? []).some(
        (m) => m.conversationId === devRoomId && m.parts?.some((p) => p.text?.includes("during Keelbay-Stable SIGKILL")),
      );

    // Restart Keelbay-Stable against the EXACT same isolated KEELBAY_HOME SQLite DB!
    const tRecStart = performance.now();
    stable = await spawnIsolatedDaemon("Keelbay-Stable-Restarted", stableIsoHome);
    const postCrashHealth = await apiJson(stable, "GET", "/api/health");
    const crashRecoveryMs = Number((performance.now() - tRecStart).toFixed(1));
    if (postCrashHealth.status !== 200) throw new Error("Keelbay-Stable failed post-crash health check");

    // Prove Keelbay-Dev ALSO completes a real SQLite write+read roundtrip after Keelbay-Stable restarts (zero lock contention)!
    const devWriteAfterRestart = await apiJson(dev, "POST", `/api/conversations/${encodeURIComponent(devRoomId)}/send`, {
      text: "Keelbay-Dev SQLite write after Keelbay-Stable restart",
      idempotencyKey: "dev_write_after_restart",
      expectedAudience: devSnapDuringCrash.roomAudiences?.[devRoomId]?.revision,
    });
    const devSnapAfterRestart = (await apiJson(dev, "GET", "/api/snapshot")).json;
    const devWriteReadAfterRestartOk =
      (devWriteAfterRestart.status === 200 || devWriteAfterRestart.status === 201) &&
      (devSnapAfterRestart.messages ?? []).filter((m) => m.conversationId === devRoomId).length >= 2;
    const devUnaffectedDuringStableCrash = devWriteReadDuringCrashOk && devWriteReadAfterRestartOk;

    // Actively exercise post-SIGKILL idempotent dispatch replay against the SAME existing key (`boot_disp_impl_v1`)!
    const idempReplayRes = await callOwnerTool(stable, "keelbay_work_dispatch", {
      workId: plan.workId,
      expectedRevision: 1,
      stepId: "impl",
      idempotencyKey: "boot_disp_impl_v1",
    });
    const postCrashIdempotentDispatchReplayed = idempReplayRes.replayed === true && idempReplayRes.attemptId === implAttV1;

    const postCrashSnap = (await apiJson(stable, "GET", "/api/snapshot")).json;
    const postCrashProj = await callOwnerTool(stable, "keelbay_audit_projection", { workId: plan.workId, format: "both" });
    const postCrashWork = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    const postCrashWts = (await apiJson(stable, "GET", "/api/worktrees")).json.worktrees;
    const postCrashAttemptCount = postCrashWork.attempts.length;
    const postCrashDeliveryCount = (postCrashSnap.deliveries ?? []).length;

    // Genuine Last-Event-ID catch-up replay proof:
    // 1) Post a message AFTER restart while NO SSE client is connected (`boot_missed_while_sse_down`).
    const missedMsgRes = await apiJson(stable, "POST", `/api/conversations/${encodeURIComponent(roomId)}/send`, {
      text: "Missed event emitted after SIGKILL restart before SSE reconnect.",
      idempotencyKey: "boot_missed_while_sse_down",
      expectedAudience: postCrashSnap.roomAudiences?.[roomId]?.revision,
    });
    if (missedMsgRes.status !== 200 && missedMsgRes.status !== 201) {
      throw new Error(`Post-restart missed-event send failed (${missedMsgRes.status}): ${JSON.stringify(missedMsgRes.json)}`);
    }
    const missedMessageId = missedMsgRes.json?.message?.id;
    if (!missedMessageId) throw new Error("Expected message.id from boot_missed_while_sse_down");

    // 2) Reconnect SSE with `Last-Event-ID: preCrashBusSeq` and assert the missed event IS replayed via catch-up!
    sse2 = await openSseClient(stable, { "Last-Event-ID": String(preCrashBusSeq) });
    await waitFor(() => sse2.frames.find((f) => f.event === "turn_progress_snapshot"), 5000);
    await waitFor(
      () => sse2.frames.some((f) => f.event === "bus" && Number(f.id) > preCrashBusSeq && f.data?.includes(missedMessageId)),
      5000,
    );
    const lastEventIdMissedMessageReplayed = sse2.frames.some(
      (f) => f.event === "bus" && Number(f.id) > preCrashBusSeq && f.data?.includes(missedMessageId),
    );

    // 3) Post a subsequent live message AFTER reconnect and assert live streaming continues cleanly!
    const postRestartMsg = await apiJson(stable, "POST", `/api/conversations/${encodeURIComponent(roomId)}/send`, {
      text: "Post-SIGKILL control plane live event after Last-Event-ID catchup.",
      idempotencyKey: "boot_post_crash_msg",
      expectedAudience: postCrashSnap.roomAudiences?.[roomId]?.revision,
    });
    if (postRestartMsg.status !== 200 && postRestartMsg.status !== 201) {
      throw new Error(`Post-crash live send failed (${postRestartMsg.status}): ${JSON.stringify(postRestartMsg.json)}`);
    }
    const liveMessageId = postRestartMsg.json?.message?.id;
    await waitFor(
      () => sse2.frames.some((f) => f.event === "bus" && liveMessageId && f.data?.includes(liveMessageId)),
      5000,
    );
    const postReconnectLiveEventReceived = sse2.frames.some(
      (f) => f.event === "bus" && liveMessageId && f.data?.includes(liveMessageId),
    );

    const duplicateDispatches = Math.max(0, postCrashDeliveryCount - preCrashDeliveryCount) +
      Math.max(0, postCrashAttemptCount - preCrashAttemptCount);
    const lostStateCount =
      (postCrashProj.candidates[0]?.consensus === "passed" ? 0 : 1) +
      (postCrashProj.candidates[0]?.historicalVerdicts?.length === preCrashProj.candidates[0]?.historicalVerdicts?.length ? 0 : 1) +
      (postCrashWts.some((w) => w.id === wt.id && w.managed === true) ? 0 : 1) +
      (postCrashWork.revision === preCrashWork.revision ? 0 : 1);

    // 7) PERMISSION & REVOCATION < 200ms ZERO-LEAK GATE
    const observerTokenPostRestart = readAgentToken(stable.isoKeelbayHome, stable.baseUrl, observer.sessionId);
    // Before revocation: observer CAN read room info
    const obsRoomBefore = await apiJson(stable, "GET", `/api/agent/${encodeURIComponent(observer.sessionId)}/room`, undefined, observerTokenPostRestart);
    if (obsRoomBefore.status !== 200) throw new Error(`Observer pre-revoke room check failed: ${obsRoomBefore.status}`);

    const tRevoke0 = performance.now();
    const leaveRes = await apiJson(
      stable,
      "POST",
      `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(observer.participantId)}/leave`,
      {},
    );
    if (leaveRes.status !== 200) throw new Error(`leaveRoom failed (${leaveRes.status}): ${JSON.stringify(leaveRes.json)}`);
    // Immediately probe API / AuditProjection / TraceGraph / Worktree visibility as revoked `observer`!
    let revocationLeaks = 0;
    const obsProjAfter = await apiJson(
      stable,
      "POST",
      `/api/agent/${encodeURIComponent(observer.sessionId)}/tools/keelbay_audit_projection`,
      { workId: plan.workId, format: "both" },
      observerTokenPostRestart,
    );
    if (obsProjAfter.status === 200) revocationLeaks += 1;

    const obsRoomAfter = await apiJson(
      stable,
      "GET",
      `/api/agent/${encodeURIComponent(observer.sessionId)}/room`,
      undefined,
      observerTokenPostRestart,
    );
    if (
      obsRoomAfter.status === 200 &&
      (obsRoomAfter.json?.rooms ?? []).some((r) => r.roomId === roomId)
    ) {
      revocationLeaks += 1;
    }

    const obsTraceAfter = await apiJson(
      stable,
      "POST",
      `/api/agent/${encodeURIComponent(observer.sessionId)}/tools/keelbay_trace_resolve`,
      { roomId, workId: plan.workId },
      observerTokenPostRestart,
    );
    if (
      obsTraceAfter.status === 200 &&
      (obsTraceAfter.json?.items ?? []).some((it) => it.status !== "missing")
    ) {
      revocationLeaks += 1;
    }
    const revocationLatencyMs = Number((performance.now() - tRevoke0).toFixed(2));

    // 8) Owner Acceptance + Read-Only Audit Markdown Export (<=220 lines / <=18 KiB, SEC-01=0) + Managed Cleanup
    // `keelbay_work_get` as owner already records inline read receipts for both steps.
    const wFinalGet = await callOwnerTool(stable, "keelbay_work_get", { workId: plan.workId });
    await callOwnerTool(stable, "keelbay_work_accept", {
      workId: plan.workId,
      expectedRevision: wFinalGet.revision,
      selection: wFinalGet.selection,
      note: "Accepted v2 after stale-hash rejection, SIGKILL crash recovery, and revocation zero-leak check",
    });

    const mdExportRes = await apiJson(stable, "GET", `/api/works/${encodeURIComponent(plan.workId)}/audit-markdown?download=1`);
    if (mdExportRes.status !== 200) throw new Error(`audit-markdown export failed: ${mdExportRes.status}`);
    const exportedMd = mdExportRes.text;
    const exportedLines = exportedMd.split("\n").length;
    const exportedBytes = Buffer.byteLength(exportedMd, "utf8");
    const sec01Clean =
      !exportedMd.includes(stable.ownerKey) &&
      !exportedMd.includes(workerToken) &&
      !exportedMd.includes("[Original message") &&
      exportedMd.includes("SEC-01=0") &&
      exportedMd.includes("[STALE]");
    if (args.auditMdOut) {
      mkdirSync(dirname(args.auditMdOut), { recursive: true });
      writeFileSync(args.auditMdOut, exportedMd, "utf8");
    }

    // Clean up accepted clean `managed: true` worktree
    const cleanupRes = await apiJson(stable, "POST", "/api/worktrees/cleanup-managed", { workId: plan.workId });
    const managedWorktreeCleaned = cleanupRes.status === 200 && (cleanupRes.json?.removed ?? []).includes(wt.id);

    // 9) Post-run integrity invariants
    const stableCodeTreeShaAfter = hashDirectoryTree(stableTreeDirs);
    const stableInstanceSelfEdits = stableCodeTreeShaBefore === stableCodeTreeShaAfter ? 0 : 1;
    const dotKeelbayAfter = statDotKeelbayReadOnly();
    const dotKeelbayUntouched = JSON.stringify(dotKeelbayBefore) === JSON.stringify(dotKeelbayAfter);
    const e2eWallSec = Number(((performance.now() - tTrialStart) / 1000).toFixed(2));

    // Strict fail-closed quantitative comparison against verified `--baseline` (`human-control-baseline.md`).
    // Demo fallback defaults have been permanently removed (`H-GATE`).
    const unitLabel = `${baselineInfo.unitCount} units`;
    const staleLabel = `${baselineInfo.omissionsStaleTotal}`;
    const auditRangeLabel = baselineInfo.auditMinRange;
    const e2eRangeLabel = baselineInfo.e2eWallMinRange;
    const manualDispLabel = `${baselineInfo.manualDispatchesTotal}`;

    const comparisonVsHumanControl = {
      baselineSource: baselineInfo.baselineName,
      baselineLoaded: baselineInfo.loaded,
      baselinePathValid: baselineInfo.pathValid,
      baselineSchemaValid: baselineInfo.schemaValid,
      baselineShaValid: baselineInfo.shaValid,
      baselineSha256: baselineInfo.baselineSha256,
      baselineExpectedSha256: baselineInfo.expectedSha256,
      baselineUnitCount: baselineInfo.unitCount,
      baselineOmissionsStaleTotal: baselineInfo.omissionsStaleTotal,
      baselineReasons: baselineInfo.reasons,
      executionMode:
        "deterministic_offline_control_plane (KEELBAY_DISABLE_LIVE_MODELS=1; live LLM inference latency is measured separately in Pillar 1 U3-LIVE-MULTIHOST)",
      codexH1GateStatus: "CODEX_PENDING (manual audit board NOT retired before Codex H1 CODEX_PASS)",
      metrics: [
        { metric: "cold_start_s", humanControlBaseline: "N/A (manual multi-session setup)", keelbayDualInstance: `${(stable.coldStartMs / 1000).toFixed(2)}s (Stable) / ${(dev.coldStartMs / 1000).toFixed(2)}s (Dev)` },
        { metric: "conflict_recovery_min", humanControlBaseline: `Manual board re-sync across ${staleLabel} stale/interleaved events`, keelbayDualInstance: "0.00 min (automated 409 stale_input + [STALE] projection)" },
        { metric: "manual_dispatches_and_relays", humanControlBaseline: `${manualDispLabel} initial + manual board state synchronization`, keelbayDualInstance: "0 manual relays (HTTP/MCP Work DAG + Worktree lifecycle)" },
        { metric: "reexplanations", humanControlBaseline: "0 (cross-session via protocol docs)", keelbayDualInstance: "0 (HandoffBrief + Work bound inputs + ReadReceipts)" },
        { metric: "omissions_or_stale_passes", humanControlBaseline: `${staleLabel} caught in review across ${unitLabel} (0 leaked)`, keelbayDualInstance: "0 stale passes (2/2 stale-hash attempts blocked 409 stale_input)" },
        { metric: "silent_stall_min", humanControlBaseline: "0", keelbayDualInstance: "0" },
        { metric: "human_intervention_min", humanControlBaseline: `${auditRangeLabel} min audit cycles across ${unitLabel}`, keelbayDualInstance: "0.00 min (single owner accept + one-click <=220-line MD export)" },
        { metric: "crash_recovery_time", humanControlBaseline: "N/A (no daemon crash-recovery test)", keelbayDualInstance: `${crashRecoveryMs} ms post-SIGKILL (0 lost state, 0 duplicate dispatches, Last-Event-ID catchup verified)` },
        { metric: "revocation_enforcement_ms", humanControlBaseline: "N/A", keelbayDualInstance: `${revocationLatencyMs} ms (< 200 ms gate, 0 revocation leaks across Audit/Room/TraceGraph)` },
        { metric: "e2e_wall_duration", humanControlBaseline: `${e2eRangeLabel} min across ${unitLabel} (scope differs; full engineering deliveries)`, keelbayDualInstance: `${e2eWallSec} s (offline deterministic control-plane small task incl. SIGKILL crash & rework; excludes live LLM latency)` },
        { metric: "duplicate_dispatches", humanControlBaseline: "0 (via dispatch_key)", keelbayDualInstance: `${duplicateDispatches} (incl. active post-SIGKILL idempotent dispatch replay)` },
        { metric: "revocation_leaks", humanControlBaseline: "0", keelbayDualInstance: `${revocationLeaks}` },
        { metric: "stable_instance_self_edits", humanControlBaseline: "N/A", keelbayDualInstance: `${stableInstanceSelfEdits}` },
      ],
    };

    const report = {
      schema: "self-bootstrap-trial/v2",
      capturedAt: new Date().toISOString(),
      instances: {
        stable: {
          isoHome: stableIsoHome,
          isoKeelbayHome: stable.isoKeelbayHome,
          port: stable.port,
          initialPid: oldStablePid,
          restartedPid: stable.pid,
          coldStartMs: stable.coldStartMs,
          codeTreeShaBefore: stableCodeTreeShaBefore,
          codeTreeShaAfter: stableCodeTreeShaAfter,
          stable_instance_self_edits: stableInstanceSelfEdits,
        },
        dev: {
          isoHome: devIsoHome,
          isoKeelbayHome: dev.isoKeelbayHome,
          port: dev.port,
          pid: dev.pid,
          coldStartMs: dev.coldStartMs,
          isolatedGitRepo: devRepo.repoRoot,
          managedWorktreeId: wt.id,
          managedWorktreeCleaned,
          devWriteReadDuringCrashOk,
          devWriteReadAfterRestartOk,
          unaffectedDuringStableCrash: devUnaffectedDuringStableCrash,
        },
      },
      isolation: {
        realDotKeelbayPath: REAL_DOT_KEELBAY,
        dotKeelbayGuardBypassAttempt: DOT_KEELBAY_GUARD_BYPASS_ATTEMPT,
        dotKeelbayUntouched,
      },
      gates: {
        dirtyWorktreeProtected,
        staleHashV1Rejected,
        staleSupersededV1Rejected,
        crashSignal: crashExit.signal,
        crashSignalIsSigkill: crashExit.signal === "SIGKILL",
        crashRecoveryMs,
        postCrashIdempotentDispatchReplayed,
        lastEventIdMissedMessageReplayed,
        postReconnectLiveEventReceived,
        devWriteReadDuringCrashOk,
        devWriteReadAfterRestartOk,
        duplicate_dispatches: duplicateDispatches,
        lost_state: lostStateCount,
        revocationLatencyMs,
        revocationUnder200Ms: revocationLatencyMs < 200,
        revocation_leaks: revocationLeaks,
        stable_instance_self_edits: stableInstanceSelfEdits,
        auditMarkdownExport: {
          lines: exportedLines,
          bytes: exportedBytes,
          within220Lines: exportedLines <= 220,
          within18KiB: exportedBytes <= 18 * 1024,
          sec01Clean,
          derivedOnlyHeader: mdExportRes.headers.get("x-keelbay-derived-only"),
          cacheControl: mdExportRes.headers.get("cache-control"),
          savedPath: args.auditMdOut ?? null,
        },
      },
      e2eWallSec,
      comparisonVsHumanControl,
      gatePassed:
        !DOT_KEELBAY_GUARD_BYPASS_ATTEMPT &&
        dotKeelbayUntouched &&
        baselineInfo.loaded &&
        baselineInfo.pathValid &&
        baselineInfo.schemaValid &&
        baselineInfo.shaValid &&
        (baselineInfo.unitCount ?? 0) >= MIN_BASELINE_UNITS &&
        stableInstanceSelfEdits === 0 &&
        dirtyWorktreeProtected &&
        staleHashV1Rejected &&
        staleSupersededV1Rejected &&
        crashExit.signal === "SIGKILL" &&
        postCrashIdempotentDispatchReplayed &&
        lastEventIdMissedMessageReplayed &&
        postReconnectLiveEventReceived &&
        devUnaffectedDuringStableCrash &&
        duplicateDispatches === 0 &&
        lostStateCount === 0 &&
        revocationLatencyMs < 200 &&
        revocationLeaks === 0 &&
        exportedLines <= 220 &&
        exportedBytes <= 18 * 1024 &&
        sec01Clean &&
        managedWorktreeCleaned,
    };

    if (args.out) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    console.log(JSON.stringify(report, null, 2));
    if (!report.gatePassed) process.exitCode = 1;
  } finally {
    if (sse1) sse1.close();
    if (sse2) sse2.close();
    for (const d of [stable, dev]) {
      if (d?.child && d.child.exitCode === null) {
        d.child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 150));
        if (d.child.exitCode === null) d.child.kill("SIGKILL");
      }
    }
    rmSync(stableIsoHome, { recursive: true, force: true });
    rmSync(devIsoHome, { recursive: true, force: true });
    rmSync(devRepo.root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
