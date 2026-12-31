/**
 * Single authoritative semantic experiment environment & version authorization posture
 * equivalence module (`PG1-D`).
 *
 * Strictly separates:
 * - Broad cache-invalidation counters (`store.provenance.epoch` / `policy_epoch`, kept 100% intact
 *   in `packages/core/src/store/provenance.ts` for immediate `RetrievalIndex` / revocation cache wipes)
 * from:
 * - Substantive semantic evaluation environment identity (execution host/model/effort, blind judge
 *   route, calibration manifest, prompt/rule/evaluator contract, workspace tool catalog) and
 *   version-scoped beneficiary authorization posture (beneficiary session binding/host, beneficiary
 *   room/scope permissions & tool grants, live backing grants).
 *
 * Shared identically by all three consumers:
 * 1. Replay ticket continuation (`Replay.begin`)
 * 2. Candidate qualification & new promotion (`Replay.computeVersionQualification` / `Registry.commitChanges`)
 * 3. Adopted asset read surface & revalidation advisory (`AdmissionSnapshot` / `Registry.needsRevalidation`)
 */
import { fingerprint } from "../catalog.js";
import type { AssetVersion } from "./asset-contract.js";
import { abstractMethodOf, practiceOf } from "./practice.js";
import { policyOf } from "./team-policy.js";
import type { Registry } from "./registry.js";

/** Tools actually supplied to isolated replay and team-replay turns (`PG1-D`). */
export const REPLAY_SUPPLIED_TOOLS = [
  "keelbay_read",
  "keelbay_work_get",
  "keelbay_work_open",
  "keelbay_work_submit",
] as const;

/** Derive the exact set of tool contracts actually consumed/declared by `v` (and optional mounted `companion`). */
function requiredToolsForVersion(v: AssetVersion, companion?: AssetVersion): string[] {
  const versions = companion && companion.id !== v.id ? [v, companion] : [v];
  const tools = new Set<string>(["keelbay_read"]);
  for (const item of versions) {
    for (const t of item.requires?.tools ?? []) tools.add(t);
    const abs = abstractMethodOf(item);
    for (const t of abs?.requires.tools ?? []) tools.add(t);
    const prac = practiceOf(item);
    if (prac?.kind === "skill") {
      for (const t of prac.execution ?? []) tools.add(t);
    }
    if (item.mode === "team") {
      for (const t of REPLAY_SUPPLIED_TOOLS) tools.add(t);
      try {
        for (const c of policyOf(item).contracts) {
          for (const d of c.duties) {
            for (const t of d.tools) tools.add(t);
          }
        }
      } catch {
        // Ignore unparseable/redacted team policy; `supported()` separately fails closed.
      }
    }
  }
  return [...tools].sort();
}

export type ExperimentDriftReason =
  | "host_changed"
  | "model_changed"
  | "judge_changed"
  | "calibration_changed"
  | "rule_version_changed"
  | "tool_contract_changed"
  | "permission_drifted"
  | "environment_changed";

export type ExperimentEnvironmentInput = {
  adapterId: string;
  provider: string;
  model: string;
  effort?: string;
  judgeProvider?: string;
  judgeModel?: string;
  judgeEffort?: string;
  promptContractVersion: string;
  toolCatalogDigest: string;
  ruleVersion: string;
  evaluatorId?: string;
  calibrationManifest: string;
};

export type ExperimentEnvironmentSnapshot = {
  schema: "exp_env/v2";
  fingerprint: string;
  adapterId: string;
  provider: string;
  model: string;
  effort: string;
  judgeProvider: string;
  judgeModel: string;
  judgeEffort: string;
  promptContractVersion: string;
  toolCatalogDigest: string;
  ruleVersion: string;
  evaluatorId: string;
  calibrationManifest: string;
};

/**
 * Digest-only version-scoped beneficiary authorization & runtime posture (`auth_posture/v1`).
 * Never stores raw local session IDs, native identities, or user content, and never includes
 * unrelated room members or broad `policy_epoch` writes.
 */
export type VersionAuthorizationPosture = {
  schema: "auth_posture/v1";
  fingerprint: string;
  beneficiaryEnvDigest: string;
  beneficiaryPermissionDigest: string;
  beneficiaryToolContractDigest?: string;
};

export type RecordedExperimentEnvironment = {
  envFingerprint?: string;
  envSnapshot?: ExperimentEnvironmentSnapshot;
  calibrationManifest?: string;
  route?: { provider?: string; model?: string; effort?: string };
  authPosture?: VersionAuthorizationPosture;
};

export type CurrentExperimentEnvironment = {
  env: ExperimentEnvironmentSnapshot;
  authPosture?: VersionAuthorizationPosture;
};

export type ExperimentEnvironmentEquivalence = {
  equivalent: boolean;
  reasons: ExperimentDriftReason[];
  recordedFingerprint?: string;
  currentFingerprint: string;
};

