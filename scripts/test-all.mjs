#!/usr/bin/env node
// Run every package's tests even when an earlier one fails, then report all failures together.
import { spawn, spawnSync } from "node:child_process";

// Fail closed in automated tests: never silently fall back to the real ~/.keelbay directory.
process.env.KEELBAY_REQUIRE_EXPLICIT_HOME ??= "1";

const packages = ["@keelbay/core", "@keelbay/adapters", "@keelbay/daemon", "@keelbay/mcp"];
const failed = [];
// Actively maintained browser acceptance suites (inline Delivery workbench,
// routed #contextView, and right-pane #inspectorReaderPane).
const web = [
  "browser/d2-frontend-wave1",
  "browser/h1-p0-xss-and-ux",
  "browser/stream-progress", "browser/stream-progress --zh --dark",
  "browser/workbench-b3",
  "browser/wave2-deep-ux-chaos",
  "browser/wave3-final-ux-adversarial",
  "web-acceptance", "web-acceptance --joint",
  "studio-acceptance", "studio-acceptance --dark",
  "composer-acceptance",
  "language-acceptance",
  "history-window", "history-window --zh",
  "sync-acceptance",
  "browser/turn-access", "browser/turn-access --zh --dark",
  "browser/native-turn", "browser/native-turn --zh --dark",
  "browser/session-choice", "browser/session-choice --zh --dark",
  "browser/history-scope", "browser/history-scope --zh",
  "browser/message-inspection", "browser/message-inspection --zh --dark",
  "routing-acceptance", "routing-acceptance --budgets",
  "inbox-acceptance",
  "discovery-acceptance",
  "handoff-acceptance", "handoff-acceptance --missing",
  "handoff-acceptance --mixed", "handoff-acceptance --mixed --missing",
  "handoff-acceptance --mixed --zh", "handoff-acceptance --mixed --missing --zh",
  "paired-handoff", "paired-handoff --missing", "paired-handoff --zh", "paired-handoff --missing --zh",
  "result-catalog", "result-catalog --zh",
  "memory-acceptance", "memory-acceptance --catalog", "memory-acceptance --zh", "memory-acceptance --catalog --zh",
  "curation-acceptance --draft", "curation-acceptance --draft --zh",
  "verification/shared-browser", "verification/shared-browser --zh --dark",
  "verification/curator-browser", "verification/curator-browser --zh --dark",
  "verification/curator-browser --team", "verification/curator-browser --team --zh --dark",
  "browser/learning-studio-e2e", "browser/learning-studio-e2e --zh --dark",
  "browser/learning-denoise-e2e", "browser/learning-denoise-e2e --zh --dark",
  "release-acceptance", "release-acceptance --zh",
  "revision-acceptance", "revision-acceptance --zh --dark",
  "agent-acceptance", "agent-acceptance --zh --dark",
  "identity-handoff", "identity-handoff --zh --dark",
  "browser/lh-pt-e2e", "browser/lh-pt-e2e --zh --dark",
];

function check(script, ...options) {
  const label = [script, ...options].join(" ");
  console.log(`\n── ${label} ──`);
  const result = spawnSync(process.execPath, ["--import", "tsx", `scripts/${script}.mjs`, ...options], { stdio: "inherit" });
  if (result.status !== 0) failed.push(label);
}

const TIMING_SENSITIVE_WEB = new Set(["web-acceptance", "web-acceptance --joint"]);

function parseConcurrency() {
  const arg = process.argv.find((a) => a.startsWith("--concurrency="));
  const raw = arg ? Number(arg.slice("--concurrency=".length)) : Number(process.env.KEELBAY_WEB_CONCURRENCY ?? 4);
  return Number.isFinite(raw) ? Math.max(1, Math.min(8, Math.floor(raw))) : 4;
}

function runScenarioAsync(scenario) {
  const [script, ...options] = scenario.split(" ");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", `scripts/${script}.mjs`, ...options], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push({ stream: "stdout", data: c }));
    child.stderr.on("data", (c) => chunks.push({ stream: "stderr", data: c }));
    child.on("close", (code, signal) => {
      resolve({ scenario, status: code ?? (signal ? 1 : 0), chunks });
    });
    child.on("error", (err) => {
      chunks.push({ stream: "stderr", data: Buffer.from(String(err) + "\n") });
      resolve({ scenario, status: 1, chunks });
    });
  });
}

function flushScenarioResult(res) {
  console.log(`\n── ${res.scenario} ──`);
  for (const chunk of res.chunks) {
    if (chunk.stream === "stderr") process.stderr.write(chunk.data);
    else process.stdout.write(chunk.data);
  }
  if (res.status !== 0) failed.push(res.scenario);
}

