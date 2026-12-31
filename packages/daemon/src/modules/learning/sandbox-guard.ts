import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { put } from "@keelbay/core";
import { z } from "zod";
import { requireThat, type Host, type Plugin } from "../host.js";
import { replayEvaluatorPlugin } from "./replay.js";

export type GuardResourceLimits = {
  timeoutMs: number;
  cpuSeconds?: number;
  maxHeapMiB: number;
  network: "none";
  fs: "none";
};

export type GuardManifest = {
  id: string;
  source: string;
  dependencyVersions: Record<string, string>;
  inputSchema: string;
  resourceLimits: GuardResourceLimits;
  adopted: boolean;
  code: string;
};

const GUARD_REASON_CODE_LIST = [
  "invalid_guard_manifest", "missing_manifest_identity", "guard_not_adopted",
  "invalid_dependency_manifest", "unsupported_guard_dependency", "invalid_resource_limits",
  "network_access_forbidden", "filesystem_access_forbidden", "invalid_timeout_limit",
  "invalid_cpu_limit", "invalid_heap_limit", "invalid_guard_code", "guard_code_too_large",
  "invalid_guard_input_schema", "invalid_guard_input", "sandbox_unavailable",
  "guard_spawn_error", "guard_timeout", "guard_cpu_limit", "guard_oom",
  "guard_killed_or_timeout", "guard_output_limit", "guard_exception",
  "invalid_guard_output_json", "invalid_guard_output_shape", "guard_rejected",
] as const;

export type GuardReasonCode = (typeof GUARD_REASON_CODE_LIST)[number];
export const GUARD_REASON_CODES: ReadonlySet<GuardReasonCode> = new Set<GuardReasonCode>(GUARD_REASON_CODE_LIST);

export type GuardExecutionResult =
  | { status: "ok"; durationMs: number; sandbox?: string }
  | { status: "reject"; reason: "guard_rejected"; durationMs: number; sandbox?: string }
  | { status: "error"; reason: GuardReasonCode; durationMs: number; sandbox?: string };

export type GuardJsonSchemaType = "object" | "string" | "number" | "integer" | "boolean" | "array";

export type GuardJsonSchemaNode = {
  type: GuardJsonSchemaType;
  properties?: Record<string, GuardJsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: GuardJsonSchemaNode;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  enum?: Array<string | number | boolean>;
  description?: string;
  title?: string;
};

export type OsSandboxCommand = {
  cmd: string;
  args: string[];
  sandboxLabel: string;
  platform: NodeJS.Platform;
  cpuSeconds: number;
  maxHeapMiB: number;
  nodeBin: string;
  seatbeltProfile?: string;
};

const MAX_TIMEOUT_MS = 2000;
const MAX_CPU_SECONDS = 10;
const MAX_HEAP_MIB = 64;
const MAX_CODE_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_SCHEMA_BYTES = 4096;
const MAX_SCHEMA_DEPTH = 6;
const MAX_SCHEMA_PROPS = 64;
const SEATBELT_BIN = "/usr/bin/sandbox-exec";

/** POSIX `/bin/sh` & `/bin/dash` safe launcher setting kernel `RLIMIT_CPU` (`ulimit -t`) before `exec sandbox-exec`. */
export const DARWIN_SANDBOX_SH =
  'cpu="$1"; prof="$2"; shift 2; ulimit -t "$cpu"; exec /usr/bin/sandbox-exec -p "$prof" -- "$@"';
/** POSIX `/bin/sh` & `/bin/dash` safe launcher setting soft `RLIMIT_CPU` below hard (`cpu+1`) so Linux sends `SIGXCPU` (exit 152) before `SIGKILL`, then `exec bwrap`. */
export const LINUX_SANDBOX_SH =
  'cpu="$1"; shift; ulimit -H -t $((cpu + 1)) 2>/dev/null || true; ulimit -S -t "$cpu"; exec bwrap "$@"';

