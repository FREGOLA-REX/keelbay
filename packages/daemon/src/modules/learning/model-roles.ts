import type { ModelReceipt, NativeRoute } from "@keelbay/adapters";
import type { ScopedToolSpec } from "@keelbay/mcp";
import type { UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { key, requireThat } from "../host.js";
import { materialHash } from "./evidence.js";
import type { OriginalFile, Projection } from "./model-originals.js";
import type { Mode } from "./background.js";

const codexMini = { provider: "codex", model: "gpt-5.4-mini", effort: "high" } as const;
const geminiFlash = { provider: "antigravity", model: "gemini-2.5-flash", effort: "high" } as const;
const codexPrimary = { provider: "codex", model: "gpt-5.4", effort: "high" } as const;
const geminiPro = { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" } as const;
const codexCode = { provider: "codex", model: "gpt-5.3-codex", effort: "high" } as const;
export const routes = {
  blind_draft: [geminiPro, codexPrimary],
  verify: [codexMini, geminiFlash, codexPrimary, geminiPro, codexCode],
  memory_backfill: [codexMini, geminiFlash], memory_maintenance: [codexMini, geminiFlash],
  learning_evaluator: [geminiPro, codexPrimary], learning_study: [codexPrimary, geminiPro], review: [geminiPro, codexPrimary], replay_judge: [geminiPro, codexPrimary],
  adoption_reflection: [geminiPro, codexPrimary],
  replay_execution: [codexMini, geminiFlash, codexCode, codexPrimary],
} satisfies Record<string, NativeRoute[]>;

/** Publicly documented provider/model support matrix exposed to CLI, Web Studio, and docs. */
export const PUBLIC_MODEL_MATRIX = [
  {
    provider: "codex" as const,
    platforms: ["darwin"] as const,
    isolation: "sandbox-exec seatbelt + ephemeral CODEX_HOME + KEELBAY_ISOLATED_CODEX_HOME/auth.json",
    models: [
      {
        model: codexMini.model,
        effort: codexMini.effort,
        roles: ["verify", "memory_backfill", "memory_maintenance", "replay_execution"],
      },
      {
        model: codexPrimary.model,
        effort: codexPrimary.effort,
        roles: [
          "blind_draft",
          "verify",
          "learning_evaluator",
          "learning_study",
          "review",
          "replay_judge",
          "adoption_reflection",
          "replay_execution",
        ],
      },
      { model: codexCode.model, effort: codexCode.effort, roles: ["verify", "replay_execution"] },
    ],
  },
  {
    provider: "antigravity" as const,
    platforms: ["darwin"] as const,
    isolation: "sandbox-exec seatbelt + ACP --gemini-dir ephemeral root",
    models: [
      {
        model: geminiFlash.model,
        effort: geminiFlash.effort,
        roles: ["verify", "memory_backfill", "memory_maintenance", "replay_execution"],
      },
      {
        model: geminiPro.model,
        effort: geminiPro.effort,
        roles: [
          "blind_draft",
          "verify",
          "learning_evaluator",
          "learning_study",
          "review",
          "replay_judge",
          "adoption_reflection",
        ],
      },
    ],
  },
] as const;

/**
 * Resolve optional user-configured model routes from `KEELBAY_MODEL_ROUTES` JSON
 * (validated strictly against `{ provider, model, effort }`), falling back cleanly to `routes`.
 */
export function configuredRoutes(env: NodeJS.ProcessEnv = process.env): Record<Role, NativeRoute[]> {
  const raw = env.KEELBAY_MODEL_ROUTES?.trim();
  if (!raw) return routes;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const merged: Record<string, NativeRoute[]> = { ...routes };
    for (const roleName of Object.keys(routes) as Role[]) {
      const candidate = parsed?.[roleName];
      if (!Array.isArray(candidate) || !candidate.length) continue;
      const valid = candidate.filter(
        (x): x is NativeRoute =>
          Boolean(x) &&
          typeof x === "object" &&
          ((x as any).provider === "codex" || (x as any).provider === "antigravity") &&
          typeof (x as any).model === "string" &&
          (x as any).model.length > 0 &&
          ((x as any).effort === "medium" || (x as any).effort === "high"),
      );
      if (valid.length) merged[roleName] = valid;
    }
    return merged as Record<Role, NativeRoute[]>;
  } catch {
    return routes;
  }
}

export function isExecutionRoute(selected?: NativeRoute): selected is NativeRoute {
  return !!selected && configuredRoutes().replay_execution.some(
    (r) => r.provider === selected.provider && r.model === selected.model && r.effort === selected.effort,
  );
}

export function defaultModelBindings(hosts: {
  codex: boolean;
  antigravity: boolean
}): Partial<Record<Role, NativeRoute>> | null {
  const base: Partial<Record<Role, NativeRoute>> | null =
    hosts.codex && hosts.antigravity
      ? {
          blind_draft: geminiPro,
          verify: codexMini,
          memory_backfill: codexMini,
          memory_maintenance: codexMini,
          learning_evaluator: geminiPro,
          learning_study: codexPrimary,
          review: geminiPro,
          replay_judge: geminiPro,
          adoption_reflection: geminiPro,
          replay_execution: codexMini,
        }
      : hosts.antigravity
        ? {
            blind_draft: geminiPro,
            verify: geminiFlash,
            memory_backfill: geminiFlash,
            memory_maintenance: geminiFlash,
            learning_evaluator: geminiPro,
            learning_study: geminiPro,
            review: geminiPro,
            replay_judge: geminiPro,
            adoption_reflection: geminiPro,
            replay_execution: geminiFlash,
          }
        : hosts.codex
          ? {
              blind_draft: codexPrimary,
              verify: codexMini,
              memory_backfill: codexMini,
              memory_maintenance: codexMini,
              learning_evaluator: codexPrimary,
              learning_study: codexPrimary,
              review: codexPrimary,
              replay_judge: codexPrimary,
              adoption_reflection: codexPrimary,
              replay_execution: codexMini,
            }
          : null;
  if (!base) return null;
  const activeRoutes = configuredRoutes();
  const resolved: Partial<Record<Role, NativeRoute>> = {};
  for (const [role, preferred] of Object.entries(base) as [Role, NativeRoute][]) {
    const allowed = activeRoutes[role] ?? [];
    const stillAllowed = allowed.find(
      (r) => r.provider === preferred.provider && r.model === preferred.model && r.effort === preferred.effort,
    );
    if (stillAllowed) {
      resolved[role] = stillAllowed;
      continue;
    }
    const hostFallback = allowed.find(
      (r) => (r.provider === "codex" && hosts.codex) || (r.provider === "antigravity" && hosts.antigravity),
    );
    if (hostFallback) resolved[role] = hostFallback;
  }
  return Object.keys(resolved).length ? resolved : null;
}

/**
 * Parse a single JSON value from a model reply.
 * Strictly strips an outer markdown code fence when present.
 * If `JSON.parse` fails solely because the model appended redundant closing
 * braces (`{"result":"...","basis":"..."}}`) after one balanced top-level JSON
 * object, slice that object and re-parse it. Never repairs interior syntax,
 * never allows trailing prose or a second JSON value, and callers still enforce
 * `z.strictObject`.
 */
function stripTrailingClosingBraces(text: string): string | null {
  if (!text.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const rest = text.slice(i + 1);
        return rest.length > 0 && /^[}\s]+$/.test(rest) && rest.includes("}")
          ? text.slice(0, i + 1)
          : null;
      }
    }
  }
  return null;
}

