/**
 * Isolated capability-less JS execution worker for deterministic graders.
 *
 * Executed as a capability-less child process with `env: {}` and hard OS timeout (`SIGKILL`).
 * Runs every untrusted request inside a brand-new `vm` context (`Object.create(null)`) with
 * `strings: false, wasm: false` and zero host globals (`process`, `require`, `fs`, `fetch`, `Buffer`
 * are completely absent). Supports both single-shot stdin mode and `--server` NDJSON mode.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import vm from "node:vm";

function evaluateRequest(req) {
  const timeout = Math.min(Math.max(Number(req?.timeoutMs ?? 1500), 100), 5000);

  if (req?.mode === "parse_consts") {
    const out = {};
    const text = String(req.fileText ?? "");
    const re = /export\s+const\s+([A-Z0-9_]+)\s*=\s*([^;]+);/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      try {
        const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
        out[m[1]] = vm.runInContext(`(${m[2]})`, ctx, { timeout: 250 });
      } catch {
        // Skip unparseable literal cleanly.
      }
    }
    return { ok: true, consts: out };
  }

  const { source, exportedFn, consts = {}, probeCode = "" } = req ?? {};
  if (typeof source !== "string" || !source.trim()) {
    return { ok: false, reason: "empty_code" };
  }
  const constDecl = Object.entries(consts)
    .map(([k, v]) => `const ${k} = ${JSON.stringify(v)};`)
    .join("\n");

  // Starter `consts` live in the outer lexical scope while untrusted user `source` executes
  // inside a child lexical IIFE scope. This ensures:
  // 1. User code that imports/references starter constants seamlessly resolves them from outer scope
  //    (and fails cleanly when a shard constant is missing or emptied in behavioral split proofs).
  // 2. User code that legitimately copies `export const BASE_ITEMS = ...` into its returned module
  //    does NOT crash with `SyntaxError: Identifier 'BASE_ITEMS' has already been declared`.
  // 3. User declarations cannot shadow grader helper functions (`__isDeepFrozen`, `__isOrgErr`, `__hasLiteralProto`).
  const wrapped = `
"use strict";
${constDecl}
const __fn = (() => {
${source}
return (typeof ${exportedFn} === "function") ? ${exportedFn} : null;
})();
if (!__fn) {
  ({ ok: false, reason: "export_not_function" });
} else {
  const __isDeepFrozen = (obj) => {
    if (obj === null || typeof obj !== "object") return true;
    if (!Object.isFrozen(obj)) return false;
    for (const k of Object.keys(obj)) {
      if (!__isDeepFrozen(obj[k])) return false;
    }
    return true;
  };
  const __isOrgErr = (e) => e instanceof TypeError && e.code === "ERR_ORG_CONTRACT";
  const __hasLiteralProto = (obj) =>
    obj !== null &&
    typeof obj === "object" &&
    Object.getPrototypeOf(obj) === Object.prototype &&
    Object.prototype.polluted === undefined &&
    Object.prototype.hasOwnProperty.call(obj, "__proto__");
  const __run = () => {
    ${probeCode}
  };
  __run();
}
`;

  const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  try {
    const result = vm.runInContext(wrapped, ctx, { timeout });
    return result && typeof result === "object" ? result : { ok: false, reason: "invalid_probe_result" };
  } catch (err) {
    const msg = err && typeof err.message === "string" ? err.message : String(err);
    const reason = /Script execution timed out/i.test(msg) ? "sandbox_timeout" : `runtime_or_compile_error:${msg.slice(0, 160)}`;
    return { ok: false, reason };
  }
}

function main() {
  if (process.argv.includes("--server")) {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line) return;
      let id = 0;
      try {
        const msg = JSON.parse(line);
        id = msg.id ?? 0;
        const res = evaluateRequest(msg.req);
        process.stdout.write(JSON.stringify({ id, res }) + "\n");
      } catch (err) {
        const msg = err && typeof err.message === "string" ? err.message : String(err);
        process.stdout.write(JSON.stringify({ id, res: { ok: false, reason: `sandbox_protocol_error:${msg.slice(0, 120)}` } }) + "\n");
      }
    });
    rl.on("close", () => process.exit(0));
    process.stdin.on("end", () => process.exit(0));
    process.stdout.on("error", () => process.exit(0));
    return;
  }

  const raw = readFileSync(0, "utf8");
  const req = JSON.parse(raw);
  process.stdout.write(JSON.stringify(evaluateRequest(req)));
}

main();
