import { execFile } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { antigravityCli, codexCli } from "@keelbay/adapters";
import { modes, type LocalReadiness, type Mode } from "./modules/learning/background.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import type { Registry } from "./modules/learning/registry.js";
import type { DaemonRuntime } from "./runtime.js";

const runFile = promisify(execFile);

export const PRODUCTION_DEFAULTS = {
  dailySteps: 800,
  idleSeconds: 90,
  dailyCalls: 300,
  perRoot: 64,
  timeoutSeconds: 180,
} as const;

/** Empirical-admission default modes for a fresh workspace. Each RSI layer remains enabled only when proven positive-gain, zero-regression, and cost-compliant. */
export const DEFAULT_ENABLED_MODES: readonly Mode[] = ["memory", "individual", "team"];

const MLX_EMBED_SNAPSHOT = join("jina", "jina-embeddings-v5-text-small-retrieval-mlx", "781222631dc5a740773506791637e47a65f3157c", "model.safetensors");
const MLX_RERANK_SNAPSHOT = join("jina", "jina-reranker-v3.5-mlx", "3dd4ac901ccdcac85abe3815df0a0aaaf44e4a21", "model.safetensors");

export type LocalProbeResult = LocalReadiness & {
  semantic: LocalReadiness["semantic"] & { python?: string; cacheDir?: string };
};

export type ProbeDeps = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  codexBinary?: () => Promise<string | undefined>;
  antigravityBinary?: () => Promise<string | undefined>;
  checkPythonMlx?: (python: string, cacheDir?: string) => Promise<boolean>;
};

export function isIntelligenceDisabled(argv: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): boolean {
  if (argv.includes("--off")) return true;
  const flag = String(env.KEELBAY_DISABLE_INTELLIGENCE ?? "").trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

/** Single authoritative semantic cache directory lookup shared by bootstrap and LocalMlxClient. */
export function resolveSemanticCacheDir(env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? homedir()): string | undefined {
  const candidates = [
    env.KEELBAY_SEMANTIC_CACHE,
    join(home, ".cache", "keelbay", "semantic"),
  ].filter((x): x is string => Boolean(x));
  for (const dir of candidates) {
    if (existsSync(join(dir, MLX_EMBED_SNAPSHOT)) && existsSync(join(dir, MLX_RERANK_SNAPSHOT))) {
      return dir;
    }
  }
  return undefined;
}

export function resolveSemanticScriptPath(): string {
  const candidates = [
    fileURLToPath(new URL("./modules/semantic-mlx.py", import.meta.url)),
    fileURLToPath(new URL("./semantic-mlx.py", import.meta.url)),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

function inspectCodexIsolatedAuth(env: NodeJS.ProcessEnv): { ok: boolean; reason?: string } {
  // Respect isolated.ts boundary: isolated Codex runs require KEELBAY_ISOLATED_CODEX_HOME/auth.json.
  const isolatedHome = env.KEELBAY_ISOLATED_CODEX_HOME;
  if (!isolatedHome) return { ok: false, reason: "missing_env" };
  const authPath = join(isolatedHome, "auth.json");
  if (!existsSync(authPath)) return { ok: false, reason: "missing_auth_file" };
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as {
      tokens?: { access_token?: unknown; account_id?: unknown };
    };
    const valid =
      typeof parsed?.tokens?.access_token === "string" &&
      parsed.tokens.access_token.length > 0 &&
      typeof parsed?.tokens?.account_id === "string" &&
      parsed.tokens.account_id.length > 0;
    return valid ? { ok: true } : { ok: false, reason: "incomplete_auth_tokens" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.name : "invalid_auth_json" };
  }
}

function hasAntigravityLocalState(home: string): boolean {
  return existsSync(join(home, ".gemini")) || existsSync(join(home, ".antigravity"));
}

async function executableExists(file: string): Promise<boolean> {
  return access(file, constants.X_OK).then(() => true, () => false);
}

async function defaultCheckPythonMlx(python: string, cacheDir?: string): Promise<boolean> {
  const scriptPath = resolveSemanticScriptPath();
  if (cacheDir && existsSync(scriptPath)) {
    return runFile(python, [scriptPath, "--health", "--cache-dir", cacheDir], {
      timeout: 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    }).then(() => true, () => false);
  }
  return runFile(python, ["-c", "import mlx.core, mlx_lm, tokenizers, numpy"], {
    timeout: 4000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  }).then(() => true, () => false);
}

async function findMlxPython(
  env: NodeJS.ProcessEnv,
  home: string,
  cacheDir: string,
  check: (python: string, cacheDir?: string) => Promise<boolean>,
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (env.KEELBAY_SEMANTIC_PYTHON) candidates.push(env.KEELBAY_SEMANTIC_PYTHON);
  if (env.VIRTUAL_ENV) candidates.push(join(env.VIRTUAL_ENV, "bin", "python"));
  candidates.push(join(home, ".keelbay", "venv", "bin", "python"));
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, "python3"));
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!(await executableExists(candidate))) continue;
    if (await check(candidate, cacheDir)) return candidate;
  }
  return undefined;
}