export function parseModelJson(raw: string): unknown {
  const trimmed = raw.trim();
  const body = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
    : trimmed;
  try {
    return JSON.parse(body);
  } catch (error) {
    const sliced = stripTrailingClosingBraces(body);
    if (sliced !== null) return JSON.parse(sliced);
    throw error;
  }
}

export type Role = keyof typeof routes;
const roleSchema = z.enum(Object.keys(routes) as [Role, ...Role[]]);
const route = z.strictObject({
  provider: z.enum(["codex", "antigravity"]), model: key, effort: z.enum(["medium", "high"]),
});
export const modelPolicy = z.strictObject({
  bindings: z.partialRecord(roleSchema, route),
  dailyCalls: z.int().min(0).max(1000),
  perRoot: z.int().min(1).max(100),
  timeoutSeconds: z.int().min(5).max(600),
}).refine(p => {
  const active = configuredRoutes();
  return Object.entries(p.bindings).every(([name, selected]) =>
    active[name as Role].some(r => r.provider === selected.provider && r.model === selected.model &&
      r.effort === selected.effort));
}, "unapproved_model_route");

export type Request = {
  role: Role;
  mode: Mode;
  refs: string[];
  root: string;
  key: string;
  /** Strictly allowlisted per-step route override (only permitted for calibration protocols within routes[role]). */
  routeOverride?: NativeRoute;
};
export type StepReceiptMeta = {
  durationMs: number;
  usage?: ModelReceipt["usage"];
  /** Verified complete original refs read via `keelbay_read` during this isolated execution. */
  readRefs?: string[];
};
export type ProbeExecutor = (input: {
  route: NativeRoute;
  prompt: string;
  signal: AbortSignal;
  probeRef: string;
}) => Promise<{ receipt: ModelReceipt; jobId: string; durationMs: number }>;
export type DisclosureScope = "triage_only" | "asset_exposure";
export type ModelStep = {
  prompt: string;
  notBefore?: number;
  originals?: OriginalFile[];
  tables?: boolean;
  studyTools?: (signal: AbortSignal, runProbe: ProbeExecutor) => ScopedToolSpec[];
  materials?: string[];
  /** Explicit disclosure classification; missing on legacy records is treated conservatively as `asset_exposure`. */
  disclosureScope?: DisclosureScope;
  /** Optional explicit work/assessment IDs touched by this step for material-level isolation checks. */
  consumedRefs?: string[];
  // Include the actual, current source versions and authorization facts.
  authority: unknown;
  accept: (text: string, tx: UnitOfWork, projections?: Projection[], receipt?: StepReceiptMeta) => void;
};
export type ModelRunner = (input: Request) => ModelStep;
export type ModelTask = Request & {
  notBefore?: number;
  parentJobId?: string;
  route: NativeRoute;
  inputHash: string;
  authorization: string;
  materials?: string[];
  disclosureScope?: DisclosureScope;
  consumedRefs?: string[];
  revision: number;
  lease?: { id: string; until: number; day: string };
  accountHash?: string;
  charge?: "reserved" | "unknown" | "recorded" | "not_sent";
  receipt?: Omit<ModelReceipt, "text"> & { outputHash: string; durationMs: number };
};