/**
 * Compute the canonical semantic experiment environment snapshot & fingerprint (`exp_env/v2`).
 * Intentionally excludes broad `policy_epoch`, idle thresholds, daily step limits, no-op policy
 * re-saves, unrelated room membership changes, and adoption writes themselves.
 */
export function computeExperimentEnvironment(
  input: ExperimentEnvironmentInput,
): ExperimentEnvironmentSnapshot {
  const effort = input.effort ?? "";
  const judgeProvider = input.judgeProvider ?? "";
  const judgeModel = input.judgeModel ?? "";
  const judgeEffort = input.judgeEffort ?? "";
  const evaluatorId = input.evaluatorId ?? "";
  const fp = fingerprint([
    "exp_env/v2",
    input.adapterId,
    input.provider,
    input.model,
    effort,
    judgeProvider,
    judgeModel,
    judgeEffort,
    input.promptContractVersion,
    input.toolCatalogDigest,
    input.ruleVersion,
    evaluatorId,
    input.calibrationManifest,
  ]);
  return {
    schema: "exp_env/v2",
    fingerprint: fp,
    adapterId: input.adapterId,
    provider: input.provider,
    model: input.model,
    effort,
    judgeProvider,
    judgeModel,
    judgeEffort,
    promptContractVersion: input.promptContractVersion,
    toolCatalogDigest: input.toolCatalogDigest,
    ruleVersion: input.ruleVersion,
    evaluatorId,
    calibrationManifest: input.calibrationManifest,
  };
}

/**
 * Compute the digest-only substantive authorization & runtime posture scoped strictly to
 * `v` (and optional mounted `companion` skill) beneficiaries, backing grants, and scope/project
 * bindings. Unrelated room participants leaving/joining, idle threshold edits, identical config
 * re-saves, and asset adoption writes leave this digest 100% invariant.
 */
export function computeVersionAuthorizationPosture(
  registry: Registry,
  v: AssetVersion,
  companion?: AssetVersion,
): VersionAuthorizationPosture {
  const versions = companion && companion.id !== v.id ? [v, companion] : [v];
  const actorSet = new Set<string>();
  for (const item of versions) {
    for (const reader of item.readers) actorSet.add(reader.id);
    if (item.mode === "team") {
      try {
        for (const memberId of policyOf(item).members) actorSet.add(memberId);
      } catch {
        // Ignore unparseable/redacted team policy; `supported()` separately fails closed.
      }
    }
  }
  const actors = [...actorSet].sort();

  const envTuples = actors.map((actorId) => {
    const s = registry.host.bus.sessions.get(actorId);
    return [
      actorId,
      s?.workspaceId ?? "",
      s?.bindingEpoch ?? 1,
      s?.nativeIdentity ?? "",
      s?.provider ?? "",
      s?.harness ?? "",
      s?.adapterId ?? "",
      s?.host ?? "",
    ];
  });

  const consumedTools = requiredToolsForVersion(v, companion);

  const permTuples = actors.map((actorId) => {
    const s = registry.host.bus.sessions.get(actorId);
    const roomScopes = versions
      .filter((item) => item.scope.kind === "room" && item.scope.id)
      .map((item) => item.scope.id!);
    const uniqueRooms = [...new Set(roomScopes)].sort();
    const roomMemberships = uniqueRooms.map((roomId) => {
      const m = registry.host.member(roomId, actorId);
      return [
        roomId,
        Boolean(m),
        m?.membershipEpoch ?? 0,
        m?.historyScope ?? "none",
        m ? [...m.permissions].sort() : [],
      ];
    });
    return [
      actorId,
      Boolean(s?.communicationEnabled),
      Boolean(s?.archivedAt),
      roomMemberships,
    ];
  });

  const toolTuples = actors.map((actorId) => [
    actorId,
    registry.host.toolContractDigest(actorId, consumedTools),
  ]);

  const scopeTuples = versions.map((item) => {
    const projectActive =
      item.scope.kind === "project" && item.scope.id
        ? Boolean(registry.context.activeProject(item.scope.id))
        : null;
    const teamProjectRev =
      item.teamProject && item.scope.id
        ? (registry.context.projectBinding(item.scope.id, item.teamProject.id)?.revision ?? null)
        : null;
    const activeGrants = item.grants
      .filter((g) => !registry.context.learningRevoked(g))
      .slice()
      .sort();
    const activeClaimGrants = item.claims
      ? item.claims.map((c) => c.grants.filter((g) => !registry.context.learningRevoked(g)).slice().sort())
      : null;
    return [
      item.id,
      item.scope.kind,
      item.scope.id ?? "",
      projectActive,
      teamProjectRev,
      activeGrants,
      activeClaimGrants,
    ];
  });

  const agentBindingTuples = actors.map((actorId) => {
    const link = registry.agentHistory.bindings.get(actorId);
    const activePin = registry.agentHistory.active(actorId);
    const pin = activePin ?? (link?.pin ? registry.agentHistory.pins.get(link.pin) : undefined);
    return [
      actorId,
      link?.generation ?? "",
      link?.pin ?? "",
      Boolean(activePin),
      pin?.agentId ?? "",
      pin?.revision ?? 0,
      pin?.environment ?? "",
      pin
        ? pin.entries.map((e) => [
            e.version,
            e.status,
            e.status === "available" || e.status === "recheck" ? (e.access.proof ?? "") : "",
          ])
        : [],
    ];
  });

  const beneficiaryEnvDigest = fingerprint(["auth_posture_env/v1", envTuples, agentBindingTuples]);
  const beneficiaryPermissionDigest = fingerprint(["auth_posture_perm/v1", permTuples, scopeTuples]);
  const beneficiaryToolContractDigest = fingerprint(["auth_posture_tools/v1", consumedTools, toolTuples]);
  const fp = fingerprint([
    "auth_posture/v1",
    beneficiaryEnvDigest,
    beneficiaryPermissionDigest,
    beneficiaryToolContractDigest,
  ]);

  return {
    schema: "auth_posture/v1",
    fingerprint: fp,
    beneficiaryEnvDigest,
    beneficiaryPermissionDigest,
    beneficiaryToolContractDigest,
  };
}