/** Read-only local capability probe. Never mutates external configs, credentials, or caches. */
export async function probeLocalCapabilities(deps: ProbeDeps = {}): Promise<LocalProbeResult> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? env.HOME ?? homedir();
  const platform = deps.platform ?? process.platform;
  const [codexBin, agyBin] = await Promise.all([
    (deps.codexBinary ?? codexCli.binary)(),
    (deps.antigravityBinary ?? antigravityCli.binary)(),
  ]);
  // Isolated seatbelt execution requires macOS plus valid host binary & credentials.
  const canIsolate = platform === "darwin";
  const codexAuth = inspectCodexIsolatedAuth(env);
  const codex = canIsolate && Boolean(codexBin) && codexAuth.ok;
  const codexHint =
    canIsolate && Boolean(codexBin) && !codexAuth.ok
      ? "Codex CLI detected, but KEELBAY_ISOLATED_CODEX_HOME/auth.json is not configured (using isolated auth boundary)."
      : undefined;
  const antigravity = canIsolate && Boolean(agyBin) && hasAntigravityLocalState(home);
  const hosts = { codex, antigravity, ...(codexHint ? { codexHint } : {}) };

  const cacheDir = resolveSemanticCacheDir(env, home);
  if (!cacheDir) {
    return {
      hosts,
      semantic: {
        ready: false,
        reason: "missing_model_cache",
        hint: "FTS5 active (local Jina MLX model cache not found)",
      },
    };
  }
  const python = await findMlxPython(env, home, cacheDir, deps.checkPythonMlx ?? defaultCheckPythonMlx);
  if (!python) {
    return {
      hosts,
      semantic: {
        ready: false,
        cacheDir,
        reason: "missing_mlx_python",
        hint: "FTS5 active (set KEELBAY_SEMANTIC_PYTHON to a Python with exact MLX/Jina runtime & verified snapshots)",
      },
    };
  }
  return {
    hosts,
    semantic: { ready: true, python, cacheDir },
  };
}

export type BootstrapOptions = {
  /**
   * Explicit owner authorization to bind detected outbound paid model routes on
   * either a fresh workspace or an already-bootstrapped workspace.
   * Without `authorizeOutboundModels: true`, outbound model billing is NEVER silently enabled.
   */
  authorizeOutboundModels?: boolean;
};

/**
 * Enable Keelbay's zero-cost local intelligence stack out of the box on a fresh production workspace,
 * and idempotently refresh readiness/local semantic capability on subsequent boots.
 * Outbound paid model bindings are attached ONLY when `options.authorizeOutboundModels === true`;
 * otherwise detected hosts surface `pendingModelAuthorization: true` with `recommendedBindings`.
 * Never overwrites owner-customized policies and never silently starts outbound model billing.
 */