export function freezeStep(
  step: ModelStep,
  request: Request,
  route: NativeRoute,
  revision: number,
  policySlice?: unknown,
): ModelTask {
  requireThat(step.prompt.length > 0 && Buffer.byteLength(step.prompt) <= 128 * 1024, "model_input_too_large", 422);
  const disclosureScope: DisclosureScope =
    step.disclosureScope ?? (request.role === "learning_evaluator" ? "triage_only" : "asset_exposure");
  // Global `policy.revision` is strictly an optimistic-locking version on `configure()`,
  // NEVER part of `authorization` — otherwise toggling `evolutionPaused` would invalidate
  // queued `memory_backfill` jobs! Only the job's actual policy slice & live authority bind here.
  return {
    ...request,
    route,
    revision,
    ...(step.notBefore !== undefined && { notBefore: step.notBefore }),
    ...(step.materials && { materials: step.materials.map(materialHash) }),
    disclosureScope,
    ...(step.consumedRefs?.length ? { consumedRefs: [...new Set(step.consumedRefs)] } : {}),
    inputHash: fingerprint(step.originals ? [step.prompt, step.originals, !!step.tables] : step.prompt),
    authorization: fingerprint([
      request.role,
      request.mode,
      request.refs,
      request.root,
      route,
      policySlice ?? null,
      step.authority,
      ...(step.notBefore !== undefined ? [step.notBefore] : []),
    ]),
  };
}