function runCommandAsync(label, command, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: opts.shell ?? false,
    });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push({ stream: "stdout", data: c }));
    child.stderr.on("data", (c) => chunks.push({ stream: "stderr", data: c }));
    child.on("close", (code, signal) => {
      resolve({ label, status: code ?? (signal ? 1 : 0), chunks });
    });
    child.on("error", (err) => {
      chunks.push({ stream: "stderr", data: Buffer.from(String(err) + "\n") });
      resolve({ label, status: 1, chunks });
    });
  });
}

function flushCommandResult(res, { formatJsonRows = false } = {}) {
  console.log(`\n── ${res.label} ──`);
  if (formatJsonRows && res.status === 0) {
    const stdout = Buffer.concat(res.chunks.filter((c) => c.stream === "stdout").map((c) => c.data)).toString("utf8").trim();
    if (stdout) {
      for (const row of stdout.split("\n")) {
        const { stage, outcome, work, login } = JSON.parse(row);
        console.log(
          " ✓",
          stage,
          outcome === "failed" ? "· broken contract blocked" : (outcome ?? work ?? ""),
          login === "unchanged" ? "· login unchanged" : "",
        );
      }
    }
    return;
  }
  for (const chunk of res.chunks) {
    if (chunk.stream === "stderr") process.stderr.write(chunk.data);
    else process.stdout.write(chunk.data);
  }
  if (res.status !== 0) failed.push(res.label);
}

if (process.argv.includes("--web")) {
  const list = web;
  const concurrency = parseConcurrency();
  const serial = list.filter((s) => TIMING_SENSITIVE_WEB.has(s));
  const parallel = list.filter((s) => !TIMING_SENSITIVE_WEB.has(s));

  // Run timing-sensitive latency/burst scenarios first with concurrency=1 on a quiet host.
  for (const scenario of serial) check(...scenario.split(" "));

  if (concurrency <= 1) {
    for (const scenario of parallel) check(...scenario.split(" "));
  } else if (parallel.length) {
    console.log(`\n── Running ${parallel.length} isolated browser scenarios (concurrency=${concurrency}) ──`);
    const results = new Array(parallel.length);
    let nextIdx = 0;
    let flushIdx = 0;
    const drainReady = () => {
      while (flushIdx < results.length && results[flushIdx]) {
        flushScenarioResult(results[flushIdx]);
        results[flushIdx] = undefined;
        flushIdx += 1;
      }
    };
    const worker = async () => {
      while (nextIdx < parallel.length) {
        const idx = nextIdx++;
        results[idx] = await runScenarioAsync(parallel[idx]);
        drainReady();
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, parallel.length) }, () => worker()));
    drainReady();
  }

  if (!failed.length) console.log(`All ${list.length} browser scenarios passed.`);
} else {
  // Phase 1: run non-conflicting packages & static import check concurrently.
  const phase1 = await Promise.all([
    runCommandAsync("check-imports", process.execPath, ["--import", "tsx", "scripts/check-imports.mjs"]),
    runCommandAsync("@keelbay/core", "npm", ["test", "-w", "@keelbay/core"], { shell: process.platform === "win32" }),
    runCommandAsync("@keelbay/adapters", "npm", ["test", "-w", "@keelbay/adapters"], { shell: process.platform === "win32" }),
    runCommandAsync("@keelbay/mcp", "npm", ["test", "-w", "@keelbay/mcp"], { shell: process.platform === "win32" }),
  ]);
  for (const res of phase1) flushCommandResult(res);

  // Phase 2: run `@keelbay/daemon` exclusively so SQLite WAL fsync workers get a quiet host.
  console.log("\n── @keelbay/daemon ──");
  const daemonResult = spawnSync("npm", ["test", "-w", "@keelbay/daemon"], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (daemonResult.status !== 0) failed.push("@keelbay/daemon");

  // Phase 3: run isolated end-to-end verification scripts concurrently.
  const [refundRes, snapshotRes] = await Promise.all([
    runCommandAsync(
      "Refund handoff, revision, adjudication, learning and revocation",
      process.execPath,
      ["--import", "tsx", "scripts/refund-path.mjs"],
    ),
    runCommandAsync("snapshot-path", process.execPath, ["--import", "tsx", "scripts/snapshot-path.mjs"]),
  ]);
  if (refundRes.status !== 0) {
    failed.push("refund-path");
    flushCommandResult({ ...refundRes, status: 0 });
  } else {
    flushCommandResult(refundRes, { formatJsonRows: true });
  }
  flushCommandResult(snapshotRes);

  if (!failed.length) console.log(`All ${packages.length} packages passed.`);
}
if (failed.length) {
  console.error(`Failed: ${failed.join(", ")}`);
  process.exitCode = 1;
}