export function bootstrapIntelligence(
  runtime: DaemonRuntime,
  probed: LocalProbeResult,
  options: BootstrapOptions = {},
): { applied: boolean; pendingModelAuthorization?: boolean } {
  const registry = runtime.modules.service<Registry>("learning");
  if (!registry) return { applied: false };
  const bg = registry.runtime;
  const bindings = defaultModelBindings(probed.hosts);
  const alreadySaved = bg.hasSavedPolicy();
  if (alreadySaved) {
    const cur = bg.policy;
    const meta = bg.policyMeta;
    const semanticCanUpgrade =
      meta.semanticSource === "auto" && !cur.semantic && probed.semantic.ready && runtime.modules.has("semantic");
    const modelsCanUpgrade = meta.modelsSource === "auto" && !cur.models && Boolean(bindings);
    const applyModelsNow = modelsCanUpgrade && options.authorizeOutboundModels === true;
    const pendingModelAuthorization = modelsCanUpgrade && !applyModelsNow;

    if (semanticCanUpgrade || applyModelsNow) {
      bg.configure(
        {
          expectedRevision: cur.revision,
          enabled: cur.enabled,
          dailySteps: cur.dailySteps,
          idleSeconds: cur.idleSeconds,
          paused: cur.paused,
          ...(semanticCanUpgrade ? { semantic: true } : {}),
          ...(applyModelsNow
            ? {
                models: {
                  bindings: bindings!,
                  dailyCalls: PRODUCTION_DEFAULTS.dailyCalls,
                  perRoot: PRODUCTION_DEFAULTS.perRoot,
                  timeoutSeconds: PRODUCTION_DEFAULTS.timeoutSeconds,
                },
              }
            : {}),
        },
        {
          ...(semanticCanUpgrade ? { semanticSource: "auto" } : {}),
          ...(applyModelsNow ? { modelsSource: "owner" } : {}),
        },
      );
      bg.setReadiness({
        hosts: probed.hosts,
        semantic: { ready: probed.semantic.ready, reason: probed.semantic.reason, hint: probed.semantic.hint },
        autoConfigured: true,
        ...(pendingModelAuthorization
          ? { pendingModelAuthorization: true, recommendedBindings: bindings! }
          : { pendingModelAuthorization: false }),
      });
      return { applied: true, ...(pendingModelAuthorization ? { pendingModelAuthorization: true } : {}) };
    }

    bg.setReadiness({
      hosts: probed.hosts,
      semantic: { ready: probed.semantic.ready, reason: probed.semantic.reason, hint: probed.semantic.hint },
      autoConfigured: false,
      ...(pendingModelAuthorization
        ? { pendingModelAuthorization: true, recommendedBindings: bindings! }
        : { pendingModelAuthorization: false }),
    });
    return { applied: false, ...(pendingModelAuthorization ? { pendingModelAuthorization: true } : {}) };
  }
  const available: Mode[] = DEFAULT_ENABLED_MODES.filter((m) => modes.includes(m) && runtime.modules.has(m));
  const authorizeModelsNow = Boolean(bindings) && options.authorizeOutboundModels === true;
  const pendingModelAuthorization = Boolean(bindings) && !authorizeModelsNow;
  const models = authorizeModelsNow
    ? {
        bindings: bindings!,
        dailyCalls: PRODUCTION_DEFAULTS.dailyCalls,
        perRoot: PRODUCTION_DEFAULTS.perRoot,
        timeoutSeconds: PRODUCTION_DEFAULTS.timeoutSeconds,
      }
    : null;
  bg.configure(
    {
      expectedRevision: bg.policy.revision,
      enabled: available,
      // Keep both automatic supply and active memory_search online by default.
      memoryOnRequest: false,
      sessionInheritance: true,
      autoCapture: true,
      dailySteps: PRODUCTION_DEFAULTS.dailySteps,
      idleSeconds: PRODUCTION_DEFAULTS.idleSeconds,
      paused: false,
      evolutionPaused: false,
      backfill: "on",
      maintenance: "on",
      replayRepeats: 2,
      semantic: probed.semantic.ready && runtime.modules.has("semantic"),
      models,
    },
    { modelsSource: authorizeModelsNow ? "owner" : "auto", semanticSource: "auto" },
  );
  bg.setReadiness({
    hosts: probed.hosts,
    semantic: { ready: probed.semantic.ready, reason: probed.semantic.reason, hint: probed.semantic.hint },
    autoConfigured: true,
    ...(pendingModelAuthorization
      ? { pendingModelAuthorization: true, recommendedBindings: bindings! }
      : { pendingModelAuthorization: false }),
  });
  return { applied: true, ...(pendingModelAuthorization ? { pendingModelAuthorization: true } : {}) };
}

export function formatStartupReadiness(disabled: boolean, probed?: LocalProbeResult): string {
  if (disabled) return "intelligence: off (--off / KEELBAY_DISABLE_INTELLIGENCE)";
  if (!probed) return "intelligence: manual";
  const hosts = [
    ...(probed.hosts.codex ? ["codex"] : []),
    ...(probed.hosts.antigravity ? ["antigravity"] : []),
  ];
  const hostText = hosts.length ? hosts.join("+") : "local-only (no isolated CLI login detected)";
  const codexNote = probed.hosts.codexHint ? ` · note: ${probed.hosts.codexHint}` : "";
  const semanticText = probed.semantic.ready ? "MLX hybrid ready" : (probed.semantic.hint ?? "FTS5");
  return `intelligence: active (memory + evolution) · models: ${hostText} · search: ${semanticText}${codexNote}`;
}