const ALLOWED_GUARD_DEPS = new Set(["js:es2024"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COMMON_SCHEMA_KEYS = ["type", "description", "title"] as const;
const SCHEMA_TYPE_KEYS: Record<GuardJsonSchemaType, ReadonlySet<string>> = {
  object: new Set([...COMMON_SCHEMA_KEYS, "properties", "required", "additionalProperties"]),
  string: new Set([...COMMON_SCHEMA_KEYS, "minLength", "maxLength", "enum"]),
  number: new Set([...COMMON_SCHEMA_KEYS, "minimum", "maximum", "enum"]),
  integer: new Set([...COMMON_SCHEMA_KEYS, "minimum", "maximum", "enum"]),
  boolean: new Set([...COMMON_SCHEMA_KEYS, "enum"]),
  array: new Set([...COMMON_SCHEMA_KEYS, "items", "maxItems"]),
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function validateSchemaNode(node: unknown, depth: number): GuardJsonSchemaNode | null {
  if (depth > MAX_SCHEMA_DEPTH || !isPlainObject(node)) return null;
  const keys = Object.keys(node);
  const type = node.type as GuardJsonSchemaType;
  const allowedKeys = typeof type === "string" ? SCHEMA_TYPE_KEYS[type] : undefined;
  if (!allowedKeys || keys.length === 0 || keys.length > MAX_SCHEMA_PROPS) return null;
  for (const k of keys) if (FORBIDDEN_PROTO_KEYS.has(k) || !allowedKeys.has(k)) return null;

  const out: GuardJsonSchemaNode = { type };
  if (node.description !== undefined) {
    if (typeof node.description !== "string" || node.description.length > 256) return null;
    out.description = node.description;
  }
  if (node.title !== undefined) {
    if (typeof node.title !== "string" || node.title.length > 128) return null;
    out.title = node.title;
  }

  if (type === "object") {
    if (node.additionalProperties !== undefined) {
      if (typeof node.additionalProperties !== "boolean") return null;
      out.additionalProperties = node.additionalProperties;
    }
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) return null;
      const entries = Object.entries(node.properties);
      if (entries.length > MAX_SCHEMA_PROPS) return null;
      const props: Record<string, GuardJsonSchemaNode> = Object.create(null);
      for (const [pk, pv] of entries) {
        if (!pk || FORBIDDEN_PROTO_KEYS.has(pk)) return null;
        const child = validateSchemaNode(pv, depth + 1);
        if (!child) return null;
        props[pk] = child;
      }
      out.properties = props;
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.length > MAX_SCHEMA_PROPS) return null;
      const seen = new Set<string>();
      const reqs: string[] = [];
      for (const r of node.required) {
        if (typeof r !== "string" || !r || FORBIDDEN_PROTO_KEYS.has(r) || seen.has(r)) return null;
        if (out.properties && !Object.prototype.hasOwnProperty.call(out.properties, r)) return null;
        seen.add(r);
        reqs.push(r);
      }
      out.required = reqs;
    }
    return out;
  }

  if (type === "string") {
    if (node.minLength !== undefined) {
      if (!isNonNegInt(node.minLength)) return null;
      out.minLength = node.minLength;
    }
    if (node.maxLength !== undefined) {
      if (!isNonNegInt(node.maxLength)) return null;
      out.maxLength = node.maxLength;
    }
    if (out.minLength !== undefined && out.maxLength !== undefined && out.minLength > out.maxLength) return null;
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || !node.enum.length || node.enum.length > 64 ||
        !node.enum.every((v) => typeof v === "string"))
        return null;
      out.enum = node.enum as string[];
    }
    return out;
  }

  if (type === "number" || type === "integer") {
    if (node.minimum !== undefined) {
      if (typeof node.minimum !== "number" || !Number.isFinite(node.minimum)) return null;
      out.minimum = node.minimum;
    }
    if (node.maximum !== undefined) {
      if (typeof node.maximum !== "number" || !Number.isFinite(node.maximum)) return null;
      out.maximum = node.maximum;
    }
    if (out.minimum !== undefined && out.maximum !== undefined && out.minimum > out.maximum) return null;
    if (node.enum !== undefined) {
      const okNum = (v: unknown) => typeof v === "number" &&
        (type === "integer" ? Number.isInteger(v) : Number.isFinite(v));
      if (!Array.isArray(node.enum) || !node.enum.length || node.enum.length > 64 || !node.enum.every(okNum))
        return null;
      out.enum = node.enum as number[];
    }
    return out;
  }

  if (type === "boolean") {
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || !node.enum.length || node.enum.length > 4 ||
        !node.enum.every((v) => typeof v === "boolean"))
        return null;
      out.enum = node.enum as boolean[];
    }
    return out;
  }

  if (node.maxItems !== undefined) {
    if (!isNonNegInt(node.maxItems)) return null;
    out.maxItems = node.maxItems;
  }
  if (node.items !== undefined) {
    const child = validateSchemaNode(node.items, depth + 1);
    if (!child) return null;
    out.items = child;
  }
  return out;
}

export function parseGuardInputSchema(
  raw: string,
): { ok: true; schema: GuardJsonSchemaNode } | { ok: false; reason: "invalid_guard_input_schema" } {
  if (typeof raw !== "string" || raw.length < 2 || Buffer.byteLength(raw, "utf8") > MAX_SCHEMA_BYTES) {
    return { ok: false, reason: "invalid_guard_input_schema" };
  }
  try {
    const validated = validateSchemaNode(JSON.parse(raw), 0);
    return validated?.type === "object"
      ? { ok: true, schema: validated }
      : { ok: false, reason: "invalid_guard_input_schema" };
  } catch {
    return { ok: false, reason: "invalid_guard_input_schema" };
  }
}

