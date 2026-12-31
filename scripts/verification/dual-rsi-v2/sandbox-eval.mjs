/**
 * Host wrapper for capability-less subprocess JS evaluation (`sandbox-worker.mjs`).
 *
 * Strictly zero host `new Function` / `eval`. Executes every untrusted request in an isolated
 * capability-less child OS process (`env: {}`) inside a fresh `vm.createContext(Object.create(null))`
 * with `strings: false, wasm: false` and hard OS `SIGKILL` timeout enforcement.
 *
 * Reuses a recycled capability-less child process via an `unref()`'d relay worker to avoid
 * paying ~1,000 cold Node.js startups during `--dry-check` while preserving identical OS-process
 * isolation, hard `SIGKILL` termination on runaway loops, and zero cross-call realm state.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(HERE, "sandbox-worker.mjs");
const CONSTS_CACHE = new Map();
const MAX_CONSTS_CACHE = 512;

const RELAY_SOURCE = `
const { spawn } = require("node:child_process");
const { parentPort, workerData } = require("node:worker_threads");

const { execPath, workerPath, signalBuf, port } = workerData;
const signal = new Int32Array(signalBuf);
const MAX_CALLS_PER_CHILD = 128;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

let child = null;
let stdoutBuf = "";
let childCalls = 0;
let pending = null;

function killChild() {
  Atomics.store(signal, 1, 0);
  if (!child) return;
  const c = child;
  child = null;
  stdoutBuf = "";
  childCalls = 0;
  try { c.stdin.end(); } catch {}
  try { c.kill("SIGKILL"); } catch {}
}

function finishPending(id, res) {
  if (!pending || pending.id !== id) return;
  const cur = pending;
  pending = null;
  clearTimeout(cur.timer);
  if (res && res.reason === "sandbox_timeout") killChild();
  port.postMessage({ id, res });
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0, 1);
}

function ensureChild() {
  if (child && !child.killed && child.exitCode === null && childCalls < MAX_CALLS_PER_CHILD) return child;
  killChild();
  const c = spawn(execPath, [workerPath, "--server"], {
    env: {},
    stdio: ["pipe", "pipe", "pipe"],
  });
  Atomics.store(signal, 1, c.pid || 0);
  c.stdout.setEncoding("utf8");
  c.stdout.on("data", (chunk) => {
    if (c !== child) return;
    stdoutBuf += chunk;
    if (stdoutBuf.length > MAX_STDOUT_BYTES) {
      const activeId = pending ? pending.id : 0;
      killChild();
      if (activeId) finishPending(activeId, { ok: false, reason: "sandbox_output_overflow" });
      return;
    }
    let nl;
    while ((nl = stdoutBuf.indexOf("\\n")) !== -1) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        const activeId = pending ? pending.id : 0;
        killChild();
        if (activeId) finishPending(activeId, { ok: false, reason: "sandbox_protocol_error" });
        return;
      }
      if (pending && parsed && parsed.id === pending.id) {
        finishPending(parsed.id, parsed.res);
      }
    }
  });
  c.on("exit", () => {
    if (c === child) {
      const activeId = pending ? pending.id : 0;
      Atomics.store(signal, 1, 0);
      child = null;
      stdoutBuf = "";
      childCalls = 0;
      if (activeId) finishPending(activeId, { ok: false, reason: "sandbox_worker_exited" });
    }
  });
  c.on("error", (err) => {
    if (c === child) {
      const activeId = pending ? pending.id : 0;
      killChild();
      if (activeId) finishPending(activeId, { ok: false, reason: "sandbox_error:" + String(err && err.message || err).slice(0, 120) });
    }
  });
  child = c;
  childCalls = 0;
  return c;
}

parentPort.on("message", ({ id, req, hardTimeoutMs }) => {
  const c = ensureChild();
  childCalls += 1;
  const timer = setTimeout(() => {
    killChild();
    finishPending(id, { ok: false, reason: "sandbox_timeout_killed" });
  }, hardTimeoutMs);
  pending = { id, timer };
  try {
    c.stdin.write(JSON.stringify({ id, req }) + "\\n");
  } catch (err) {
    killChild();
    finishPending(id, { ok: false, reason: "sandbox_write_error:" + String(err && err.message || err).slice(0, 120) });
  }
});

parentPort.on("close", () => {
  killChild();
});
process.on("exit", () => {
  killChild();
});
`;

let relay = null;
let nextReqId = 0;
let exitHookRegistered = false;

function resetRelay() {
  if (!relay) return;
  const old = relay;
  relay = null;
  const pid = Atomics.exchange(old.signal, 1, 0);
  if (pid > 0) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  try { old.port.close(); } catch {}
  try { void old.worker.terminate(); } catch {}
}

function getRelay() {
  if (relay) return relay;
  const signalBuf = new SharedArrayBuffer(8);
  const signal = new Int32Array(signalBuf);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(RELAY_SOURCE, {
    eval: true,
    workerData: {
      execPath: process.execPath,
      workerPath: WORKER_PATH,
      signalBuf,
      port: port2,
    },
    transferList: [port2],
  });
  worker.unref();
  port1.unref();
  worker.on("exit", () => {
    if (relay?.worker === worker) relay = null;
  });
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.on("exit", () => resetRelay());
  }
  relay = { worker, signal, port: port1 };
  return relay;
}

function invokeSandboxSubprocess(req, hardTimeoutMs) {
  try {
    const r = getRelay();
    const id = ++nextReqId;
    Atomics.store(r.signal, 0, 0);
    r.worker.postMessage({ id, req, hardTimeoutMs });
    const waited = Atomics.wait(r.signal, 0, 0, hardTimeoutMs + 1500);
    if (waited === "timed-out") {
      resetRelay();
      return { ok: false, reason: "sandbox_timeout_killed" };
    }
    let msg;
    while ((msg = receiveMessageOnPort(r.port)) !== undefined) {
      if (msg.message?.id === id) return msg.message.res;
    }
    resetRelay();
    return { ok: false, reason: "sandbox_no_response" };
  } catch {
    // Fallback to single-shot isolated OS subprocess if worker relay is unavailable.
    try {
      const out = execFileSync(process.execPath, [WORKER_PATH], {
        input: JSON.stringify(req),
        encoding: "utf8",
        timeout: hardTimeoutMs,
        killSignal: "SIGKILL",
        env: {},
        maxBuffer: 2 * 1024 * 1024,
      });
      return JSON.parse(out);
    } catch (err) {
      if (err?.killed || err?.signal === "SIGKILL" || err?.code === "ETIMEDOUT") {
        return { ok: false, reason: "sandbox_timeout_killed" };
      }
      return { ok: false, reason: `sandbox_error:${String(err?.message ?? err).slice(0, 120)}` };
    }
  }
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function codeDefinesExport(code, exportedFn) {
  if (!exportedFn) return false;
  const esc = escapeRegex(exportedFn);
  return (
    new RegExp(`\\bfunction\\s+${esc}\\b`).test(code) ||
    new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=`).test(code) ||
    new RegExp(`\\bexport\\s*\\{[^{}]*\\b(?:as\\s+)?${esc}\\b[^{}]*\\}`).test(code) ||
    /\bexport\s+default\s+(?:async\s+)?function\b/.test(code)
  );
}

function selectCodeFence(text, exportedFn) {
  const fences = [];
  const re = /```([^\n`]*)\r?\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lang = (m[1] ?? "").trim().toLowerCase();
    const body = m[2] ?? "";
    const isJsLike = lang === "" || /^(?:m?js|cjs|javascript|ts|typescript)$/.test(lang);
    fences.push({ lang, body, isJsLike });
  }
  if (!fences.length) return text;

  const jsFences = fences.filter((f) => f.isJsLike);
  if (exportedFn) {
    const matchingJs = jsFences.filter((f) => codeDefinesExport(f.body, exportedFn));
    if (matchingJs.length) return matchingJs.at(-1).body;
    const matchingAny = fences.filter((f) => codeDefinesExport(f.body, exportedFn));
    if (matchingAny.length) return matchingAny.at(-1).body;
  }
  if (jsFences.length) return jsFences.at(-1).body;
  return fences.at(-1).body;
}

/**
 * Extract clean runnable JS from LLM output:
 * 1. When multiple markdown code fences exist, select the JS fence defining/exporting `exportedFn`
 *    (falling back to the last JS/MJS fence, never blindly the first fence).
 * 2. Strip single-line and multi-line ESM `import` statements with or without semicolons safely.
 * 3. Normalize `export { impl as fnName }`, `export { fnName }`, `export default function fnName`,
 *    anonymous `export default function (...)`, and standard `export function`/`const`/`let`/`var`.
 */
