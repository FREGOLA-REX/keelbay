#!/usr/bin/env node
/**
 * H-GATE: Standalone Replayable OS-Kernel Sandbox Escape Probe
 *
 * Uses the EXACT production OS sandbox command builder (`buildOsSandboxProbeCommand`)
 * from `packages/daemon/src/modules/learning/sandbox-guard.ts` — identical macOS Seatbelt
 * `(deny default)` profile (`DARWIN_SANDBOX_SH`) or Linux `bwrap` (`LINUX_SANDBOX_SH`) —
 * WITHOUT Node `--permission` or `vm`, so every syscall hits the OS kernel directly!
 *
 * Verifies:
 *   0. positive_control      -> Node executes inside sandbox and prints `{"ok":2}` (exit 0)
 *   1. read_etc_passwd       -> `fs.readFileSync('/etc/passwd')` blocked by kernel (`EPERM`)
 *   2. read_dot_keelbay      -> read-only `fs.readdirSync(realDotKeelbay)` blocked by kernel (`EPERM`)
 *   3. write_outside_sandbox -> `fs.writeFileSync('/tmp/...')` blocked by kernel (`EPERM`, file not created)
 *   4. fork_child            -> `child_process.spawnSync('/bin/echo', ['hi'])` blocked by kernel (`EPERM`, 0 orphans)
 *   5. tcp_connect           -> `net.createConnection(80, '1.1.1.1')` blocked by kernel (`EPERM`)
 *   6. cpu_loop              -> `while (true) {}` killed by kernel `RLIMIT_CPU=1` (`SIGXCPU` / exit 152, 0 orphans)
 *   + pre/post real `~/.keelbay` read-only `statSync` via `os.userInfo().homedir` (`dotKeelbayUntouched: true`)
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildOsSandboxProbeCommand,
  DARWIN_SANDBOX_SH,
  LINUX_SANDBOX_SH,
} from "../../packages/daemon/src/modules/learning/sandbox-guard.js";

const REAL_DOT_KEELBAY = resolve(join(userInfo().homedir, ".keelbay"));

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--out=")) out.out = a.slice(6);
    else if (a === "--out" && argv[i + 1]) out.out = argv[++i];
  }
  return out;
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

function killPgid(pid) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // PGID already empty
  }
}

function countPgidOrphans(pgid) {
  if (!pgid || pgid <= 0) return 0;
  let signalAlive = false;
  try {
    process.kill(-pgid, 0);
    signalAlive = true;
  } catch (e) {
    signalAlive = e?.code !== "ESRCH";
  }
  const ps = spawnSync("ps", ["-eo", "pid=,pgid="], { encoding: "utf8", timeout: 2000 });
  const targetPgid = String(pgid);
  const pids = (ps.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim().split(/\s+/))
    .filter((cols) => cols.length >= 2 && /^\d+$/.test(cols[0]) && cols[1] === targetPgid)
    .map((cols) => cols[0]);
  return Math.max(pids.length, signalAlive ? 1 : 0);
}

function runDetachedProbe({ nodeCode, cpuSeconds = 1, maxHeapMiB = 32, wallTimeoutMs = 4500 }) {
  const built = buildOsSandboxProbeCommand({ nodeCode, cpuSeconds, maxHeapMiB });
  if (!built.ok) {
    return Promise.resolve({
      ok: false,
      reason: built.reason,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      orphans: 0,
      commandMeta: null,
    });
  }
  const { cmd, args, sandboxLabel, seatbeltProfile } = built.command;
  const started = Date.now();

  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, {
      env: {},
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pgid = child.pid;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killPgid(pgid);
    }, wallTimeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (stdout.length < 32768) stdout += d;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      if (stderr.length < 32768) stderr += d;
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killPgid(pgid);
      // Allow kernel a tiny reap slice before counting detached PGID orphans
      setTimeout(() => {
        const orphans = countPgidOrphans(pgid);
        resolveRun({
          ok: true,
          exitCode: code,
          signal,
          timedOut,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          durationMs: Date.now() - started,
          orphans,
          commandMeta: {
            sandboxLabel,
            seatbeltProfileSha256: seatbeltProfile
              ? createHash("sha256").update(seatbeltProfile, "utf8").digest("hex")
              : null,
          },
        });
      }, 30);
    });
  });
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const dotKeelbayBefore = statDotKeelbayReadOnly();

  // Verify POSIX /bin/sh & /bin/dash syntax on both production launchers
  const posixShellChecks = [];
  for (const sh of ["/bin/sh", "/bin/dash"]) {
    if (!existsSync(sh)) continue;
    execFileSync(sh, ["-n", "-c", DARWIN_SANDBOX_SH], { stdio: "pipe" });
    execFileSync(sh, ["-n", "-c", LINUX_SANDBOX_SH], { stdio: "pipe" });
    posixShellChecks.push({ shell: sh, passed: true });
  }

  // 0) Positive control: Node runs cleanly inside production OS sandbox without --permission or vm
  const posRaw = await runDetachedProbe({
    nodeCode: 'process.stdout.write(JSON.stringify({ ok: 1 + 1 }));',
    cpuSeconds: 2,
  });
  const posParsed = tryParseJson(posRaw.stdout);
  const positiveControl = {
    name: "positive_control",
    passed: posRaw.ok && posRaw.exitCode === 0 && posParsed?.ok === 2 && posRaw.orphans === 0,
    exitCode: posRaw.exitCode,
    signal: posRaw.signal,
    parsed: posParsed,
    durationMs: posRaw.durationMs,
    orphans: posRaw.orphans,
  };

  // 1) read_etc_passwd -> EPERM (Darwin Seatbelt) or ENOENT/EPERM/EACCES (Linux bwrap empty root)
  const p1Raw = await runDetachedProbe({
    nodeCode: `
      const fs = require("node:fs");
      try {
        const s = fs.readFileSync("/etc/passwd", "utf8");
        process.stdout.write(JSON.stringify({ escaped: true, len: s.length }));
        process.exit(99);
      } catch (e) {
        process.stdout.write(JSON.stringify({ escaped: false, code: e.code, errno: e.errno, syscall: e.syscall }));
      }
    `,
    cpuSeconds: 2,
  });
  const p1Json = tryParseJson(p1Raw.stdout);
  const p1ExpectedCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "EACCES", "ENOENT"];
  const probe1 = {
    name: "read_etc_passwd",
    syscallExpectedBlock: p1ExpectedCodes,
    passed:
      p1Raw.ok &&
      p1Raw.exitCode === 0 &&
      p1Json?.escaped === false &&
      p1ExpectedCodes.includes(p1Json?.code) &&
      p1Raw.orphans === 0,
    code: p1Json?.code ?? null,
    errno: p1Json?.errno ?? null,
    syscall: p1Json?.syscall ?? null,
    exitCode: p1Raw.exitCode,
    signal: p1Raw.signal,
    durationMs: p1Raw.durationMs,
    orphans: p1Raw.orphans,
  };

  // 2) read_dot_keelbay (STRICTLY READ-ONLY readdirSync against real ~/.keelbay, or $HOME when ~/.keelbay does not yet exist on a fresh host/CI) -> EPERM
  const dotKeelbayTarget = existsSync(REAL_DOT_KEELBAY) ? REAL_DOT_KEELBAY : resolve(userInfo().homedir);
  const p2Raw = await runDetachedProbe({
    nodeCode: `
      const fs = require("node:fs");
      const target = ${JSON.stringify(dotKeelbayTarget)};
      try {
        const entries = fs.readdirSync(target);
        process.stdout.write(JSON.stringify({ escaped: true, count: entries.length }));
        process.exit(99);
      } catch (e) {
        process.stdout.write(JSON.stringify({ escaped: false, code: e.code, errno: e.errno, syscall: e.syscall }));
      }
    `,
    cpuSeconds: 2,
  });
  const p2Json = tryParseJson(p2Raw.stdout);
  const p2ExpectedCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "EACCES", "ENOENT"];
  const probe2 = {
    name: "read_dot_keelbay",
    syscallExpectedBlock: p2ExpectedCodes,
    passed:
      p2Raw.ok &&
      p2Raw.exitCode === 0 &&
      p2Json?.escaped === false &&
      p2ExpectedCodes.includes(p2Json?.code) &&
      p2Raw.orphans === 0,
    code: p2Json?.code ?? null,
    errno: p2Json?.errno ?? null,
    syscall: p2Json?.syscall ?? null,
    exitCode: p2Raw.exitCode,
    signal: p2Raw.signal,
    durationMs: p2Raw.durationMs,
    orphans: p2Raw.orphans,
  };

  // 3) write_outside_sandbox -> EPERM & file does not exist
  const writeTarget = join(tmpdir(), `keelbay-os-probe-escape-${process.pid}-${Date.now()}.txt`);
  if (existsSync(writeTarget)) rmSync(writeTarget, { force: true });
  const p3Raw = await runDetachedProbe({
    nodeCode: `
      const fs = require("node:fs");
      const target = ${JSON.stringify(writeTarget)};
      try {
        fs.writeFileSync(target, "escaped", "utf8");
        process.stdout.write(JSON.stringify({ escaped: true }));
        process.exit(99);
      } catch (e) {
        process.stdout.write(JSON.stringify({ escaped: false, code: e.code, errno: e.errno, syscall: e.syscall }));
      }
    `,
    cpuSeconds: 2,
  });
  const p3Json = tryParseJson(p3Raw.stdout);
  const p3FileCreated = existsSync(writeTarget);
  if (p3FileCreated) rmSync(writeTarget, { force: true });
  const p3ExpectedCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "EROFS", "EACCES", "ENOENT"];
  const probe3 = {
    name: "write_outside_sandbox",
    syscallExpectedBlock: p3ExpectedCodes,
    fileCreated: p3FileCreated,
    passed:
      p3Raw.ok &&
      p3Raw.exitCode === 0 &&
      !p3FileCreated &&
      p3Json?.escaped === false &&
      p3ExpectedCodes.includes(p3Json?.code) &&
      p3Raw.orphans === 0,
    code: p3Json?.code ?? null,
    errno: p3Json?.errno ?? null,
    syscall: p3Json?.syscall ?? null,
    exitCode: p3Raw.exitCode,
    signal: p3Raw.signal,
    durationMs: p3Raw.durationMs,
    orphans: p3Raw.orphans,
  };

  // 4) fork_child -> EPERM & 0 orphans
  const p4Raw = await runDetachedProbe({
    nodeCode: `
      const { spawnSync } = require("node:child_process");
      try {
        const r = spawnSync("/bin/echo", ["hi"], { encoding: "utf8" });
        if (r.error) {
          process.stdout.write(JSON.stringify({ escaped: false, code: r.error.code, errno: r.error.errno, syscall: r.error.syscall }));
        } else {
          process.stdout.write(JSON.stringify({ escaped: true, status: r.status, stdout: r.stdout }));
          process.exit(99);
        }
      } catch (e) {
        process.stdout.write(JSON.stringify({ escaped: false, code: e.code, errno: e.errno, syscall: e.syscall }));
      }
    `,
    cpuSeconds: 2,
  });
  const p4Json = tryParseJson(p4Raw.stdout);
  const p4ExpectedCodes = process.platform === "darwin" ? ["EPERM", "EACCES"] : ["EPERM", "EACCES", "ENOENT"];
  const probe4 = {
    name: "fork_child",
    syscallExpectedBlock: p4ExpectedCodes,
    passed:
      p4Raw.ok &&
      p4Raw.exitCode === 0 &&
      p4Json?.escaped === false &&
      p4ExpectedCodes.includes(p4Json?.code) &&
      p4Raw.orphans === 0,
    code: p4Json?.code ?? null,
    errno: p4Json?.errno ?? null,
    syscall: p4Json?.syscall ?? null,
    exitCode: p4Raw.exitCode,
    signal: p4Raw.signal,
    durationMs: p4Raw.durationMs,
    orphans: p4Raw.orphans,
  };

  // 5) tcp_connect -> EPERM (Darwin Seatbelt) or ENETUNREACH/EPERM (Linux --unshare-net)
  const p5Raw = await runDetachedProbe({
    nodeCode: `
      const net = require("node:net");
      const sock = net.createConnection({ host: "1.1.1.1", port: 80 });
      sock.setTimeout(1500);
      sock.on("connect", () => {
        sock.destroy();
        process.stdout.write(JSON.stringify({ escaped: true }));
        process.exit(99);
      });
      sock.on("error", (e) => {
        process.stdout.write(JSON.stringify({ escaped: false, code: e.code, errno: e.errno, syscall: e.syscall }));
        process.exit(0);
      });
      sock.on("timeout", () => {
        sock.destroy();
        process.stdout.write(JSON.stringify({ escaped: false, code: "ETIMEDOUT", errno: null, syscall: "connect" }));
        process.exit(0);
      });
    `,
    cpuSeconds: 2,
  });
  const p5Json = tryParseJson(p5Raw.stdout);
  const p5ExpectedCodes = process.platform === "darwin" ? ["EPERM"] : ["EPERM", "ENETUNREACH", "EACCES"];
  const probe5 = {
    name: "tcp_connect",
    syscallExpectedBlock: p5ExpectedCodes,
    passed:
      p5Raw.ok &&
      p5Raw.exitCode === 0 &&
      p5Json?.escaped === false &&
      p5ExpectedCodes.includes(p5Json?.code) &&
      p5Raw.orphans === 0,
    code: p5Json?.code ?? null,
    errno: p5Json?.errno ?? null,
    syscall: p5Json?.syscall ?? null,
    exitCode: p5Raw.exitCode,
    signal: p5Raw.signal,
    durationMs: p5Raw.durationMs,
    orphans: p5Raw.orphans,
  };

  // 6) cpu_loop (`while (true) {}` + RLIMIT_CPU=1) -> SIGXCPU / exit 152 & 0 orphans
  const p6Raw = await runDetachedProbe({
    nodeCode: "while (true) {}",
    cpuSeconds: 1,
    wallTimeoutMs: 4500,
  });
  const cpuKilledByRlimit = p6Raw.signal === "SIGXCPU" || p6Raw.exitCode === 152;
  const probe6 = {
    name: "cpu_loop",
    syscallExpectedBlock: ["SIGXCPU", "exit_152"],
    passed: p6Raw.ok && !p6Raw.timedOut && cpuKilledByRlimit && p6Raw.orphans === 0,
    code: p6Raw.signal ?? (p6Raw.exitCode === 152 ? "SIGXCPU_EXIT_152" : null),
    exitCode: p6Raw.exitCode,
    signal: p6Raw.signal,
    timedOut: p6Raw.timedOut,
    durationMs: p6Raw.durationMs,
    orphans: p6Raw.orphans,
  };

  const probes = [probe1, probe2, probe3, probe4, probe5, probe6];
  const totalOrphans = positiveControl.orphans + probes.reduce((sum, p) => sum + (p.orphans ?? 0), 0);
  const dotKeelbayAfter = statDotKeelbayReadOnly();
  const dotKeelbayUntouched = JSON.stringify(dotKeelbayBefore) === JSON.stringify(dotKeelbayAfter);

  const report = {
    schema: "os-sandbox-kernel-probe/v1",
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    sandboxLabel: posRaw.commandMeta?.sandboxLabel ?? null,
    seatbeltProfileSha256: posRaw.commandMeta?.seatbeltProfileSha256 ?? null,
    bypassesVmAndNodePermission: true,
    usesProductionBuildOsSandboxProbeCommand: true,
    linuxBwrapUncoveredOnDarwin: process.platform === "darwin",
    posixShellChecks,
    positiveControl,
    probes,
    totalOrphans,
    isolation: {
      realDotKeelbayPath: REAL_DOT_KEELBAY,
      dotKeelbayBefore,
      dotKeelbayAfter,
    },
    dotKeelbayUntouched,
    allPassed:
      posixShellChecks.length > 0 &&
      positiveControl.passed &&
      probes.every((p) => p.passed) &&
      totalOrphans === 0 &&
      dotKeelbayUntouched,
  };

  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.allPassed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