function validateValueAgainstSchema(schema: GuardJsonSchemaNode, value: unknown, depth: number): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  switch (schema.type) {
    case "object": {
      if (!isPlainObject(value)) return false;
      if (schema.required?.some((r) => !Object.prototype.hasOwnProperty.call(value, r) || value[r] === undefined))
        return false;
      if (schema.additionalProperties === false) {
        const props = schema.properties ?? Object.create(null);
        for (const k of Object.keys(value)) if (value[k] !== undefined &&
          !Object.prototype.hasOwnProperty.call(props, k))
          return false;
      }
      if (schema.properties) {
        for (const [k, ps] of Object.entries(schema.properties)) {
          if (Object.prototype.hasOwnProperty.call(value, k) && value[k] !== undefined &&
            !validateValueAgainstSchema(ps, value[k], depth + 1))
            return false;
        }
      }
      return true;
    }
    case "string":
      return typeof value === "string" && (schema.minLength === undefined || value.length >= schema.minLength) &&
        (schema.maxLength === undefined || value.length <= schema.maxLength) &&
          (!schema.enum || schema.enum.includes(value));
    case "number":
    case "integer":
      return typeof value === "number" &&
        (schema.type === "integer" ? Number.isInteger(value) : Number.isFinite(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
          (schema.maximum === undefined || value <= schema.maximum) &&
        (!schema.enum || schema.enum.includes(value));
    case "boolean":
      return typeof value === "boolean" && (!schema.enum || schema.enum.includes(value));
    case "array":
      return Array.isArray(value) && (schema.maxItems === undefined || value.length <= schema.maxItems) &&
        (!schema.items || value.every((item) => validateValueAgainstSchema(schema.items!, item, depth + 1)));
  }
}

export function validateGuardInput(schema: GuardJsonSchemaNode, input: unknown): boolean {
  return validateValueAgainstSchema(schema, input, 0);
}

/** Scrub raw guard stderr/diagnostic text strictly for protected local diagnostic channels (`H-GATE`). */
export function redactGuardDiagnostic(raw: string, maxChars = 256): string {
  const limit = Math.min(Math.max(16, Math.floor(maxChars)), 256);
  if (typeof raw !== "string" || !raw.trim()) return "";
  const filtered: string[] = [];
  let skipping = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^\s*at\s+/.test(line)) continue;
    if (/^(?:negative-guard\.js|evalmachine\.<anonymous>):/i.test(trimmed)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/^(?:[A-Z][A-Za-z0-9_]*Error|Error):/.test(trimmed)) skipping = false;
      else continue;
    }
    filtered.push(trimmed);
  }
  let text = filtered.join(" ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|ptg_[A-Za-z0-9_-]{6,}|revoked_[A-Za-z0-9_-]{4,}|sess_[A-Za-z0-9_-]{4,}|tok_[A-Za-z0-9_-]{4,})\b/gi,
      "[REDACTED_TOKEN]",
    )
    .replace(
      /\b(?:token|secret|password|passwd|apikey|api_key|authorization|session_token|revoked_token|owner_key|credential|aws_access_key_id|jwt)\s*[:=]\s*["']?[^\s"'`,;)}\]]+["']?/gi,
      "[REDACTED_SECRET]",
    )
    .replace(/\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)\b/g, "[REDACTED_TOKEN]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED_HEX]")
    .replace(
      /(?:\/(?:Users|home|private|var|tmp|etc|opt|root|Volumes|mnt|srv)(?:\/[^\s"'`,;)}\]]*)?)/g,
      "[REDACTED_PATH]",
    )
    .replace(/[A-Za-z]:\\[^\s"'`,;)}\]]+/g, "[REDACTED_PATH]")
    .replace(/~\/[^\s"'`,;)}\]]+/g, "[REDACTED_PATH]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[REDACTED_ID]")
    .replace(
      /\b(?:s|p|m|w|wt|room|grant|job|ses|msg|att|tkt|ver|ast|usr|org|sess|req|trace|run|work|step|attempt|internal|priv|acct)_[A-Za-z0-9_-]{3,}\b/g,
      "[REDACTED_ID]",
    )
    .replace(/([A-Za-z0-9_-])\1{15,}/g, "[REDACTED_BULK]")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > limit) text = `${text.slice(0, Math.max(0, limit - 15))}...[truncated]`;
  return text;
}

const guardManifestSchema = z.strictObject({
  id: z.string().min(1).max(120),
  source: z.string().min(1).max(200),
  dependencyVersions: z.record(z.string(), z.string()),
  inputSchema: z.string().min(2).max(MAX_SCHEMA_BYTES).refine(
    (raw) => parseGuardInputSchema(raw).ok,
    { message: "invalid_guard_input_schema" },
  ),
  resourceLimits: z.strictObject({
    timeoutMs: z.number().finite().positive().max(MAX_TIMEOUT_MS),
    cpuSeconds: z.number().int().min(1).max(MAX_CPU_SECONDS).optional(),
    maxHeapMiB: z.number().finite().positive().max(MAX_HEAP_MIB),
    network: z.literal("none"),
    fs: z.literal("none"),
  }),
  adopted: z.boolean(),
  code: z.string().min(1).max(MAX_CODE_BYTES),
});

/** Defensively validate a NegativeGuard manifest (NEVER throws — closed-enum `GuardReasonCode`). */
export function validateGuardManifest(manifest: unknown): GuardReasonCode | undefined {
  try {
    if (!isPlainObject(manifest)) return "invalid_guard_manifest";
    if (typeof manifest.id !== "string" || !manifest.id.trim() || manifest.id.length > 120 ||
        typeof manifest.source !== "string" || !manifest.source.trim() || manifest.source.length > 200) {
      return "missing_manifest_identity";
    }
    if (manifest.adopted !== true) return "guard_not_adopted";
    if (!isPlainObject(manifest.dependencyVersions)) return "invalid_dependency_manifest";
    for (const [dep, ver] of Object.entries(manifest.dependencyVersions)) {
      if (!ALLOWED_GUARD_DEPS.has(dep) || typeof ver !== "string" || !ver.trim())
        return "unsupported_guard_dependency";
    }
    if (!isPlainObject(manifest.resourceLimits)) return "invalid_resource_limits";
    const rl = manifest.resourceLimits;
    if (rl.network !== "none") return "network_access_forbidden";
    if (rl.fs !== "none") return "filesystem_access_forbidden";
    if (typeof rl.timeoutMs !== "number" || !Number.isFinite(rl.timeoutMs) || rl.timeoutMs <= 0 ||
      rl.timeoutMs > MAX_TIMEOUT_MS)
      return "invalid_timeout_limit";
    if (rl.cpuSeconds !== undefined &&
      (typeof rl.cpuSeconds !== "number" || !Number.isInteger(rl.cpuSeconds) || rl.cpuSeconds < 1 ||
        rl.cpuSeconds > MAX_CPU_SECONDS))
      return "invalid_cpu_limit";
    if (typeof rl.maxHeapMiB !== "number" || !Number.isFinite(rl.maxHeapMiB) || rl.maxHeapMiB <= 0 ||
      rl.maxHeapMiB > MAX_HEAP_MIB)
      return "invalid_heap_limit";
    if (typeof manifest.code !== "string" || !manifest.code.length) return "invalid_guard_code";
    if (Buffer.byteLength(manifest.code, "utf8") > MAX_CODE_BYTES) return "guard_code_too_large";
    if (typeof manifest.inputSchema !== "string") return "invalid_guard_input_schema";
    const parsedSchema = parseGuardInputSchema(manifest.inputSchema);
    return parsedSchema.ok ? undefined : parsedSchema.reason;
  } catch {
    return "invalid_guard_manifest";
  }
}

const escapeSeatbeltLiteral = (p: string) => {
  if (/[\x00-\x1f\x7f]/.test(p)) throw new Error("unsafe_sandbox_path");
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
};

function isOverlyBroadSeatbeltRoot(dir: string): boolean {
  const segs = resolve(dir).split("/").filter(Boolean);
  if (segs.length <= 2) return true;
  if (segs[0] === "Users" && segs.length <= 3) return true;
  if (segs[0] === "private" && segs.length <= 3) return true;
  return false;
}

function safeRealpath(p: string): string {
  if (!existsSync(p)) return resolve(p);
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function resolveNodeRuntimeRoots(nodeBin: string): string[] {
  const realBin = safeRealpath(nodeBin);
  const roots = new Set<string>();
  const parentRoot = safeRealpath(resolve(realBin, "..", ".."));
  // v1.1.1-check: Refuse overly broad depth<=2 parent roots (e.g. "/", "/home", "/home/<u>", "/tmp", "/usr/local");
  // fall back to narrower bin directory if depth >= 3, otherwise allow only exact `realBin` literal.
  if (!isOverlyBroadSeatbeltRoot(parentRoot)) {
    roots.add(parentRoot);
  } else {
    const binDir = safeRealpath(resolve(realBin, ".."));
    if (!isOverlyBroadSeatbeltRoot(binDir)) roots.add(binDir);
  }
  const brewDirs = realBin.startsWith("/opt/homebrew/") ? ["/opt/homebrew/opt", "/opt/homebrew/Cellar", "/opt/homebrew/etc"]
    : realBin.startsWith("/usr/local/Cellar/") ? ["/usr/local/opt", "/usr/local/Cellar", "/usr/local/etc"] : [];
  for (const d of brewDirs) if (existsSync(d)) roots.add(d);
  return [...roots].sort();
}

function collectAncestorLiterals(paths: readonly string[]): string[] {
  const out = new Set<string>(["/", "/dev", "/private", "/private/var", "/usr", "/usr/bin"]);
  for (const raw of paths) {
    let cur = resolve(raw);
    while (cur && cur !== "/") {
      const parent = resolve(cur, "..");
      if (parent === cur) break;
      out.add(parent);
      cur = parent;
    }
  }
  return [...out].sort();
}

export function buildDenyDefaultSeatbeltProfile(nodeBin: string): string {
  const realBin = safeRealpath(nodeBin);
  const rawSubpaths = [...new Set([
    ...resolveNodeRuntimeRoots(nodeBin),
    "/System",
    "/usr/lib",
    "/usr/share",
    "/private/var/db",
  ])].sort();
  const allowedSubpaths = rawSubpaths
    .map((p) => `(subpath "${escapeSeatbeltLiteral(p)}")`)
    .join(" ");
  // Explicit metadata whitelist: allow stat() ONLY on allowed runtime subpaths and exact literal
  // path-traversal ancestors of nodeBin/subpaths — NEVER global `(allow file-read-metadata)` or `(subpath "/Users")`.
  const metadataLiterals = [...new Set([
    ...collectAncestorLiterals([...rawSubpaths, nodeBin, realBin]),
    nodeBin,
    realBin,
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
    "/dev/dtracehelper",
    "/usr/bin/sandbox-exec",
  ])]
    .sort()
    .map((p) => `(literal "${escapeSeatbeltLiteral(p)}")`)
    .join(" ");
  return [
    "(version 1)(deny default)(allow process-exec*)(allow sysctl-read)(allow mach-lookup)",
    `(allow file-read-metadata ${allowedSubpaths} ${metadataLiterals})`,
    "(allow file-map-executable)(allow process-info* (target self))",
    `(allow file-read* ${allowedSubpaths} (literal "/") (literal "${escapeSeatbeltLiteral(realBin)}") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/dtracehelper"))`,
    '(allow file-read-data (literal "/usr/bin/sandbox-exec"))',
  ].join("");
}

function buildLinuxBwrapArgs(nodeBin: string): string[] {
  const realBin = safeRealpath(nodeBin);
  const args = [
    "--unshare-all", "--unshare-pid", "--unshare-ipc", "--unshare-net",
    "--cap-drop", "ALL", "--die-with-parent", "--new-session",
    "--tmpfs", "/", "--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
  ];
  for (const name of ["lib", "lib32", "lib64"]) {
    const top = `/${name}`;
    if (!existsSync(top)) continue;
    const st = lstatSync(top);
    if (st.isSymbolicLink()) args.push("--symlink", readlinkSync(top), top);
    else if (st.isDirectory()) args.push("--ro-bind", top, top);
  }
  for (const dir of ["/usr/lib", "/usr/lib32", "/usr/lib64", "/usr/share"]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  if (existsSync("/etc/ld.so.cache")) {
    args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  }
  // Bind only the exact Node binary (and sibling lib/ for custom Node installations) —
  // never expose /bin, /sbin, /usr/bin, /etc/passwd, or writable /tmp inside fs:"none" guards.
  args.push("--ro-bind", realBin, realBin);
  if (nodeBin !== realBin && existsSync(nodeBin)) {
    args.push("--ro-bind", nodeBin, nodeBin);
  }
  const siblingLib = safeRealpath(resolve(realBin, "..", "..", "lib"));
  if (!siblingLib.startsWith("/usr/lib") && siblingLib !== "/lib" && existsSync(siblingLib)) {
    args.push("--ro-bind", siblingLib, siblingLib);
  }
  args.push("--chdir", "/tmp", "--remount-ro", "/");
  return args;
}

let bwrapAvailableCache: boolean | undefined;
function hasLinuxBwrap(): boolean {
  if (bwrapAvailableCache !== undefined) return bwrapAvailableCache;
  try {
    execFileSync("bwrap", ["--version"], { stdio: "ignore", timeout: 2000 });
    bwrapAvailableCache = true;
  }
  catch { bwrapAvailableCache = false; }
  return bwrapAvailableCache;
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
}

const CHILD_HARNESS = `
"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const failClosed = (err) => {
  let out = "guard_exception\\n";
  try {
    if (
      err &&
      typeof err === "object" &&
      (err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ||
        /^Script execution timed out/i.test(String("message" in err ? err.message : "")))
    ) {
      out = "Script execution timed out\\n";
    }
  } catch {}
  try { process.stderr.write(out); } catch {}
  process.exit(1);
};
process.on("unhandledRejection", () => failClosed(null));
process.on("uncaughtException", (err) => failClosed(err));
for (const k of ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"]) { try { delete globalThis[k]; } catch {} }
try {
  const payload = JSON.parse(fs.readFileSync(0, "utf8"));
  const sandbox = Object.create(null);
  const ctx = vm.createContext(sandbox, { name: "keelbay-isolated-negative-guard", codeGeneration: { strings: false, wasm: false } });
  const guardFn = vm.compileFunction("'use strict';\\n" + String(payload.code), ["input"], { parsingContext: ctx, filename: "negative-guard.js" });
  Object.defineProperty(sandbox, "__guard", { value: guardFn, enumerable: false, configurable: false, writable: false });
  Object.defineProperty(sandbox, "__inJson", { value: JSON.stringify(payload.input), enumerable: false, configurable: false, writable: false });
  const serialized = vm.runInContext("'use strict'; (function() { const __inp = Object.freeze(JSON.parse(__inJson)); const __res = __guard(__inp); return JSON.stringify({ ok: true, result: __res }); })()", ctx, { timeout: payload.timeoutMs });
  if (typeof serialized !== "string") {
    failClosed(null);
  }
  process.stdout.write(serialized);
} catch (err) {
  failClosed(err);
}
`;

function buildOsSandboxCommand(options: {
  nodeArgs: string[];
  cpuSeconds?: number;
  maxHeapMiB?: number;
}): { ok: true; command: OsSandboxCommand } | { ok: false; reason: "sandbox_unavailable" } {
  const cpuSeconds = Math.min(MAX_CPU_SECONDS, Math.max(1, Math.floor(options.cpuSeconds ?? 1)));
  const maxHeapMiB = Math.min(MAX_HEAP_MIB, Math.max(8, Math.floor(options.maxHeapMiB ?? 32)));
  const nodeBin = existsSync(process.execPath) ? realpathSync(process.execPath) : process.execPath;
  const fullNodeCmd = [nodeBin, ...options.nodeArgs];
  if (process.platform === "darwin") {
    if (!existsSync(SEATBELT_BIN)) return { ok: false, reason: "sandbox_unavailable" };
    const profile = buildDenyDefaultSeatbeltProfile(nodeBin);
    return {
      ok: true,
      command: {
        cmd: "/bin/sh",
        args: ["-c", DARWIN_SANDBOX_SH, "--", String(cpuSeconds), profile, ...fullNodeCmd],
        sandboxLabel: "macos_seatbelt_deny_default_readonly",
        platform: process.platform,
        cpuSeconds,
        maxHeapMiB,
        nodeBin,
        seatbeltProfile: profile,
      },
    };
  }
  if (process.platform === "linux") {
    if (!hasLinuxBwrap()) return { ok: false, reason: "sandbox_unavailable" };
    return {
      ok: true,
      command: {
        cmd: "/bin/sh",
        args: [
          "-c",
          LINUX_SANDBOX_SH,
          "--",
          String(cpuSeconds),
          ...buildLinuxBwrapArgs(nodeBin),
          "--",
          ...fullNodeCmd,
        ],
        sandboxLabel: "linux_bwrap_unshare_all_readonly",
        platform: process.platform,
        cpuSeconds,
        maxHeapMiB,
        nodeBin,
      },
    };
  }
  return { ok: false, reason: "sandbox_unavailable" };
}

export function buildOsSandboxProbeCommand(options: {
  nodeCode: string;
  cpuSeconds?: number;
  maxHeapMiB?: number;
}): { ok: true; command: OsSandboxCommand } | { ok: false; reason: "sandbox_unavailable" } {
  const maxHeapMiB = Math.min(MAX_HEAP_MIB, Math.max(8, Math.floor(options.maxHeapMiB ?? 32)));
  return buildOsSandboxCommand({
    nodeArgs: [`--max-old-space-size=${maxHeapMiB}`, "-e", options.nodeCode],
    cpuSeconds: options.cpuSeconds ?? 1,
    maxHeapMiB,
  });
}

function classifyGuardOutput(stdout: string, durationMs: number, sandbox: string): GuardExecutionResult {
  let parsed: { ok?: boolean; result?: unknown };
  try { parsed = JSON.parse(stdout || "{}") as { ok?: boolean; result?: unknown }; }
  catch { return { status: "error", reason: "invalid_guard_output_json", durationMs, sandbox }; }
  const raw = parsed.result;
  if (raw === "ok" || raw === true) return { status: "ok", durationMs, sandbox };
  if (raw === "reject" || raw === false)
    return { status: "reject", reason: "guard_rejected", durationMs, sandbox };
  if (raw && typeof raw === "object") {
    const verdict = (raw as { verdict?: unknown }).verdict;
    if (verdict === "reject") return { status: "reject", reason: "guard_rejected", durationMs, sandbox };
    if (verdict === "ok") return { status: "ok", durationMs, sandbox };
  }
  return { status: "error", reason: "invalid_guard_output_shape", durationMs, sandbox };
}

function classifyGuardProcessResult(
  code: number | null,
  signal: NodeJS.Signals | null,
  stdout: string,
  stderr: string,
  durationMs: number,
  sandbox: string,
): GuardExecutionResult {
  if (signal === "SIGXCPU" || code === 152)
    return { status: "error", reason: "guard_cpu_limit", durationMs, sandbox };
  if (signal === "SIGKILL" || signal === "SIGTERM")
    return { status: "error", reason: "guard_killed_or_timeout", durationMs, sandbox };
  if (code !== 0) {
    const errText = stderr.trim();
    const reason: GuardReasonCode = /heap out of memory|Allocation failed/i.test(errText)
      ? "guard_oom" : /timed out/i.test(errText) ? "guard_timeout" : "guard_exception";
    return { status: "error", reason, durationMs, sandbox };
  }
  return classifyGuardOutput(stdout, durationMs, sandbox);
}

type GuardInputPayload = { task: string; result: string; basis: string; parameters?: Record<string, string> };

function prepareGuardExecution(manifest: unknown, input: GuardInputPayload, started: number):
  | { ok: true; command: OsSandboxCommand; stdinJson: string; timeoutMs: number }
  | { ok: false; result: GuardExecutionResult } {
  const invalid = validateGuardManifest(manifest);
  if (invalid)
    return { ok: false, result: { status: "error", reason: invalid, durationMs: Date.now() - started } };
  const validManifest = manifest as GuardManifest;
  const parsedSchema = parseGuardInputSchema(validManifest.inputSchema);
  if (!parsedSchema.ok)
    return { ok: false, result: { status: "error", reason: parsedSchema.reason, durationMs: Date.now() - started } };
  if (!validateGuardInput(parsedSchema.schema, input))
    return {
      ok: false,
      result: { status: "error", reason: "invalid_guard_input", durationMs: Date.now() - started },
    };
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(50, Math.floor(validManifest.resourceLimits.timeoutMs)));
  const cpuSeconds = Math.min(
    MAX_CPU_SECONDS,
    Math.max(1, validManifest.resourceLimits.cpuSeconds ?? Math.ceil(timeoutMs / 1000)),
  );
  const maxHeapMiB = Math.min(MAX_HEAP_MIB, Math.max(8, Math.floor(validManifest.resourceLimits.maxHeapMiB)));
  const built = buildOsSandboxCommand({
    nodeArgs: ["--permission", `--max-old-space-size=${maxHeapMiB}`, "-e", CHILD_HARNESS],
    cpuSeconds,
    maxHeapMiB,
  });
  if (!built.ok)
    return { ok: false, result: { status: "error", reason: built.reason, durationMs: Date.now() - started } };
  const vmTimeoutMs = validManifest.resourceLimits.cpuSeconds !== undefined
    ? Math.max(timeoutMs, cpuSeconds * 1000 + 200)
    : timeoutMs;
  return {
    ok: true,
    command: built.command,
    stdinJson: JSON.stringify({ code: validManifest.code, input, timeoutMs: vmTimeoutMs }),
    timeoutMs,
  };
}

/** Execute an adopted NegativeGuard inside an OS-hardened, network/fs/fork-denied, CPU & heap bounded child process. */
export function executeNegativeGuard(manifest: unknown, input: GuardInputPayload): GuardExecutionResult {
  const started = Date.now();
  try {
    const prep = prepareGuardExecution(manifest, input, started);
    if (!prep.ok) return prep.result;
    const { cmd, args, sandboxLabel } = prep.command;
    const child = spawnSync(cmd, args, {
      input: prep.stdinJson, encoding: "utf8", env: {}, timeout: prep.timeoutMs + 250,
      killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, stdio: ["pipe", "pipe", "pipe"],
    });
    const durationMs = Date.now() - started;
    if (child.error) {
      const code = (child.error as NodeJS.ErrnoException).code;
      return {
        status: "error",
        reason: code === "ETIMEDOUT"
          ? "guard_timeout"
          : code === "ENOBUFS" ? "guard_output_limit" : "guard_spawn_error",
        durationMs,
        sandbox: sandboxLabel,
      };
    }
    return classifyGuardProcessResult(
      child.status,
      child.signal,
      child.stdout || "",
      child.stderr || "",
      durationMs,
      sandboxLabel,
    );
  } catch {
    return { status: "error", reason: "guard_exception", durationMs: Date.now() - started };
  }
}

/** Async variant spawning the OS-sandboxed child in its own detached PGID for clean full-group teardown. */
export function executeNegativeGuardAsync(
  manifest: unknown,
  input: GuardInputPayload,
): Promise<GuardExecutionResult> {
  const started = Date.now();
  try {
    const prep = prepareGuardExecution(manifest, input, started);
    if (!prep.ok) return Promise.resolve(prep.result);
    const { cmd, args, sandboxLabel } = prep.command;
    return new Promise((resolvePromise) => {
      const child = spawn(cmd, args, { env: {}, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let finished = false;
      let forcedReason: GuardReasonCode | undefined;
      const teardown = (reason?: GuardReasonCode) => {
        if (reason && !forcedReason) forcedReason = reason;
        killProcessGroup(child.pid);
      };
      const timer = setTimeout(() => teardown("guard_timeout"), prep.timeoutMs + 250);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
          teardown("guard_output_limit");
          return;
        }
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on(
        "data",
        (chunk: string) => { if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length); },
      );
      child.stdin.end(prep.stdinJson);
      child.on("error", () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        teardown();
        resolvePromise({
          status: "error",
          reason: "guard_spawn_error",
          durationMs: Date.now() - started,
          sandbox: sandboxLabel,
        });
      });
      child.on("close", (code, signal) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        killProcessGroup(child.pid);
        const durationMs = Date.now() - started;
        resolvePromise(forcedReason
          ? { status: "error", reason: forcedReason, durationMs, sandbox: sandboxLabel }
          : classifyGuardProcessResult(code, signal, stdout, stderr, durationMs, sandboxLabel));
      });
    });
  } catch {
    return Promise.resolve({ status: "error", reason: "guard_exception", durationMs: Date.now() - started });
  }
}

/** Production persistent NegativeGuard service mounted automatically with `learning` (`KEELBAY-P0-003`). */
export class SandboxGuardService {
  private readonly guards: Map<string, unknown>;
  private readonly quarantined = new Map<string, GuardReasonCode>();
  private revision = 0;

  constructor(private readonly host: Host) {
    this.guards = host.store.records<unknown>("learning.guards");
    this.auditPersistedGuards();
  }

  getRevision(): number {
    return this.revision;
  }

  private auditPersistedGuards(): {
    valid: Array<[string, GuardManifest]>;
    corrupt: Array<[string, GuardReasonCode]>
  } {
    this.quarantined.clear();
    const valid: Array<[string, GuardManifest]> = [];
    const corrupt: Array<[string, GuardReasonCode]> = [];
    for (const [key, raw] of [...this.guards.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)))) {
      const invalid = validateGuardManifest(raw);
      if (invalid) {
        const safeKey = typeof key === "string" && key.trim() ? key : "corrupt_guard";
        this.quarantined.set(safeKey, invalid);
        corrupt.push([safeKey, invalid]);
      } else valid.push([key, raw as GuardManifest]);
    }
    return { valid, corrupt };
  }

  list(): GuardManifest[] { return this.auditPersistedGuards().valid.map(([, m]) => m); }
  corruptCount(): number { return this.auditPersistedGuards().corrupt.length; }
  count(): number { return this.guards.size; }

  register(manifest: GuardManifest): GuardManifest {
    const invalid = validateGuardManifest(manifest);
    requireThat(!invalid, invalid ?? "invalid_guard_manifest", 422);
    this.host.store.command(this.host.bus, (tx) => {
      this.host.store.putRecord(tx, "learning.guards", manifest.id, manifest);
      put(tx, this.guards, manifest.id, manifest);
    });
    this.revision++;
    this.auditPersistedGuards();
    return manifest;
  }

  remove(guardId: string): { removed: boolean } {
    if (!this.guards.has(guardId)) return { removed: false };
    this.host.store.command(this.host.bus, (tx) => {
      tx.check();
      const existed = this.guards.has(guardId);
      const previous = this.guards.get(guardId);
      this.host.store.removeRecord(tx, "learning.guards", guardId);
      tx.rollback(() => {
        if (existed) this.guards.set(guardId, previous);
        else this.guards.delete(guardId);
      });
      this.guards.delete(guardId);
    });
    this.revision++;
    this.auditPersistedGuards();
    return { removed: true };
  }

  evaluate(
    sample: { task: string },
    answer: { result: string; basis: string },
  ): { rejected: boolean; guardId?: string; reason?: GuardReasonCode } {
    try {
      const { valid, corrupt } = this.auditPersistedGuards();
      if (corrupt.length > 0) return { rejected: true, guardId: corrupt[0]![0], reason: corrupt[0]![1] };
      for (const [key, manifest] of valid) {
        try {
          const res = executeNegativeGuard(manifest, {
            task: sample.task,
            result: answer.result,
            basis: answer.basis,
          });
          if (res.status !== "ok") return { rejected: true, guardId: manifest.id, reason: res.reason };
        } catch {
          return { rejected: true, guardId: key || "corrupt_guard", reason: "guard_exception" };
        }
      }
      return { rejected: false };
    } catch {
      return { rejected: true, guardId: "corrupt_guard", reason: "guard_exception" };
    }
  }
}

export const sandboxGuard: Plugin = {
  name: "sandbox-guard",
  requires: ["learning"],
  install(host) {
    const service = new SandboxGuardService(host);
    host.provide(service);
    const owner = (actor: string) => actor === "user";
    host.tool("keelbay_learning_guard_register", "Register and persist an owner-adopted executable NegativeGuard manifest for OS-sandboxed replay verification.",
      z.strictObject({ manifest: guardManifestSchema }), false, (_, i) => service.register(i.manifest), owner);
    host.tool("keelbay_learning_guard_remove", "Remove a persisted NegativeGuard manifest from learning.guards.",
      z.strictObject({ id: z.string().min(1).max(120) }), false, (_, i) => service.remove(i.id), owner);
    host.tool("keelbay_learning_guard_list", "List all persisted owner-adopted NegativeGuard manifests mounted in this daemon.",
      z.strictObject({}), true, () => ({ guards: service.list() }), owner);
  },
};

export function sandboxNegativeGuardPlugin(manifest: unknown): Plugin {
  const safeId = isPlainObject(manifest) && typeof manifest.id === "string" && manifest.id.trim()
    ? manifest.id.trim()
    : "corrupt_guard";
  return replayEvaluatorPlugin({
    id: `sandbox-guard:${safeId}`,
    role: "negative_guard",
    check(sample, answer) {
      try {
        return executeNegativeGuard(
          manifest,
          { task: sample.task, result: answer.result, basis: answer.basis },
        ).status === "ok"
          ? "ok"
          : "reject";
      }
      catch { return "reject"; }
    },
  });
}