export function extractJsCode(rawAnswer, exportedFn) {
  const text = typeof rawAnswer === "string" ? rawAnswer : String(rawAnswer ?? "");
  let body = selectCodeFence(text, exportedFn);

  // Strip side-effect ESM imports (`import "./mod.mjs"` with or without semicolon).
  body = body.replace(
    /^[ \t]*import[ \t]+["'][^"'\r\n]+["'](?:[ \t]*;[ \t]*(?:\r?\n)?|[ \t]*(?:\r?\n|$))/gm,
    "",
  );

  // Strip single-line and multi-line ESM `import ... from "..."` statements with or without semicolons.
  body = body.replace(
    /^[ \t]*import[ \t]+(?:type[ \t]+)?(?:[\w$*]+(?:[ \t]+as[ \t]+[\w$]+)?(?:\s*,\s*(?:\{[^{}]*\}|\*[ \t]+as[ \t]+[\w$]+))?|\{[^{}]*\}|\*[ \t]+as[ \t]+[\w$]+)\s+from[ \t]+["'][^"'\r\n]+["'](?:[ \t]*;[ \t]*(?:\r?\n)?|[ \t]*(?:\r?\n|$))/gm,
    "",
  );

  // Normalize `export { impl as fnName, other }` into local const alias bindings where needed.
  body = body.replace(
    /(?<=^|[\n;}])[ \t]*export[ \t]*\{([^{}]*)\}(?:[ \t]*from[ \t]*["'][^"'\r\n]+["'])?(?:[ \t]*;[ \t]*(?:\r?\n)?|[ \t]*(?:\r?\n|$))/gm,
    (_match, specifiers) => {
      const bindings = [];
      for (const rawPart of specifiers.split(",")) {
        const part = rawPart.trim();
        if (!part) continue;
        const m = part.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
        if (m) {
          const [, local, exported] = m;
          const targetName = exported === "default" && exportedFn ? exportedFn : exported;
          if (targetName && targetName !== local) {
            bindings.push(`const ${targetName} = ${local};`);
          }
        }
      }
      return bindings.length ? `\n${bindings.join("\n")}\n` : "\n";
    },
  );

  if (exportedFn) {
    // Handle anonymous default export functions (`export default function(...)` / `export default (...) =>`).
    body = body.replace(
      /(?<=^|[\n;}])[ \t]*export[ \t]+default[ \t]+(async[ \t]+)?function[ \t]*\(/gm,
      (_m, asyncKw) => `${asyncKw ?? ""}function ${exportedFn}(`,
    );
    // Handle `export default implName;`
    body = body.replace(
      /(?<=^|[\n;}])[ \t]*export[ \t]+default[ \t]+([\w$]+)(?:[ \t]*;[ \t]*(?:\r?\n)?|[ \t]*(?:\r?\n|$))/gm,
      (_m, ident) => (ident === exportedFn ? "\n" : `\nconst ${exportedFn} = ${ident};\n`),
    );
    // Handle `export default (...) => ...`
    body = body.replace(
      /(?<=^|[\n;}])[ \t]*export[ \t]+default[ \t]+(?=(?:async[ \t]+)?\()/gm,
      `const ${exportedFn} = `,
    );
  }

  // Strip `export` / `export default` prefixes from declarations (`function`, `const`, `let`, `var`, `class`).
  body = body.replace(
    /(?<=^|[\n;}])[ \t]*export[ \t]+(?:default[ \t]+)?(?=(?:async[ \t]+)?function\b|const\b|let\b|var\b|class\b)/gm,
    "",
  );

  return body.trim();
}

export function parseConstsInSandbox(fileText) {
  const key = createHash("sha256").update(String(fileText ?? ""), "utf8").digest("hex");
  const cached = CONSTS_CACHE.get(key);
  if (cached !== undefined) return structuredClone(cached);
  const parsed = invokeSandboxSubprocess({ mode: "parse_consts", fileText, timeoutMs: 500 }, 1500);
  const consts = parsed?.ok && parsed.consts && typeof parsed.consts === "object" ? parsed.consts : {};
  if (parsed?.ok) {
    if (CONSTS_CACHE.size >= MAX_CONSTS_CACHE) CONSTS_CACHE.clear();
    CONSTS_CACHE.set(key, structuredClone(consts));
  }
  return consts;
}

export function runInSandbox({ source, exportedFn, consts = {}, probeCode, timeoutMs = 1500 }) {
  return invokeSandboxSubprocess(
    { mode: "eval", source, exportedFn, consts, probeCode, timeoutMs },
    timeoutMs + 1000,
  );
}