/**
 * Single authoritative equivalence comparator for semantic experiment environments & beneficiary
 * authorization postures. Returns deterministic structured drift reasons shared across ticket
 * continuation, candidate promotion, and adopted-asset `needsRevalidation`.
 */
export function compareExperimentEnvironments(
  recorded: RecordedExperimentEnvironment,
  current: CurrentExperimentEnvironment,
): ExperimentEnvironmentEquivalence {
  const reasons: ExperimentDriftReason[] = [];
  const add = (r: ExperimentDriftReason) => {
    if (!reasons.includes(r)) reasons.push(r);
  };

  if (recorded.envSnapshot) {
    const prev = recorded.envSnapshot;
    const cur = current.env;
    if (prev.fingerprint !== cur.fingerprint) {
      if (prev.provider !== cur.provider || prev.adapterId !== cur.adapterId) {
        add("host_changed");
      } else if (prev.model !== cur.model || prev.effort !== cur.effort) {
        add("model_changed");
      }
      if (
        prev.judgeProvider !== cur.judgeProvider ||
        prev.judgeModel !== cur.judgeModel ||
        prev.judgeEffort !== cur.judgeEffort
      ) {
        add("judge_changed");
      }
      if (prev.calibrationManifest !== cur.calibrationManifest) {
        add("calibration_changed");
      }
      if (prev.toolCatalogDigest !== cur.toolCatalogDigest) {
        add("tool_contract_changed");
      }
      if (
        prev.promptContractVersion !== cur.promptContractVersion ||
        prev.ruleVersion !== cur.ruleVersion ||
        prev.evaluatorId !== cur.evaluatorId
      ) {
        add("rule_version_changed");
      }
      if (reasons.length === 0) {
        add("environment_changed");
      }
    }
  }
  else {
    // Legacy persisted record without structured `envSnapshot` (e.g. pre-v5 AdmissionSnapshot or Ticket).
    if (recorded.route) {
      if (recorded.route.provider && recorded.route.provider !== current.env.provider) {
        add("host_changed");
      }
      else if (
        recorded.route.model &&
        (recorded.route.model !== current.env.model || (recorded.route.effort ?? "") !== current.env.effort)
      ) {
        add("model_changed");
      }
    }
    if (recorded.calibrationManifest && recorded.calibrationManifest !== current.env.calibrationManifest) {
      add("calibration_changed");
    }
    if (recorded.envFingerprint && recorded.envFingerprint !== current.env.fingerprint && reasons.length === 0) {
      add("environment_changed");
    }
  }

  if (recorded.authPosture && current.authPosture) {
    if (recorded.authPosture.fingerprint !== current.authPosture.fingerprint) {
      const envOrPermChanged =
        recorded.authPosture.beneficiaryEnvDigest !== current.authPosture.beneficiaryEnvDigest ||
        recorded.authPosture.beneficiaryPermissionDigest !== current.authPosture.beneficiaryPermissionDigest;
      const toolContractChanged =
        recorded.authPosture.beneficiaryToolContractDigest !== undefined &&
        current.authPosture.beneficiaryToolContractDigest !== undefined &&
        recorded.authPosture.beneficiaryToolContractDigest !== current.authPosture.beneficiaryToolContractDigest;
      if (toolContractChanged) add("tool_contract_changed");
      if (envOrPermChanged || !toolContractChanged) add("permission_drifted");
    }
  }

  return {
    equivalent: reasons.length === 0,
    reasons,
    recordedFingerprint: recorded.envSnapshot?.fingerprint ?? recorded.envFingerprint,
    currentFingerprint: current.env.fingerprint,
  };
}
