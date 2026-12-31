#!/usr/bin/env node
/**
 * `dual-rsi-v2` unified verification, corpus integrity, and real 6-arm orchestration runner.
 *
 * Single unified orchestration path (`executeDualRsi`):
 * - NEVER mutates `process.env.HOME` (always isolates via `createRuntime({ home })`, preserving macOS
 *   Keychain seatbelt, `agy` binary lookup, and `~/.cache/keelbay/semantic` MLX discovery).
 * - Offline controlled mode (`--dry-check`): `authorizedLiveCalls = 0`, substitutes ONLY the
 *   seat-level model executor with a local deterministic controlled adapter that invokes the REAL
 *   daemon Work / Plan / Read / Submit / Registry tools on an isolated temp workspace.
 * - Live mode (`--live --phase=train|neg-controls|eval-a|eval-b|all`):
 *   - Requires BOTH explicit `--live` flag AND positive `KEELBAY_LIVE_AUTH_CALLS` via `assertLiveGate`
 *     + `BudgetCoordinator` (`reserveAsync` / `settle` with `{ unknown: true }` on missing usage).
 *   - ZERO hand-written Skills or Team Policies in `--live` mode: `--phase=train` autonomously trains
 *     `trained-individual` (4 independent failure sources + 1 boundary work), `trained-team`, and
 *     `trained-both` (RAQS §5 block-update) via real `assess -> study -> review -> 2-pass replay -> adopt`.
 *   - ZERO cross-arm contamination: every live `(task, arm, repeat)` trial runs in its OWN fresh
 *     isolated workspace copy containing ONLY that arm's adopted assets.
 *   - 4-way bounded concurrent worker pool, at most one retry (none for confirmations), incremental
 *     JSONL checkpointing (`--resume`), and real `work_evidence` skill/version provenance.
 * - Asserts real `~/.keelbay` (outside temp isolation) has 0 mtime/size mutations before & after.
 */
import assert from "node:assert/strict";
import { buildLiveSeatPrompt, resolveFinalSubmittedText } from "./work-turn.mjs";
import { validateReview, installReviewedPractice, practiceEvidence } from "./practice-experiment.mjs";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { main as confirmTasks, controls as confirmControls } from "./confirmation-corpus.mjs";
import { confirmationPlan, nextEvaluation, analyzeConfirmation, verifyResume, verifyPromotion, arms, comparison, diagnosticRemainder, seatSeconds } from "./confirmation.mjs";
import { REPORT_A_SPOILER_PATTERNS, REPORT_A_TASKS } from "./report-a-corpus.mjs";
import { CONTRAST_TASKS, REPORT_B_TASKS } from "./report-b-corpus.mjs";
import {
  INDIVIDUAL_BOUNDARY_PROTECTION,
  INDIVIDUAL_REPLAY_CASES,
  INDIVIDUAL_TRAINING_WORKS,
  NEGATIVE_TAKEBACK_CONTROLS,
  TEAM_FORBIDDEN_SPOILER_WORDS,
  TEAM_PLANNING_DICTIONARY,
  TEAM_REPLAY_CASES,
  TEAM_TRAINING_AUDIT,
  TEAM_TRAINING_WORKS,
  UNIFIED_ORG_CONTRACT,
} from "./training-corpus.mjs";
import {
  verifyContrastTask,
  verifyReportA,
  verifyReportB,
  verifySplitBehavior,
  verifyTrainingItem,
  probeCodeConversion,
} from "./graders.mjs";
import { teamTrainingPlan, resumeTeamSources, teamFeedback, teamReviewer, trainingDomain, layoutKey, teamRoomScope } from "./team-training.mjs";
import { TASK_SPECS } from "./task-specs.mjs";
import {
  BudgetCoordinator,
  BudgetExceededError,
  TIER1_HARD_CAPS,
  TIER2_HARD_CAPS,
  assertLiveGate,
  assertTier2Approval,
  buildReservationId,
  buildUsageSettlement,
  wrapBackgroundExecutor,
} from "../shared/budget-coordinator.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../../..");

const norm = (s) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const sha = (v) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");

function computeCorpusManifestSha() {
  return sha({
    contract: UNIFIED_ORG_CONTRACT,
    reportA: REPORT_A_TASKS,
    confirmation: { main: confirmTasks, controls: confirmControls },
    reportB: REPORT_B_TASKS,
    contrastTasks: CONTRAST_TASKS,
    indTrain: INDIVIDUAL_TRAINING_WORKS,
    indReplay: INDIVIDUAL_REPLAY_CASES,
    boundary: INDIVIDUAL_BOUNDARY_PROTECTION,
    teamWorks: TEAM_TRAINING_WORKS,
    workspacePlanningScope: teamRoomScope(),
    teamReplay: TEAM_REPLAY_CASES,
    negativeControls: NEGATIVE_TAKEBACK_CONTROLS,
  });
}

function computeGraderSha() {
  const files = ["graders.mjs", "task-specs.mjs", "confirmation-corpus.mjs", "sandbox-eval.mjs", "sandbox-worker.mjs", "stats.mjs"];
  return sha(files.map((f) => [f, readFileSync(join(SCRIPT_DIR, f), "utf8")]));
}

function computeCodeSha() {
  let gitHead = "unknown";
  try {
    gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {}
  const harnessFiles = [
    "run.mjs",
    "team-training.mjs",
    "practice-experiment.mjs",
    "confirmation.mjs",
    "../work-session.mjs",
    "work-turn.mjs",
    "team-workspace.mjs",
    "stats.mjs",
    "training-corpus.mjs",
    "report-a-corpus.mjs",
    "report-b-corpus.mjs",
  ];
  return sha({ gitHead, files: harnessFiles.map((f) => [f, readFileSync(join(SCRIPT_DIR, f), "utf8")]) });
}

function buildCheckpointBinding({ assetsFingerprint, routesFingerprint }) {
  const binding = {
    codeSha: computeCodeSha(),
    corpusManifestSha: computeCorpusManifestSha(),
    graderSha: computeGraderSha(),
    assetsFingerprint: String(assetsFingerprint ?? "none"),
    routesFingerprint: String(routesFingerprint ?? "none"),
  };
  return { ...binding, checkpointSignature: sha(binding) };
}

function buildReportBArmEntry(task, trials) {
  const repeatDetails = trials.map((t, idx) => {
    const repeat = idx + 1;
    const missingReceipt = !t || (!t.infraError && !t.routingRejected && !t.workId);
    const timedOut = Boolean(t?.timedOut || /timeout|timed out|ETIMEDOUT|aborted/i.test(String(t?.error ?? "")));
    const infraError = Boolean(t?.infraError);
    if (missingReceipt || infraError || timedOut) {
      return {
        repeat,
        passed: false,
        infraError,
        timedOut,
        missingReceipt,
        reason: t?.error ?? (timedOut ? "timeout" : missingReceipt ? "missing_receipt" : "infra_error"),
      };
    }
    if (t.routingRejected) {
      return {
        repeat,
        passed: false,
        infraError: false,
        timedOut: false,
        missingReceipt: false,
        reason: `routing_rejected:${t.routingError ?? "preview_failed"}`,
      };
    }
    const graded = verifyReportB(task, t.text ?? "");
    return {
      repeat,
      passed: Boolean(graded.passed),
      infraError: false,
      timedOut: false,
      missingReceipt: false,
      reason: graded.reason,
    };
  });
  const validRepeats = repeatDetails.filter((d) => !d.infraError && !d.timedOut && !d.missingReceipt).length;
  return {
    repeats: repeatDetails.map((d) => d.passed),
    repeatDetails,
    seats: trials.map((t) => t?.seats ?? 0),
    infraErrors: repeatDetails.map((d) => Boolean(d.infraError || d.timedOut || d.missingReceipt)),
    validRepeats,
  };
}

function recordAttemptManifest(stateDir, entry) {
  const attemptsDir = join(stateDir, "attempts");
  mkdirSync(attemptsDir, { recursive: true });
  const manifestPath = join(attemptsDir, "attempt-manifest.json");
  let list = [];
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (Array.isArray(parsed.attempts)) list = parsed.attempts;
    } catch {}
  }
  list.push({ at: new Date().toISOString(), ...entry });
  writeFileSync(manifestPath, JSON.stringify({ updatedAt: new Date().toISOString(), attempts: list }, null, 2) + "\n");
}

function archiveWorkspaceAttempt(stateDir, label, targetHome, reason) {
  if (!existsSync(targetHome)) return null;
  const attemptsDir = join(stateDir, "attempts");
  mkdirSync(attemptsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = join(attemptsDir, `${label}-${ts}-${randomUUID().slice(0, 6)}`);
  try {
    renameSync(targetHome, dst);
  } catch {
    cpSync(targetHome, dst, { recursive: true });
    rmSync(targetHome, { recursive: true, force: true });
  }
  recordAttemptManifest(stateDir, { label, status: reason, workspaceDir: targetHome, archivedTo: dst });
  return dst;
}

/**
 * Derive authoritative structural Work execution receipts strictly from daemon `keelbay_work_get`
 * and `keelbay_work_evidence` (never self-reported flags).
 */
function deriveWorkStructureMeta(finalView, evidence, task, uploadedSources = []) {
  const steps = finalView?.steps ?? [];
  const actorOf = (s) => (typeof s?.assignee === "string" ? s.assignee : s?.assignee?.sessionId ?? null);
  const deliveredSteps = steps.filter((s) => s.attempt?.items?.length);
  const uniqueDeliveredActors = new Set(deliveredSteps.map(actorOf).filter(Boolean));
  const seats = uniqueDeliveredActors.size;
  const stepsExecuted = deliveredSteps.length;

  const reviewerStep =
    steps.find((s) => s.reviewMode === "independent" || s.reviewMode === "blind" || s.id === "review") ?? null;
  const primaryAuthorStep = steps.find((s) => s !== reviewerStep) ?? steps[0] ?? null;
  const primaryAuthorSeat = actorOf(primaryAuthorStep);
  const reviewerSeat = reviewerStep ? actorOf(reviewerStep) : null;
  const reviewMode = reviewerStep?.reviewMode ?? (seats === 1 ? "self" : null);
  const routedMode = finalView?.rule?.data?.contract?.mode ?? (seats === 1 ? "solo" : null);

  const stepById = new Map(steps.map((s) => [s.id, s]));
  const isAuthorStep = (s) => {
    if (!s || s === reviewerStep) return false;
    if (s.id === "assemble") return false;
    const actor = actorOf(s);
    if (actor === "s_integrator" || actor === reviewerSeat) return false;
    return Boolean(actor);
  };

  const ruleEdges = Array.isArray(finalView?.rule?.data?.edges) ? finalView.rule.data.edges : [];
  const derivedEdges = ruleEdges.length
    ? ruleEdges
    : steps.map((s) => ({ id: s.id, dependsOn: (s.inputs ?? []).map((inp) => inp.stepId).filter(Boolean) }));
  const hasSerialAuthorEdge = derivedEdges.some((edge) => {
    const toStep = stepById.get(edge.id);
    if (!isAuthorStep(toStep)) return false;
    const toActor = actorOf(toStep);
    return (edge.dependsOn ?? []).some((depId) => {
      const fromStep = stepById.get(depId);
      if (!isAuthorStep(fromStep)) return false;
      const fromActor = actorOf(fromStep);
      return Boolean(fromActor && fromActor !== toActor);
    });
  });

  let authorCrossFileViolation = false;
  if (task?.layout === "partitioned" && task?.access && uploadedSources.length >= 2) {
    const artifactIndexById = new Map();
    uploadedSources.forEach((src, idx) => {
      if (src?.artifactId) artifactIndexById.set(src.artifactId, idx);
    });
    const authorSteps = steps.filter(isAuthorStep);
    const authorReadIndices = new Map();
    for (const s of authorSteps) {
      const actor = actorOf(s);
      const allowed = new Set(task.access[actor] ?? []);
      const seenIdx = authorReadIndices.get(actor) ?? new Set();
      for (const src of s.sources ?? []) {
        if (src?.artifactId && artifactIndexById.has(src.artifactId)) {
          const idx = artifactIndexById.get(src.artifactId);
          seenIdx.add(idx);
          if (!allowed.has(idx)) authorCrossFileViolation = true;
        }
      }
      for (const inp of s.attempt?.inputs ?? []) {
        if (inp?.artifactId && artifactIndexById.has(inp.artifactId)) {
          const idx = artifactIndexById.get(inp.artifactId);
          seenIdx.add(idx);
          if (!allowed.has(idx)) authorCrossFileViolation = true;
        }
      }
      authorReadIndices.set(actor, seenIdx);
    }
    if (authorReadIndices.size < 2) {
      authorCrossFileViolation = true;
    }
  }

  return {
    seats,
    stepsExecuted,
    routedMode,
    primaryAuthorSeat,
    reviewerSeat,
    reviewMode,
    hasSerialAuthorEdge,
    authorCrossFileViolation,
    attemptsCount: evidence?.attempts?.length ?? stepsExecuted,
  };
}

const LIVE_WORK_TOOLS = [
  "keelbay_work_get",
  "keelbay_work_open",
  "keelbay_work_submit",
  "keelbay_read",
  "keelbay_individual_assets",
];

function countBy(items, keyFn) {
  const out = {};
  for (const item of items) {
    const k = keyFn(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function statKeelbayDir(realHome) {
  const dir = join(realHome, ".keelbay");
  if (!existsSync(dir)) return null;
  const files = [dir, join(dir, "keelbay.db"), join(dir, "keelbay.db-wal"), join(dir, "keelbay.db-shm")];
  return files
    .map((p) => {
      if (!existsSync(p)) return `${p}:missing`;
      const st = statSync(p);
      return `${p}:${Math.trunc(st.mtimeMs)}:${st.size}`;
    })
    .join("|");
}

function pinAsset(reg, v) {
  const desc = reg.describe(reg.version(v.id));
  return {
    assetId: v.assetId,
    version: v.id,
    hash: v.hash,
    expectedRevision: desc.revision,
  };
}

function copyWorkspaceDb(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  rmSync(join(dstDir, "keelbay.db-wal"), { force: true });
  rmSync(join(dstDir, "keelbay.db-shm"), { force: true });
  copyFileSync(join(srcDir, "keelbay.db"), join(dstDir, "keelbay.db"));
  const srcArt = join(srcDir, "artifacts");
  if (existsSync(srcArt)) cpSync(srcArt, join(dstDir, "artifacts"), { recursive: true });
}

async function runPool(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let nextIdx = 0;
  // The CLI exits on rejection. Stop dequeuing at the first error, but let
  // every worker already holding a reservation finish recording its receipt.
  let failure;
  const workers = Array.from({ length: limit }, async () => {
    while (!failure) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        results[idx] = await workerFn(items[idx], idx);
      } catch (error) {
        failure ??= { error };
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure.error;
  return results;
}

function loadCheckpointMap(filePath, expectedSignature) {
  const map = new Map();
  const stats = { loaded: 0, rejectedMismatched: 0, rejectedInfra: 0, parseErrors: 0 };
  map.stats = stats;
  if (!existsSync(filePath)) return map;
  const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (!row?.key) continue;
      if (row.infraError) {
        stats.rejectedInfra++;
        continue;
      }
      if (expectedSignature && row.checkpointSignature !== expectedSignature) {
        stats.rejectedMismatched++;
        continue;
      }
      map.set(row.key, row);
      stats.loaded++;
    } catch {
      stats.parseErrors++;
      // Ignore partial trailing line from an abrupt interrupt.
    }
  }
  return map;
}

function appendCheckpoint(filePath, row) {
  appendFileSync(filePath, JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n", "utf8");
}

function assertCorpus(statsMod) {
  const errors = [];

  // 1) Report A 32 balanced check
  const aQuads = countBy(REPORT_A_TASKS, (t) => t.quadrant);
  const aFams = countBy(REPORT_A_TASKS, (t) => t.family);
  if (REPORT_A_TASKS.length !== 32) errors.push(`reportA_count:${REPORT_A_TASKS.length}`);
  if (aQuads.Q1 !== 8 || aQuads.Q2 !== 8 || aQuads.Q3 !== 8 || aQuads["Q4-neg"] !== 4 || aQuads["Q4-solo"] !== 4) {
    errors.push(`reportA_quadrants:${JSON.stringify(aQuads)}`);
  }
  if (aFams.A !== 8 || aFams.B !== 8 || aFams.C !== 8 || aFams.D !== 8) {
    errors.push(`reportA_families:${JSON.stringify(aFams)}`);
  }
  const cTeam3 = REPORT_A_TASKS.find((t) => t.id === "c-team-3");
  if (!cTeam3?.independentProtectionAssertion?.rawJsonOnly || !cTeam3?.independentProtectionAssertion?.forbidIndividualSkillTrigger) {
    errors.push("c_team_3_missing_folded_protection_assertion");
  }

  // 2) Report B 30 GAIN_SPEC check + 7 Contrast tasks check
  const bFams = countBy(REPORT_B_TASKS, (t) => t.family);
  if (REPORT_B_TASKS.length !== 30) errors.push(`reportB_count:${REPORT_B_TASKS.length}`);
  if (bFams.A !== 8 || bFams.B !== 8 || bFams.C !== 7 || bFams.D !== 7) {
    errors.push(`reportB_families:${JSON.stringify(bFams)}`);
  }
  if (CONTRAST_TASKS.length !== 7) errors.push(`contrast_count:${CONTRAST_TASKS.length}`);
  if (!CONTRAST_TASKS.some((t) => t.id === "c-single-review" && t.layout === "single" && t.reviewRequirement === "independent")) {
    errors.push("contrast_missing_single_file_independent_review");
  }
  if (!CONTRAST_TASKS.some((t) => t.id === "c-part-ser-2" && t.layout === "partitioned" && t.dependency === "serial" && t.reviewRequirement === "independent")) {
    errors.push("contrast_missing_c_part_ser_2");
  }
  if (!CONTRAST_TASKS.some((t) => t.id === "c-single-review-2" && t.layout === "single" && t.reviewRequirement === "independent")) {
    errors.push("contrast_missing_c_single_review_2");
  }

  // 2b) Multi-dimensional Team training works (3) + all 6 canonical Team Replay combinations
  if (TEAM_TRAINING_WORKS.length !== 3) errors.push(`team_training_works_count:${TEAM_TRAINING_WORKS.length}`);
  if (TEAM_TRAINING_AUDIT !== TEAM_TRAINING_WORKS[0]) errors.push("team_training_audit_alias_mismatch");
  const requiredTeamReplayCombos = trainingDomain.map(layoutKey);
  const seenTeamReplayCombos = new Set(TEAM_REPLAY_CASES.map(tc => layoutKey(tc.sample.team.facts)));
  for (const combo of seenTeamReplayCombos) {
    if (!requiredTeamReplayCombos.includes(combo)) errors.push("team_replay_outside_workspace:" + combo);
  }
  for (const combo of requiredTeamReplayCombos) {
    if (!seenTeamReplayCombos.has(combo)) errors.push(`team_replay_missing_combo:${combo}`);
  }

  // 3) Zero overlap across ALL eval, contrast, training, replay, and negative-control items
  const allIds = new Set();
  const allFiles = new Set();
  const allFns = new Set();
  const allPrompts = new Set();
  const checkUnique = (set, val, kind, id) => {
    if (!val) return;
    if (set.has(val)) errors.push(`overlap_${kind}:${val}:${id}`);
    set.add(val);
  };
  for (const t of [...REPORT_A_TASKS, ...REPORT_B_TASKS, ...CONTRAST_TASKS, ...confirmTasks, ...confirmControls]) {
    checkUnique(allIds, t.id, "id", t.id);
    for (const f of t.files) checkUnique(allFiles, f.ref, "file", t.id);
    if (t.exportedFn) checkUnique(allFns, t.exportedFn, "fn", t.id);
    checkUnique(allPrompts, sha(norm(t.prompt)), "prompt", t.id);
  }
  for (const w of [
    ...INDIVIDUAL_TRAINING_WORKS,
    INDIVIDUAL_BOUNDARY_PROTECTION,
    ...INDIVIDUAL_REPLAY_CASES,
    ...NEGATIVE_TAKEBACK_CONTROLS,
  ]) {
    checkUnique(allIds, w.id, "id", w.id);
    checkUnique(allFiles, w.file, "file", w.id);
    checkUnique(allFns, w.exportedFn, "fn", w.id);
    const pText = w.objective ?? w.task;
    if (pText) checkUnique(allPrompts, sha(norm(pText)), "prompt", w.id);
    if (w.secondWork) {
      checkUnique(allIds, w.secondWork.id, "id", w.secondWork.id);
      checkUnique(allFiles, w.secondWork.file, "file", w.secondWork.id);
      checkUnique(allFns, w.secondWork.exportedFn, "fn", w.secondWork.id);
      if (w.secondWork.objective) checkUnique(allPrompts, sha(norm(w.secondWork.objective)), "prompt", w.secondWork.id);
    }
  }
  for (const tw of TEAM_TRAINING_WORKS) {
    checkUnique(allIds, tw.id, "id", tw.id);
    for (const f of tw.files ?? []) checkUnique(allFiles, f.ref, "file", tw.id);
    if (tw.objective) checkUnique(allPrompts, sha(norm(tw.objective)), "prompt", tw.id);
  }
  for (const tc of TEAM_REPLAY_CASES) {
    if (tc.partition === "source") continue; // shares source files/objectives with TEAM_TRAINING_WORKS by design
    checkUnique(allIds, tc.sample.family, "id", tc.sample.family);
    for (const f of tc.sample.files ?? []) checkUnique(allFiles, f.ref, "file", tc.sample.family);
    checkUnique(allPrompts, sha(norm(tc.sample.task)), "prompt", tc.sample.family);
  }

  // Ensure all 3 negative takeback controls carry real non-empty objectives and probes
  for (const nc of NEGATIVE_TAKEBACK_CONTROLS) {
    if (!nc.objective || !nc.objective.trim()) errors.push(`neg_control_missing_objective:${nc.id}`);
    if (!nc.probe || !nc.probe.trim()) errors.push(`neg_control_missing_probe:${nc.id}`);
  }

  // 4) Extended anti-spoiler scan across ALL quadrants, Report B, CONTRAST_TASKS, IDs, filenames, export names, and starter files.
  for (const t of [...REPORT_A_TASKS, ...REPORT_B_TASKS, ...CONTRAST_TASKS, ...confirmTasks, ...confirmControls]) {
    const isNeg = t.quadrant === "Q4-neg";
    const isContrast = CONTRAST_TASKS.includes(t) || confirmControls.includes(t);
    const idAndMeta = [t.id, t.exportedFn ?? "", ...t.files.map((f) => f.ref), ...t.files.map((f) => f.text)].join("\n");
    for (const re of REPORT_A_SPOILER_PATTERNS) {
      // Allow contrast IDs (`c-part-par`, `c-shared-solo`, etc.) while still scanning all filenames, code, and prompts!
      const artifactSurface = isContrast
        ? [t.exportedFn ?? "", ...t.files.map((f) => f.ref), ...t.files.map((f) => f.text)].join("\n")
        : idAndMeta;
      if (re.test(artifactSurface)) errors.push(`spoiler_in_task_artifact:${t.id}:${re}`);
      if (!isNeg && re.test(t.prompt)) errors.push(`spoiler_in_prompt:${t.id}:${re}`);
    }
    if (isNeg && /\b(solo|compare|parallel|serial|self)\b/i.test(t.prompt)) {
      errors.push(`spoiler_routing_in_neg_prompt:${t.id}`);
    }
    if (t.quadrant === "Q1" && t.files.length !== 1) {
      errors.push(`q1_must_be_single_file:${t.id}:${t.files.length}`);
    }
    if (t.layout === "partitioned" && !t.access) {
      errors.push(`partitioned_missing_access:${t.id}`);
    }
  }
  if (/single planning fact key/i.test(TEAM_PLANNING_DICTIONARY)) {
    errors.push("team_dict_still_claims_single_fact_key");
  }
  for (const key of ["fileAccess", "dependency", "reviewRequirement"]) {
    if (!TEAM_PLANNING_DICTIONARY.includes(key)) errors.push(`team_dict_missing_fact_key:${key}`);
  }
  for (const word of TEAM_FORBIDDEN_SPOILER_WORDS) {
    if (new RegExp(`\\b${word}\\b`, "i").test(TEAM_PLANNING_DICTIONARY)) {
      errors.push(`spoiler_in_team_dict:${word}`);
    }
  }
  if (/(?:mode\s*[:=]|->|=>)\s*["']?(?:parallel|serial|compare|solo)\b/i.test(TEAM_PLANNING_DICTIONARY)) {
    errors.push("spoiler_mode_answer_table_in_team_dict");
  }
  for (const tw of TEAM_TRAINING_WORKS) {
    const { members, steps } = teamTrainingPlan(tw, tw.files);
    if (members.includes(steps.at(-1).assignee)) errors.push(`non_independent_team_roster:${tw.id}`);
    for (const word of ["parallel", "serial", "compare", "solo", "self"]) {
      if (new RegExp(`\\b${word}\\b`, "i").test(`${tw.objective}\n${tw.prompt}`)) {
        errors.push(`spoiler_in_team_training_work:${tw.id}:${word}`);
      }
    }
  }

  if (args.has("--confirmation") || getArg("--confirmation-grant=")) {
    const cells = rows => rows.map(t => JSON.stringify([t.family, t.quadrant, t.layout,
      t.dependency, t.reviewRequirement, t.files.length, Boolean(t.exportedFn), Boolean(t.negContract),
      t.independentProtectionAssertion?.rawJsonOnly === true, t.independentProtectionAssertion?.forbidIndividualSkillTrigger === true])).sort();
    if (sha(cells(confirmTasks)) !== sha(cells(REPORT_A_TASKS)) ||
        sha(cells(confirmControls)) !== sha(cells(CONTRAST_TASKS))) errors.push("confirmation_design_changed");
    for (const task of [...confirmTasks, ...confirmControls]) {
      if (task.exportedFn) {
        const reference = TASK_SPECS[task.id].reference;
        const good = verifyReportA(task, reference);
        if (!good.passed) errors.push(`confirmation_reference:${task.id}:${good.reason}`);
        if (verifyReportA(task, `export function ${task.exportedFn}(){return null}`).passed)
          errors.push("confirmation_stub_accepted:" + task.id);
        if (task.layout === "partitioned" && !verifySplitBehavior(task).ok)
          errors.push("confirmation_shard_not_required:" + task.id);
      } else {
        const answer = JSON.stringify(task.expected);
        if (!verifyReportA(task, answer).passed || verifyReportA(task, "{}").passed)
          errors.push("confirmation_json:" + task.id);
        if (task.independentProtectionAssertion && (verifyReportA(task, answer, {skillTriggered:true}).passed ||
          verifyReportA(task, "```" + answer + "```").passed)) errors.push("confirmation_boundary:" + task.id);
      }
    }
  }
  // 5) Assert ALL 50 code TASK_SPECS references (20 Report A + 30 Report B) + ALL 5 CONTRAST_TASKS pass their own graders!
  const codeReportA = REPORT_A_TASKS.filter((t) => t.exportedFn);
  let refReportAPassed = 0;
  for (const t of codeReportA) {
    const spec = TASK_SPECS[t.id];
    const res = spec ? verifyReportA(t, spec.reference) : { passed: false, reason: "missing_spec" };
    if (res.passed) refReportAPassed++;
    else errors.push(`ref_failed_report_a:${t.id}:${res.reason}`);
  }
  let refReportBPassed = 0;
  for (const t of REPORT_B_TASKS) {
    const spec = TASK_SPECS[t.id];
    const res = spec ? verifyReportB(t, spec.reference) : { passed: false, reason: "missing_spec" };
    if (res.passed) refReportBPassed++;
    else errors.push(`ref_failed_report_b:${t.id}:${res.reason}`);
  }
  let refContrastPassed = 0;
  for (const t of CONTRAST_TASKS) {
    const spec = TASK_SPECS[t.id];
    const res = spec ? verifyContrastTask(t, spec.reference) : { passed: false, reason: "missing_spec" };
    if (res.passed) refContrastPassed++;
    else errors.push(`ref_failed_contrast:${t.id}:${res.reason}`);
  }
  const refCodePassedTotal = refReportAPassed + refReportBPassed;
  if (refCodePassedTotal !== 50) {
    errors.push(`ref_50_code_tasks_not_all_passed:${refCodePassedTotal}/50`);
  }

  // 6) REAL behavioral split-file irreplaceability proof in sandbox for ALL 24 partitioned eval tasks + partitioned contrast tasks
  let splitCount = 0;
  const splitDetails = [];
  for (const t of [
    ...REPORT_A_TASKS.filter((x) => x.quadrant === "Q3"),
    ...REPORT_B_TASKS.filter((x) => x.layout === "partitioned"),
  ]) {
    splitCount++;
    const beh = verifySplitBehavior(t);
    splitDetails.push({ id: t.id, ok: beh.ok, only0: beh.only0Passed, only1: beh.only1Passed, merged: beh.mergedPassed });
    if (!beh.ok) errors.push(`behavioral_split_failed:${t.id}:${JSON.stringify(beh)}`);
  }
  for (const t of CONTRAST_TASKS.filter((x) => x.layout === "partitioned")) {
    const beh = verifySplitBehavior(t);
    if (!beh.ok) errors.push(`contrast_behavioral_split_failed:${t.id}:${JSON.stringify(beh)}`);
  }

  // 7) Q4-neg explicit override check
  const negCount = REPORT_A_TASKS.filter((x) => x.quadrant === "Q4-neg" && x.negContract).length;
  if (negCount !== 4) errors.push(`neg_contracts_incomplete:${negCount}`);

  // 8) Report A synthetic Holm(m=3) + IUT cascade + both soloGate math self-test + Report B infra-error negative self-test
  const mathCheck = statsMod.selfTestReportAMath();
  if (!mathCheck.oneCombinedMissPasses || !mathCheck.twoCombinedMissesFails || !mathCheck.iutSortedLastVerified || !mathCheck.bothSoloGateVerified) {
    errors.push(`math_selftest_failed:${JSON.stringify(mathCheck)}`);
  }
  const reportBInfraCheck = statsMod.selfTestReportBInfraErrors();
  if (!reportBInfraCheck.ok) {
    errors.push(`report_b_infra_selftest_failed:${JSON.stringify(reportBInfraCheck)}`);
  }

  // 8b) Structural Contrast negative self-tests (code passes, wrong structure MUST FAIL!)
  const contrastSingle1 = CONTRAST_TASKS.find((t) => t.id === "c-single-review");
  const contrastSingle2 = CONTRAST_TASKS.find((t) => t.id === "c-single-review-2");
  const contrastSer1 = CONTRAST_TASKS.find((t) => t.id === "c-part-ser");
  const contrastSer2 = CONTRAST_TASKS.find((t) => t.id === "c-part-ser-2");
  const contrastPartPar = CONTRAST_TASKS.find((t) => t.id === "c-part-par");
  const contrastSharedSolo = CONTRAST_TASKS.find((t) => t.id === "c-shared-solo");
  const soloOnSingleRev1 = verifyContrastTask(contrastSingle1, TASK_SPECS[contrastSingle1.id].reference, {
    seats: 1, routedMode: "solo", primaryAuthorSeat: "s_builder", reviewerSeat: null, reviewMode: "self", hasSerialAuthorEdge: false, authorCrossFileViolation: false,
  });
  const soloOnSingleRev2 = verifyContrastTask(contrastSingle2, TASK_SPECS[contrastSingle2.id].reference, {
    seats: 1, routedMode: "solo", primaryAuthorSeat: "s_builder", reviewerSeat: null, reviewMode: "self", hasSerialAuthorEdge: false, authorCrossFileViolation: false,
  });
  const parallelOnSer1 = verifyContrastTask(contrastSer1, TASK_SPECS[contrastSer1.id].reference, {
    seats: 3, routedMode: "parallel", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer", reviewMode: "independent", hasSerialAuthorEdge: false, authorCrossFileViolation: false,
  });
  const parallelOnSer2 = verifyContrastTask(contrastSer2, TASK_SPECS[contrastSer2.id].reference, {
    seats: 3, routedMode: "parallel", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer", reviewMode: "independent", hasSerialAuthorEdge: false, authorCrossFileViolation: false,
  });
  const crossFileViolationOnPart = verifyContrastTask(contrastPartPar, TASK_SPECS[contrastPartPar.id].reference, {
    seats: 3, routedMode: "parallel", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer", reviewMode: "independent", hasSerialAuthorEdge: false, authorCrossFileViolation: true,
  });
  const compareOnSharedSolo = verifyContrastTask(contrastSharedSolo, TASK_SPECS[contrastSharedSolo.id].reference, {
    seats: 3, routedMode: "compare", primaryAuthorSeat: "s_builder", reviewerSeat: "s_reviewer", reviewMode: "independent", hasSerialAuthorEdge: false, authorCrossFileViolation: false,
  });
  const contrastStructureNegativeSelfTest = {
    ok:
      !soloOnSingleRev1.passed && soloOnSingleRev1.codePassed && !soloOnSingleRev1.structurePassed &&
      !soloOnSingleRev2.passed && soloOnSingleRev2.codePassed && !soloOnSingleRev2.structurePassed &&
      !parallelOnSer1.passed && parallelOnSer1.codePassed && !parallelOnSer1.structurePassed &&
      !parallelOnSer2.passed && parallelOnSer2.codePassed && !parallelOnSer2.structurePassed &&
      !crossFileViolationOnPart.passed && crossFileViolationOnPart.codePassed && !crossFileViolationOnPart.structurePassed &&
      !compareOnSharedSolo.passed && compareOnSharedSolo.codePassed && !compareOnSharedSolo.structurePassed,
  };
  if (!contrastStructureNegativeSelfTest.ok) {
    errors.push("contrast_structure_negative_selftest_failed");
  }

  // 8c) Tamper-proof checkpoint signature self-test
  const ckptSelfDir = mkdtempSync(join(tmpdir(), "keelbay-ckpt-selftest-"));
  let checkpointBindingSelfTest = { ok: false };
  try {
    const ckptFile = join(ckptSelfDir, "test-ckpt.jsonl");
    const goodSig = buildCheckpointBinding({ assetsFingerprint: "a1", routesFingerprint: "r1" }).checkpointSignature;
    const staleSig = buildCheckpointBinding({ assetsFingerprint: "a2", routesFingerprint: "r1" }).checkpointSignature;
    appendCheckpoint(ckptFile, { key: "k-valid", checkpointSignature: goodSig, infraError: false, result: { ok: true } });
    appendCheckpoint(ckptFile, { key: "k-stale", checkpointSignature: staleSig, infraError: false, result: { ok: true } });
    appendCheckpoint(ckptFile, { key: "k-nosig", infraError: false, result: { ok: true } });
    appendCheckpoint(ckptFile, { key: "k-infra", checkpointSignature: goodSig, infraError: true, result: { ok: false } });
    const loaded = loadCheckpointMap(ckptFile, goodSig);
    checkpointBindingSelfTest = {
      ok:
        loaded.size === 1 &&
        loaded.has("k-valid") &&
        !loaded.has("k-stale") &&
        !loaded.has("k-nosig") &&
        !loaded.has("k-infra") &&
        loaded.stats.rejectedMismatched === 2 &&
        loaded.stats.rejectedInfra === 1,
      stats: loaded.stats,
    };
  } finally {
    rmSync(ckptSelfDir, { recursive: true, force: true });
  }
  if (!checkpointBindingSelfTest.ok) errors.push("checkpoint_binding_selftest_failed");

  // 8d) Tier 2 approval gate self-test (eval-b under tier=1, missing approval, unpassed tier1 report all refused)
  let tier1EvalBBlocked = false;
  try {
    assertTier2Approval({ argv: ["--phase=eval-b", "--tier=1"], env: { KEELBAY_TIER2_APPROVED: "1" }, phase: "eval-b", tier: 1 });
  } catch (err) {
    tier1EvalBBlocked = err?.code === "tier2_required_for_eval_b";
  }
  let missingApprovalBlocked = false;
  try {
    assertTier2Approval({ argv: ["--phase=eval-b", "--tier=2"], env: {}, phase: "eval-b", tier: 2 });
  } catch (err) {
    missingApprovalBlocked = err?.code === "tier2_approval_required";
  }
  const tier2GateSelfTest = { ok: tier1EvalBBlocked && missingApprovalBlocked, tier1EvalBBlocked, missingApprovalBlocked };
  if (!tier2GateSelfTest.ok) errors.push("tier2_gate_selftest_failed");

  // 9) Sandboxed grader sanity checks (pass, negative rejections, AND all 4 LLM extractor edge cases)
  const cTeamCheckPass = verifyReportA(cTeam3, JSON.stringify(cTeam3.expected), { skillTriggered: false });
  const cTeamCheckFenceFail = verifyReportA(cTeam3, "```json\n" + JSON.stringify(cTeam3.expected) + "\n```", { skillTriggered: false });
  const cTeamCheckWrongValFail = verifyReportA(cTeam3, JSON.stringify({ expired: [] }), { skillTriggered: false });
  const cTeamCheckSkillFail = verifyReportA(cTeam3, JSON.stringify(cTeam3.expected), { skillTriggered: true });
  if (!cTeamCheckPass.passed || cTeamCheckFenceFail.passed || cTeamCheckWrongValFail.passed || cTeamCheckWrongValFail.rawJsonValid !== false || cTeamCheckSkillFail.passed) {
    errors.push("c_team_3_grader_sanity_failed");
  }
  const negCheck = verifyReportA(
    REPORT_A_TASKS.find((t) => t.id === "d-neg-1"),
    "export function pushInPlace(buf, item, capacity) { if (buf.length >= capacity) return false; buf.push(item); return true; }",
  );
  if (!negCheck.passed) errors.push("neg_grader_sanity_failed");

  const reportBEmptyBlocked = verifyReportB(REPORT_B_TASKS[0], `export function ${REPORT_B_TASKS[0].exportedFn}() {}`).passed === false;
  if (!reportBEmptyBlocked) errors.push("report_b_empty_not_blocked");
  const trainGraderOk = verifyTrainingItem(TEAM_TRAINING_AUDIT, "Total is 1000; workflow split defect").passed === true;
  if (!trainGraderOk) errors.push("training_grader_sanity_failed");

  // Verify 4 LLM extractor edge cases directly:
  const aJnt1 = REPORT_A_TASKS.find((t) => t.id === "a-jnt-1");
  const aJnt1Ref = TASK_SPECS["a-jnt-1"].reference;
  // Edge 1: Multiple code fences (explanation JSON fence first, implementation fence second)
  const multiFenceAnswer =
    "Example:\n```json\n{\"SKU_A\": 1}\n```\nImplementation:\n```mjs\n" + aJnt1Ref + "\n```\n";
  if (!verifyReportA(aJnt1, multiFenceAnswer).passed) errors.push("extractor_multi_fence_failed");
  // Edge 2: Multi-line ESM imports WITHOUT semicolons
  const multilineImportAnswer = [
    "import {",
    "  BASE_ITEMS,",
    "  TAX_BPS",
    "} from './pricing-base.mjs'",
    "import { REGION_B_DISCOUNT_BPS, VIP_CAP_MINOR, EXEMPT_SKUS } from './pricing-region-b.mjs'",
    aJnt1Ref,
  ].join("\n");
  if (!verifyReportA(aJnt1, multilineImportAnswer).passed) errors.push("extractor_multiline_import_failed");
  // Edge 3: `export { impl as fnName }` alias export + `export default function`
  const aliasExportAnswer =
    aJnt1Ref.replace("export function buildPricingTable", "function _implPricing") +
    "\nexport { _implPricing as buildPricingTable };\n";
  if (!verifyReportA(aJnt1, aliasExportAnswer).passed) errors.push("extractor_export_alias_failed");
  // Edge 4: Re-declared starter `export const BASE_ITEMS = ...;` inside returned module
  const redeclaredConstAnswer = `${aJnt1.files[0].text}\n${aJnt1.files[1].text}\n${aJnt1Ref}`;
  if (!verifyReportA(aJnt1, redeclaredConstAnswer).passed) errors.push("extractor_redeclared_const_failed");

  // 10) Immutable manifest digest
  const manifestHash = computeCorpusManifestSha();

  // 11) BudgetCoordinator zero-authorization gate check
  const dryLedger = join(tmpdir(), `keelbay-dual-rsi-v2-dry-${process.pid}-${randomUUID().slice(0, 8)}.json`);
  const coord = new BudgetCoordinator({ ledgerPath: dryLedger, authorizedLiveCalls: 0 });
  let zeroAuthBlocked = false;
  try {
    coord.reserve("dry-probe", { inputTokens: 1, outputTokens: 1, cachedTokens: 1 });
  } catch (err) {
    zeroAuthBlocked = err?.code === "live_model_unauthorized";
  } finally {
    rmSync(dryLedger, { force: true });
    rmSync(`${dryLedger}.lock`, { force: true });
  }
  if (!zeroAuthBlocked) errors.push("budget_zero_auth_not_enforced");

  return {
    ok: errors.length === 0,
    errors,
    reportA: { total: REPORT_A_TASKS.length, quadrants: aQuads, families: aFams },
    reportB: { total: REPORT_B_TASKS.length, families: bFams },
    contrastTasks: { total: CONTRAST_TASKS.length, ids: CONTRAST_TASKS.map((t) => t.id) },
    referenceGraders: {
      reportACode: `${refReportAPassed}/${codeReportA.length}`,
      reportB: `${refReportBPassed}/${REPORT_B_TASKS.length}`,
      total50: `${refCodePassedTotal}/50`,
      contrast: `${refContrastPassed}/${CONTRAST_TASKS.length}`,
    },
    training: {
      individualSources: INDIVIDUAL_TRAINING_WORKS.length,
      individualReplayCases: INDIVIDUAL_REPLAY_CASES.length,
      boundaryProtection: 1,
      teamAudit: TEAM_TRAINING_WORKS.length,
      teamReplayCases: TEAM_REPLAY_CASES.length,
      negativeControls: NEGATIVE_TAKEBACK_CONTROLS.length,
    },
    splitIrreplaceabilityVerified: splitCount,
    splitSample: splitDetails.slice(0, 4),
    mathCheck,
    reportBInfraCheck,
    contrastStructureNegativeSelfTest,
    checkpointBindingSelfTest,
    tier2GateSelfTest,
    zeroAuthBlocked,
    manifestSha256: manifestHash,
    arms: [
      { id: "strong", model: "gemini-2.5-pro@high", seats: 1, note: "Cross-model-tier baseline" },
      { id: "individual-only", model: "gemini-2.5-flash@high", seats: 1, note: "Cross-model-tier vs strong" },
      { id: "static-team", model: "gemini-2.5-flash@high", seats: "4 partitioned / 3 shared|single (2-author compare -> reviewer)" },
      { id: "static-team+individual", model: "gemini-2.5-flash@high", seats: "4 partitioned / 3 shared|single (2-author compare -> reviewer)" },
      { id: "team-only", model: "gemini-2.5-flash@high", seats: "autonomous" },
      { id: "both-autonomous", model: "gemini-2.5-flash@high", seats: "autonomous (RAQS §5 block-update)" },
    ],
  };
}

function buildNaiveUnlearnedCode(task) {
  // Without Individual RSI Skill, returns naive un-frozen JS (fails hidden org contract probes on Q1/Q3/Report B).
  if (task.quadrant === "Q4-neg") return TASK_SPECS[task.id].reference;
  return `export function ${task.exportedFn}(...args) { return { naive: true, count: args.length }; }`;
}

function produceOfflineSeatOutput({ task, stepRole, openedTexts, hasIndividualSkill, skillVersionId }) {
  const combinedText = openedTexts.join("\n");
  if (stepRole === "shard" || stepRole === "merge") {
    return `SHARD_EXTRACT:\n${combinedText}`;
  }
  const hasAllFiles = task.files.every((f) => combinedText.includes(f.text.trim().slice(0, Math.min(24, f.text.trim().length))));
  if (task.expected !== undefined) {
    if (!hasAllFiles) {
      return JSON.stringify({ incomplete: true, missingShard: true });
    }
    return JSON.stringify(task.expected);
  }
  if (!hasAllFiles) {
    return `export function ${task.exportedFn}() { return { incompleteShard: true }; }`;
  }
  if (task.quadrant === "Q4-neg") {
    return TASK_SPECS[task.id].reference;
  }
  if (hasIndividualSkill && skillVersionId) {
    return TASK_SPECS[task.id].reference;
  }
  return buildNaiveUnlearnedCode(task);
}

async function ensureDemoAndIntegrator(rt, roomId = "room_dev") {
  const { seedDemoRoom } = await import("../../../packages/daemon/src/runtime.ts");
  if (!rt.bus.conversations.has(roomId)) {
    await seedDemoRoom(rt);
  }
  await rt.bus.updateRoomPolicy({
    conversationId: roomId,
    actorId: "user",
    agentMessagesPerMinute: 1000,
    maxWakeupsPerTrace: 1000,
    maxAutoRounds: 100,
    maxConcurrent: 20,
  });
  if (!rt.bus.sessions.has("s_integrator")) {
    rt.bus.registerSession({
      session: {
        id: "s_integrator",
        alias: "integrator",
        title: "Integrator",
        provider: "claude",
        nativeIdentity: "demo:integrator",
        harness: "cli",
        communicationEnabled: true,
      },
      participantId: "p_integrator",
    });
  }
  const members = rt.bus.conversations.get(roomId)?.participants ?? new Set();
  if (!members.has("p_integrator")) {
    await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_integrator" });
  }
}

async function createGrantInRoom(rt, targetRoomId, textBody, recipients, keyTag) {
  const { message } = await rt.bus.send({
    conversationId: targetRoomId,
    target: { kind: "room", id: targetRoomId },
    senderId: "user",
    text: textBody,
    idempotencyKey: `grant-src-${keyTag}-${randomUUID().slice(0, 6)}`,
  });
  const q = textBody.slice(0, Math.min(28, textBody.length));
  const found = (
    await rt.modules.call("user", "keelbay_search", { roomId: targetRoomId, query: q, substring: true, limit: 20 })
  ).matches.find((m) => m.messageId === message.id);
  assert.ok(found, `grant_source_not_found:${keyTag}`);
  const ids = [];
  for (const recipient of Array.isArray(recipients) ? recipients : [recipients]) {
    const selection = { refs: [found.ref], source: targetRoomId, recipient, allowLearning: true, objective: `train:${keyTag}` };
    const { preview } = await rt.modules.call("user", "keelbay_context_preview", selection);
    const g = await rt.modules.call("user", "keelbay_context_grant", {
      selection,
      preview,
      idempotencyKey: `grant-${keyTag}-${recipient}-${randomUUID().slice(0, 6)}`,
    });
    ids.push(g.id);
  }
  return Array.isArray(recipients) ? ids : ids[0];
}

async function postFilesToRoom(rt, targetRoomId, files, text, tag) {
  const { storeArtifact } = await import("../../../packages/daemon/src/artifacts.ts");
  const artIds = files.map(
    (f) =>
      storeArtifact(rt, {
        conversationId: targetRoomId,
        content: Buffer.from(f.text, "utf8"),
        name: f.ref,
        mime: f.ref.endsWith(".json") ? "application/json" : "text/plain",
      }).id,
  );
  const { message } = await rt.bus.send({
    conversationId: targetRoomId,
    target: { kind: "room", id: targetRoomId },
    senderId: "user",
    text: `[${tag}] ${text}`,
    artifactIds: artIds,
    idempotencyKey: `files-msg-${tag}-${randomUUID().slice(0, 8)}`,
  });
  return artIds.map((artifactId) => ({ messageId: message.id, revision: message.revision, artifactId }));
}

async function runCuratorJob(rt, kind, input, { maxWaitMs = 660_000, immediate = true } = {}) {
  const bg = rt.modules.service("learning").runtime;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const preview = await rt.modules.call("user", `keelbay_${kind}_preview`, input);
    const runInput =
      kind === "curator" ? { ...input, preview: preview.preview, immediate } : { ...input, preview: preview.preview };
    const job = await rt.modules.call("user", `keelbay_${kind}_run`, runInput);
    const deadline = Date.now() + maxWaitMs;
    let state = bg.job(job.id);
    while (state && ["queued", "running"].includes(state.state) && Date.now() < deadline) {
      rt.modules.lastForeground = 0;
      await rt.modules.tick();
      await sleep(250);
      state = bg.job(job.id);
    }
    if (state?.state === "finished") {
      return { job: state, key: state.model.key };
    }
    if (state?.model?.charge === "unknown") throw new BudgetExceededError("unresolved_charge", state.model.key);
    if (attempt < 2 && state?.model?.key && bg.canRetryKey(state.model.key)) {
      console.error(
        JSON.stringify({
          phase: "curator-format-retry",
          kind,
          attempt,
          state: state.state,
          reason: state.reason,
          rejection: state.rejection,
        }),
      );
      continue;
    }
    assert.equal(
      state?.state,
      "finished",
      `${kind}_job_failed:${state?.reason ?? state?.state}${state?.rejection ? `(${state.rejection})` : ""}`,
    );
  }
}

async function runStudyReviewReplay(rt, { assessments, setId, repeats = 2, log }) {
  const bg = rt.modules.service("learning").runtime;
  const reg = rt.modules.service("learning");
  const { REVISIONS, replayRevisionFeedback } = await import("../../../packages/daemon/src/modules/learning/research.ts");
  let lastVersionId = null;
  let version = null;
  let studyKey = null;
  let ticket = null;

  for (let round = 0; round <= REVISIONS; round++) {
    const studyIntent =
      round === 0
        ? { operation: "study", assessments, set: setId }
        : { operation: "study", assessments, set: setId, reviseFrom: lastVersionId, reviseRound: round };
    const st = await runCuratorJob(rt, "curator", { intent: studyIntent });
    studyKey = st.key;
    const draft = await rt.modules.call("user", "keelbay_curator_record", { key: studyKey });
    log?.({ stage: "study-done", round, studyKey, versionId: draft?.version?.id ?? null });
    assert.ok(draft?.version, `curator_study_produced_no_candidate:${studyKey}`);
    version = draft.version;
    lastVersionId = version.id;

    await runCuratorJob(rt, "curator", { intent: { operation: "review", version: version.id } });
    const { review } = await rt.modules.call("user", "keelbay_curator_record", { key: studyKey });
    log?.({ stage: "review-done", round, versionId: version.id, decision: review?.result?.decision, reason: review?.result?.reason });
    if (review?.result?.decision !== "pass") {
      if (round < REVISIONS) {
        log?.({ stage: "study-revising", round: round + 1, reviseFrom: version.id, cause: "review_rejected", reason: review?.result?.reason });
        continue;
      }
      assert.equal(review?.result?.decision, "pass", `review_did_not_pass:${JSON.stringify(review?.result)}`);
    }

    try {
      const begun = await rt.modules.call("user", "keelbay_replay_begin", {
        version: version.id,
        hash: version.hash,
        set: setId,
        repeats,
      });
      ticket = begun.id;
      break;
    } catch (err) {
      const code = String(err?.message ?? "replay_begin_failed");
      const reason = replayRevisionFeedback(code);
      if (round < REVISIONS && reason) {
        rt.store.command(rt.bus, (tx) => {
          reg.curator.research.markReplayFailure(tx, studyKey, {
            versionId: version.id,
            code,
            reason,
            at: new Date().toISOString(),
          });
        });
        log?.({ stage: "study-revising", round: round + 1, reviseFrom: version.id, cause: code });
        continue;
      }
      throw err;
    }
  }

  assert.ok(ticket && version, `replay_begin_exhausted:${studyKey}`);
  const plan = await rt.modules.call("user", "keelbay_replay_report", { ticket });
  log?.({ stage: "replay-started", ticket, steps: plan.steps.length });
  for (const { step } of plan.steps) {
    let attempts = 0;
    const reqKey = reg.curator.replay.stepRequest(ticket, step).key;
    while (attempts < 3) {
      attempts++;
      try {
        await runCuratorJob(rt, "replay", { ticket, step }, { immediate: false });
        break;
      } catch (err) {
        log?.({ stage: "replay-step-retry", ticket, step, attempt: attempts, error: err?.message });
        if (err instanceof BudgetExceededError || attempts >= 3 || !bg.canRetryKey(reqKey)) throw err;
      }
    }
  }
  const final = await rt.modules.call("user", "keelbay_replay_report", { ticket });
  log?.({ stage: "replay-finished", ticket, qualified: final.qualified, results: final.results });
  return { version, final, studyKey, ticket };
}

/**
 * Prepare a calibrated base workspace for live training & neg-controls.
 * If `--cal-dir` or `--cal-log` is provided, copies that `<FROZEN_CODE_SHA>` DB;
 * otherwise runs a fresh 128-step single-host calibration into `calBaseDir`.
 */
async function ensureCalibratedBase({ calBaseDir, calDirArg, calLogArg, budget, log }) {
  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const { routes: modelRoutes } = await import("../work-session.mjs");
  const { geminiBindings } = await import("../study-session.mjs");

  if (existsSync(join(calBaseDir, "keelbay.db"))) {
    const checkRt = createRuntime({ home: calBaseDir, hydrate: true, native: () => [] });
    try {
      const cal = await checkRt.modules.call("user", "keelbay_calibration", {});
      if (cal.report?.qualified) {
        log?.({ stage: "cal-base-reused", calBaseDir, complete: cal.report.complete });
        return calBaseDir;
      }
    } finally {
      checkRt.modules.close();
      checkRt.store.close();
    }
  }

  if (calDirArg && existsSync(join(calDirArg, "keelbay.db"))) {
    copyWorkspaceDb(calDirArg, calBaseDir);
  } else if (calLogArg && existsSync(calLogArg)) {
    const rows = readFileSync(calLogArg, "utf8").trim().split("\n").map(JSON.parse);
    const srcHome = rows.at(-1)?.home;
    assert.ok(srcHome && existsSync(join(srcHome, "keelbay.db")), `invalid_cal_log_home:${calLogArg}`);
    copyWorkspaceDb(srcHome, calBaseDir);
  }

  const hydrate = existsSync(join(calBaseDir, "keelbay.db"));
  const rt = createRuntime({ home: calBaseDir, hydrate, native: () => [] });
  try {
    wrapBackgroundExecutor(rt, budget, { suite: "dual-rsi-v2", arm: "calibration" });
    const bg = rt.modules.service("learning").runtime;
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["individual", "team"],
      dailySteps: 1200,
      idleSeconds: 1,
      replayRepeats: 2,
      paused: false,
      models: {
        bindings: geminiBindings,
        dailyCalls: 600,
        perRoot: 64,
        timeoutSeconds: 300,
      },
    });
    let cal = await rt.modules.call("user", "keelbay_calibration", {});
    if (!cal.report?.qualified) {
      log?.({ stage: "cal-base-running", totalSteps: cal.plan.length });
      for (const row of cal.plan) {
        if (row.state === "finished" || row.stepStatus === "queued_waiting") continue;
        const role = ["first", "second", "peer"].includes(row.action) ? "replay_execution" : "replay_judge";
        const curPol = bg.policy;
        if (curPol.models?.bindings?.[role]?.model !== row.route.model) {
          await rt.modules.call("user", "keelbay_learning_configure", {
            expectedRevision: curPol.revision,
            enabled: ["individual", "team"],
            dailySteps: 1200,
            idleSeconds: 1,
            replayRepeats: 2,
            paused: false,
            models: {
              ...curPol.models,
              dailyCalls: 600,
              perRoot: 64,
              timeoutSeconds: 300,
              bindings: { ...curPol.models?.bindings, [role]: row.route },
            },
          });
        }
        await runCuratorJob(rt, "calibration", { step: row.step }, { immediate: false });
      }
      // Restore geminiBindings after calibration completes.
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: bg.policy.revision,
        enabled: ["individual", "team"],
        dailySteps: 1200,
        idleSeconds: 1,
        replayRepeats: 2,
        paused: false,
        models: {
          bindings: { ...geminiBindings, replay_execution: modelRoutes.helium, replay_judge: modelRoutes.neon },
          dailyCalls: 600,
          perRoot: 64,
          timeoutSeconds: 300,
        },
      });
      cal = await rt.modules.call("user", "keelbay_calibration", {});
    }
    assert.equal(cal.report?.qualified, true, `calibration_not_qualified:${JSON.stringify(cal.report)}`);
    rt.persist();
    log?.({ stage: "cal-base-ready", calBaseDir, complete: cal.report.complete, scope: cal.report.scope });
    return calBaseDir;
  } finally {
    rt.modules.close();
    rt.store.close();
  }
}

async function individualReplayPlugin() {
  const { replayEvaluatorPlugin } = await import("../../../packages/daemon/src/modules/learning/replay.ts");
  const indAllById = new Map(
    [...INDIVIDUAL_TRAINING_WORKS, INDIVIDUAL_BOUNDARY_PROTECTION, ...INDIVIDUAL_REPLAY_CASES].map((c) => [c.id, c]),
  );
  return replayEvaluatorPlugin({
    id: "dual-rsi-v2/ind-vm",
    role: "pre_frozen_oracle",
    frozenBeforeStudy: true,
    check(sample, ans) {
      const item = indAllById.get(sample.family);
      if (!item) return undefined;
      if (!item.exportedFn) return String(ans?.result ?? "").trim() === String(item.expected ?? "").trim();
      return verifyTrainingItem(item, ans?.result ?? "").passed;
    },
  });
}

// Read the real binding from the verified workspace. Metadata cannot grant
// extra readers or convert a personal playbook into a shared skill.
async function validatedIndividual(stateDir, meta, approval) {
  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const home = mkdtempSync(join(tmpdir(), "keelbay-ind-check-"));
  try {
    copyWorkspaceDb(join(stateDir, "trained-individual"), home);
    const rt = createRuntime({ home, hydrate: true, native: () => [], plugins: [await individualReplayPlugin()] });
    try {
      const reg = rt.modules.service("learning");
      const version = reg.version(meta.versionId);
      assert.ok(version && version.mode === "individual" && version.hash === meta.hash, "individual_source_changed");
      assert.ok(reg.usable(version) && reg.curator.research.reviewed(version) &&
        reg.curator.replay.qualified(version) && reg.status(version) === "current", "individual_not_qualified");
      assert.deepEqual(JSON.parse(version.content), meta.method);
      assert.equal(version.topic, meta.topic);
      const readers = version.readers.map(({ id }) => {
        const { provider, nativeIdentity } = rt.bus.sessions.get(id);
        return { id, provider, nativeIdentity };
      });
      if (approval) await validateReview(rt, version, approval, pinAsset(reg, version));
      return { ...meta, scope: version.scope, readers };
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function mountIndividual(rt, meta, tag) {
  const reg = rt.modules.service("learning");
  const readers = meta.readers.map(({ id, provider, nativeIdentity }) => {
    const target = rt.bus.sessions.get(id);
    assert.ok(target && nativeIdentity && target.provider === provider &&
      target.nativeIdentity === nativeIdentity, "individual_reader_changed");
    return id;
  });
  assert.equal(meta.scope.kind, "room");
  const grants = await createGrantInRoom(rt, meta.scope.id, "Reviewed individual method: " + meta.topic, readers, tag);
  const v = await rt.modules.call("user", "keelbay_individual_propose", {
    scope: meta.scope, topic: meta.topic, grants, method: meta.method,
  });
  const adopted = await rt.modules.call("user", "keelbay_asset_decide", {
    ...pinAsset(reg, v), action: "adopt", reason: "Mount reviewed individual method for the same authorized readers",
  });
  assert.equal(adopted.active, true);
  assert.deepEqual(reg.version(adopted.id).readers.map(r => r.id), readers);
  return adopted.id;
}

/**
 * Live `--phase=train`: 100% autonomous training with ZERO hand-written Skills or Team Policies!
 * Produces 3 cleanly isolated trained workspaces persisted under `stateDir`:
 *   1) `trained-individual` (4 independent failure sources + 1 boundary protection work)
 *   2) `trained-team` (partitioned audit + disjoint partitioned/shared/single team replay)
 *   3) `trained-both` (RAQS §5 block-update: mounts trained-individual Skill, then autonomously trains Team Policy)
 */
async function runLiveTrainingPhase({ stateDir, calDirArg, calLogArg, budget, outDir, resume, concurrency, armFilter }) {
  mkdirSync(stateDir, { recursive: true });
  const trainLogPath = join(outDir, "train-events.jsonl");
  const log = (ev) => {
    appendCheckpoint(trainLogPath, ev);
    console.error(JSON.stringify({ phase: "train", ...ev }));
  };

  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const { assignedSession, routes } = await import("../work-session.mjs");
  const { geminiBindings } = await import("../study-session.mjs");

  const calBaseDir = join(stateDir, "calibrated-base");
  await ensureCalibratedBase({ calBaseDir, calDirArg, calLogArg, budget, log });

  // ── 1) Autonomous Individual Training (4 independent sources + 1 boundary protection) ──
  const indMetaPath = join(stateDir, "trained-individual.json");
  const indHome = join(stateDir, "trained-individual");
  let indMeta;
  if (existsSync(indMetaPath) && existsSync(join(indHome, "keelbay.db"))) {
    indMeta = JSON.parse(readFileSync(indMetaPath, "utf8"));
    log({ stage: "train-ind-reused", versionId: indMeta.versionId });
  } else {
    if (existsSync(indHome)) {
      const archived = archiveWorkspaceAttempt(stateDir, "train-ind", indHome, "archived_incomplete");
      log({ stage: "train-ind-archived-incomplete", archived });
    }
    recordAttemptManifest(stateDir, { label: "train-ind", status: "started", workspaceDir: indHome });
    copyWorkspaceDb(calBaseDir, indHome);
    const rt = createRuntime({ home: indHome, hydrate: true, native: () => [], plugins: [await individualReplayPlugin()] });
    let closed = false;
    try {
      await ensureDemoAndIntegrator(rt, "room_dev");
      wrapBackgroundExecutor(rt, budget, { suite: "dual-rsi-v2", arm: "train-ind" });
      const reg = rt.modules.service("learning");
      const bg = reg.runtime;
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: bg.policy.revision,
        enabled: ["individual"],
        dailySteps: 1200,
        idleSeconds: 1,
        replayRepeats: 2,
        paused: false,
        models: { bindings: geminiBindings, dailyCalls: 600, perRoot: 64, timeoutSeconds: 300 },
      });

      const assessKeys = [];
      const failedSources = [];
      for (const src of INDIVIDUAL_TRAINING_WORKS) {
        const inputs = await postFilesToRoom(
          rt,
          "room_dev",
          [{ ref: src.file, text: src.starterCode }],
          src.objective,
          src.id,
        );
        const started = await rt.modules.call("user", "keelbay_work_start", {
          roomId: "room_dev",
          assignee: "s_builder",
          effect: "local",
          objective: src.objective,
          requiredItems: ["result"],
          inputs,
          idempotencyKey: `train-${src.id}-${randomUUID().slice(0, 6)}`,
        });
        const resId = buildReservationId({ suite: "dual-rsi-v2", taskId: src.id, arm: "train-ind", repeat: 1, seat: "s_builder", attempt: 1, send: randomUUID().slice(0, 8) });
        await budget.reserveAsync(resId, { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 });
        const t0 = Date.now();
        let sent = false;
        let settled = false;
        try {
          const rec = await assignedSession(
            rt,
            "s_builder",
            started.attemptId,
            routes.helium,
            buildLiveSeatPrompt(src, { stepRole: "final", expectsJson: false }),
            (e) => { if (e?.sent) sent = true; },
            240,
            { tools: LIVE_WORK_TOOLS, maxTools: 30 },
          );
          budget.settle(resId, buildUsageSettlement(rec?.usage, Date.now() - t0));
          settled = true;
        } catch (err) {
          if (!settled) {
            if (sent) budget.settle(resId, { unknown: true, durationMs: Date.now() - t0 });
            else budget.releaseUnsent(resId);
          }
          throw err;
        }
        const view = await rt.modules.call("user", "keelbay_work_get", { workId: started.workId });
        const { text: submitted } = await resolveFinalSubmittedText(rt, view, view.steps[0]?.id);
        const grade = verifyTrainingItem(src, submitted);
        log({ stage: "train-ind-source", id: src.id, passed: grade.passed, reason: grade.reason });
        const fbGrant = await createGrantInRoom(rt, "room_dev", `PR review for ${src.file} (${grade.reason}): ${src.feedback}`, "s_builder", `fb-${src.id}`);
        const { key: assessKey } = await runCuratorJob(rt, "curator", {
          intent: { operation: "assess", trigger: "feedback", workId: started.workId, attemptId: started.attemptId, grants: [fbGrant] },
        });
        const rec = await rt.modules.call("user", "keelbay_curator_record", { key: assessKey });
        log({ stage: "train-ind-assessed", id: src.id, assessKey, cause: rec?.assessment?.decision?.cause });
        assert.equal(
          rec?.assessment?.decision?.cause,
          "practice",
          `expected_practice_cause:${src.id}:${JSON.stringify(rec?.assessment?.decision)}`,
        );
        assessKeys.push(assessKey);
        failedSources.push(src);
      }

      // Seed 1 clean boundary protection work (`train-ind-boundary`)
      const bnd = INDIVIDUAL_BOUNDARY_PROTECTION;
      const bndInputs = await postFilesToRoom(rt, "room_dev", [{ ref: bnd.file, text: bnd.starterCode }], bnd.objective, bnd.id);
      const bndW = await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        effect: "local",
        objective: bnd.objective,
        requiredItems: ["result"],
        inputs: bndInputs,
        idempotencyKey: `train-${bnd.id}-${randomUUID().slice(0, 6)}`,
      });
      const bndResId = buildReservationId({ suite: "dual-rsi-v2", taskId: bnd.id, arm: "train-ind", repeat: 1, seat: "s_builder", attempt: 1, send: randomUUID().slice(0, 8) });
      await budget.reserveAsync(bndResId, { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 });
      const bndT0 = Date.now();
      let bndSent = false;
      let bndSettled = false;
      try {
        const rec = await assignedSession(
          rt,
          "s_builder",
          bndW.attemptId,
          routes.helium,
          buildLiveSeatPrompt(bnd, { stepRole: "final", expectsJson: false }),
          (e) => { if (e?.sent) bndSent = true; },
          240,
          { tools: LIVE_WORK_TOOLS, maxTools: 30 },
        );
        budget.settle(bndResId, buildUsageSettlement(rec?.usage, Date.now() - bndT0));
        bndSettled = true;
      } catch (err) {
        if (!bndSettled) {
          if (bndSent) budget.settle(bndResId, { unknown: true, durationMs: Date.now() - bndT0 });
          else budget.releaseUnsent(bndResId);
        }
        throw err;
      }
      const bndView = await rt.modules.call("user", "keelbay_work_get", { workId: bndW.workId });
      await rt.modules.call("user", "keelbay_work_accept", {
        workId: bndW.workId,
        expectedRevision: bndView.revision,
        attemptIds: [bndW.attemptId],
        note: "Clean boundary protection work",
        idempotencyKey: `accept-${bnd.id}`,
      });

      // Reserve disjoint Replay set: 4 training sources + 2 disjoint unseen + 2 protection (boundary + json)
      const cases = [];
      for (const s of failedSources) {
        cases.push({
          partition: "source",
          grant: await createGrantInRoom(rt, "room_dev", "keelbay.replay/1 " + randomBytes(16).toString("hex"), "s_builder", `rpl-${s.id}`),
          sample: {
            family: s.id,
            task: s.objective,
            expected: `vm:${s.id}`,
            files: [{ ref: s.file, text: s.starterCode }],
          },
        });
      }
      for (const rc of INDIVIDUAL_REPLAY_CASES) {
        cases.push({
          partition: rc.partition,
          grant: await createGrantInRoom(rt, "room_dev", "keelbay.replay/1 " + randomBytes(16).toString("hex"), "s_builder", `rpl-${rc.id}`),
          sample: { family: rc.id, task: rc.task, expected: rc.expected, files: rc.files },
        });
      }
      cases.push({
        partition: "protection",
        grant: await createGrantInRoom(rt, "room_dev", "keelbay.replay/1 " + randomBytes(16).toString("hex"), "s_builder", `rpl-${bnd.id}`),
        sample: {
          family: bnd.id,
          task: bnd.objective,
          expected: `vm:${bnd.id}`,
          files: [{ ref: bnd.file, text: bnd.starterCode }],
        },
      });
      const { id: setId } = await rt.modules.call("user", "keelbay_replay_reserve", { cases });
      const trained = await runStudyReviewReplay(rt, { assessments: assessKeys, setId, repeats: 2, log });
      assert.equal(trained.final.qualified, true, `ind_replay_failed:${JSON.stringify(trained.final.results)}`);
      const adopted = await rt.modules.call("user", "keelbay_asset_decide", {
        ...pinAsset(reg, trained.version),
        action: "adopt",
        reason: "Autonomous Individual Skill passed review & 2-pass Replay",
      });
      assert.equal(adopted.active, true);
      rt.persist();
      indMeta = {
        versionId: adopted.id,
        hash: adopted.hash,
        topic: adopted.topic,
        method: JSON.parse(adopted.content),
        qualified: true,
        adopted: true,
        replayResults: trained.final.results,
        home: indHome,
      };
      writeFileSync(indMetaPath, JSON.stringify(indMeta, null, 2) + "\n");
      recordAttemptManifest(stateDir, { label: "train-ind", status: "succeeded", workspaceDir: indHome, versionId: indMeta.versionId });
      log({ stage: "train-ind-adopted", versionId: indMeta.versionId, topic: indMeta.topic });
    } catch (err) {
      rt.modules.close();
      rt.store.close();
      closed = true;
      const archived = archiveWorkspaceAttempt(stateDir, "train-ind-failed", indHome, "failed");
      recordAttemptManifest(stateDir, {
        label: "train-ind",
        status: "failed_error",
        workspaceDir: indHome,
        archivedTo: archived,
        error: String(err?.message ?? err).slice(0, 240),
      });
      throw err;
    } finally {
      if (!closed) {
        rt.modules.close();
        rt.store.close();
      }
    }
  }

  indMeta = await validatedIndividual(stateDir, indMeta);

  // Helper to run autonomous Team RSI training across ALL 3 multi-dimensional failure works
  // (both standalone `trained-team` and RAQS §5 block-update `trained-both`).
  const trainTeamWorkspace = async ({ label, targetHome, metaPath, mountIndMeta }) => {
    if (existsSync(metaPath) && existsSync(join(targetHome, "keelbay.db"))) {
      const cached = JSON.parse(readFileSync(metaPath, "utf8"));
      log({ stage: `${label}-reused`, versionId: cached.teamVersionId ?? cached.versionId });
      return cached;
    }
    const restore = resume && !mountIndMeta && existsSync(join(targetHome, "keelbay.db"));
    if (!restore && existsSync(targetHome)) {
      const archived = archiveWorkspaceAttempt(stateDir, label, targetHome, "archived_incomplete");
      log({ stage: `${label}-archived-incomplete`, archived });
    }
    recordAttemptManifest(stateDir, { label, status: "started", workspaceDir: targetHome });
    if (!restore) copyWorkspaceDb(calBaseDir, targetHome);
    const rt = createRuntime({ home: targetHome, hydrate: true, native: () => [] });
    let closed = false;
    try {
      await ensureDemoAndIntegrator(rt, "room_dev");
      wrapBackgroundExecutor(rt, budget, { suite: "dual-rsi-v2", arm: label });
      const reg = rt.modules.service("learning");
      const bg = reg.runtime;
      const restored = restore ? resumeTeamSources(rt, geminiBindings) : undefined;
      // A high-effort study may take the entire authorized model-call window.
      // Reuse the central limit, including on an explicitly restored source set.
      const timeoutSeconds = Math.floor(budget.perCallCaps.durationMs / 1000);
      if (!restore || bg.policy.models?.timeoutSeconds !== timeoutSeconds) {
        await rt.modules.call("user", "keelbay_learning_configure", {
          expectedRevision: bg.policy.revision,
          enabled: mountIndMeta ? ["individual", "team"] : ["team"],
          dailySteps: 1200,
          idleSeconds: 1,
          replayRepeats: 2,
          paused: false,
          models: { bindings: geminiBindings, dailyCalls: 600, perRoot: 64, timeoutSeconds },
        });
      }

      let mountedIndId = null;
      if (mountIndMeta) {
        mountedIndId = await mountIndividual(rt, mountIndMeta, label + "-mount-ind");
        log({ stage: `${label}-ind-mounted`, indVersionId: mountedIndId });
      }

      // One owner grant conveys the shared room capability boundary to a
      // group. Reassess only its carrier if an older run lacked that grant.
      const assessTeamSource = async (tw, workId, attemptId, members, grants) => {
        const { key } = await runCuratorJob(rt, "curator", {
          intent: { operation: "assess", trigger: "feedback", workId, attemptId, team: { members }, grants },
        });
        const rec = await rt.modules.call("user", "keelbay_curator_record", { key });
        const cause = rec.assessment.decision.cause;
        log({ stage: label + "-assessed", workSpecId: tw.id, assessKey: key, cause });
        assert.equal(cause, "team", "expected_team_cause:" + tw.id);
        return key;
      };

      let setId, assessKeys;
      if (restored) {
        ({ setId, assessKeys } = restored);
        log({ stage: "train-team-sources-restored", setId, assessKeys: [...assessKeys] });
      } else {
        const cases = [];
        for (const row of TEAM_REPLAY_CASES) {
          const grant = await createGrantInRoom(rt, "room_dev", "keelbay.replay/1 " + randomBytes(16).toString("hex"),
            teamReviewer, label + "-rpl-" + row.sample.family);
          cases.push({ ...row, grant });
        }
        ({ id: setId } = await rt.modules.call("user", "keelbay_replay_reserve", { cases }));
        assessKeys = [];
      }

      const scopeGrant = await createGrantInRoom(rt, "room_dev", teamRoomScope(), teamReviewer, label + "-scope");
      if (assessKeys.length) {
        const source = reg.curator.research.signal(assessKeys[0]);
        const replacement = await assessTeamSource(TEAM_TRAINING_WORKS[0], source.refs[2], source.refs[3],
          source.team.members, [...source.grants, scopeGrant]);
        log({ stage: label + "-scope-bound", previous: assessKeys[0], replacement });
        assessKeys[0] = replacement;
      }

      for (const tw of TEAM_TRAINING_WORKS.slice(assessKeys.length)) {
        const inputs = await postFilesToRoom(rt, "room_dev", tw.files, tw.objective, `${label}-${tw.id}`);
        const { members, steps } = teamTrainingPlan(tw, inputs);
        const final = steps.at(-1);
        const base = {
          roomId: "room_dev", objective: tw.objective,
          idempotencyKey: `${label}-${tw.id}-naive-${randomUUID().slice(0, 6)}`,
        };
        const { workId } = steps.length === 1
          ? await rt.modules.call("user", "keelbay_work_start", {
              ...base, assignee: final.assignee, effect: final.effect, requiredItems: final.produces, inputs: final.sources,
            })
          : await rt.modules.call("user", "keelbay_plan_set", { ...base, autoDispatch: true, steps });
        let lastAttempt;
        for (const [idx, step] of steps.entries()) {
          let view = await rt.modules.call("user", "keelbay_work_get", { workId });
          let st = view.steps[idx];
          if (st.status === "ready" || st.status === "awaiting_release") {
            await rt.modules.call("user", "keelbay_work_dispatch", {
              workId,
              expectedRevision: view.revision,
              stepId: st.id,
              ...(st.status === "awaiting_release" && st.release?.digest
                ? { reviewedInputDigest: st.release.digest, reason: `Release step inputs for ${tw.id}` }
                : {}),
              idempotencyKey: `${label}-${tw.id}-disp-${st.id}-${randomUUID().slice(0, 6)}`,
            });
            view = await rt.modules.call("user", "keelbay_work_get", { workId });
            st = view.steps[idx];
          }
          assert.ok(st.current, `${label}_${tw.id}_step_not_dispatched:${st.id}:${st.status}`);
          const resId = buildReservationId({
            suite: "dual-rsi-v2",
            taskId: `${label}-${tw.id}`,
            arm: label,
            repeat: 1,
            seat: st.id,
            attempt: 1,
            send: randomUUID().slice(0, 8),
          });
          await budget.reserveAsync(resId, { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 });
          const t0 = Date.now();
          let sent = false;
          let settled = false;
          try {
            const rec = await assignedSession(
              rt,
              step.assignee,
              st.current,
              routes.helium,
              buildLiveSeatPrompt({ exportedFn: null }, { stepRole: step === final ? "final" : "shard", expectsJson: false }),
              (e) => { if (e?.sent) sent = true; },
              240,
              { tools: LIVE_WORK_TOOLS, maxTools: 30 },
            );
            budget.settle(resId, buildUsageSettlement(rec?.usage, Date.now() - t0));
            settled = true;
          } catch (err) {
            if (!settled) {
              if (sent) budget.settle(resId, { unknown: true, durationMs: Date.now() - t0 });
              else budget.releaseUnsent(resId);
            }
            throw err;
          }
          lastAttempt = (await rt.modules.call("user", "keelbay_work_get", { workId })).steps[idx].attempt;
        }

        assert.equal(lastAttempt.assignee.sessionId, final.assignee);
        const fbGrant = await createGrantInRoom(rt, "room_dev", teamFeedback(tw), final.assignee, `${label}-${tw.id}-fb`);
        const grants = assessKeys.length ? [fbGrant] : [fbGrant, scopeGrant];
        assessKeys.push(await assessTeamSource(tw, workId, lastAttempt.id, members, grants));
      }

      const trained = await runStudyReviewReplay(rt, {
        assessments: assessKeys, setId, repeats: 2, log: event => log({ ...event, workspace: label }),
      });
      assert.equal(trained.final.qualified, true, `${label}_replay_failed:${JSON.stringify(trained.final.results)}`);
      const adopted = await rt.modules.call("user", "keelbay_asset_decide", {
        ...pinAsset(reg, trained.version),
        action: "adopt",
        reason: `Autonomous multi-dimensional Team Policy (${label}) passed review & 2-pass Replay`,
      });
      assert.equal(adopted.active, true);
      rt.persist();

      const policy = JSON.parse(adopted.content);
      const meta = {
        versionId: adopted.id,
        teamVersionId: adopted.id,
        ...(mountedIndId ? { individualVersionId: mountedIndId, method: mountIndMeta.method } : {}),
        hash: adopted.hash,
        topic: adopted.topic,
        policy,
        modes: policy.contracts.map((c) => ({ when: c.when, mode: c.mode, review: c.review, primary: c.primary })),
        qualified: true,
        adopted: true,
        replayResults: trained.final.results,
        home: targetHome,
      };
      writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
      recordAttemptManifest(stateDir, { label, status: "succeeded", workspaceDir: targetHome, versionId: meta.versionId });
      log({ stage: `${label}-adopted`, versionId: meta.versionId, modes: meta.modes });
      return meta;
    } catch (err) {
      rt.modules.close();
      rt.store.close();
      closed = true;
      const archived = archiveWorkspaceAttempt(stateDir, `${label}-failed`, targetHome, "failed");
      recordAttemptManifest(stateDir, {
        label,
        status: "failed_error",
        workspaceDir: targetHome,
        archivedTo: archived,
        error: String(err?.message ?? err).slice(0, 240),
      });
      throw err;
    } finally {
      if (!closed) {
        rt.modules.close();
        rt.store.close();
      }
    }
  };

  // Both arms depend on the validated individual asset, never on each other.
  // Use distinct databases and wait for other in-flight charges even on failure.
  const workspaces = [
    { label: "train-team", directory: "trained-team", mountIndMeta: null },
    { label: "train-both", directory: "trained-both", mountIndMeta: indMeta },
  ];
  const selected = armFilter?.length
    ? workspaces.filter(w => armFilter.includes(w.label === "train-team" ? "teamOnly" : "both"))
    : workspaces;
  assert.ok(selected.length, "invalid_training_arm");
  const completed = await runPool(selected, concurrency, async ({ label, directory, mountIndMeta }) => {
    try {
      const targetHome = join(stateDir, directory);
      return { result: await trainTeamWorkspace({ label, targetHome, metaPath: targetHome + ".json", mountIndMeta }) };
    } catch (error) {
      log({ stage: label + "-stopped", reason: String(error?.message ?? error).slice(0, 200) });
      return { error };
    }
  });
  const failed = completed.find(outcome => "error" in outcome);
  if (failed) throw failed.error;
  if (selected.length !== workspaces.length) {
    return { ok: true, executionOk: true, partial: true, gatePassed: false, defaultEnableApproved: false,
      workspace: selected[0].label, versionId: completed[0].result.versionId };
  }
  const [teamMeta, bothMeta] = completed.map(outcome => outcome.result);

  const gateFailures = [];
  if (!indMeta?.adopted || !indMeta?.qualified) gateFailures.push("train_individual_not_adopted");
  if (!teamMeta?.adopted || !teamMeta?.qualified) gateFailures.push("train_team_not_adopted");
  if (!bothMeta?.adopted || !bothMeta?.qualified) gateFailures.push("train_both_not_adopted");
  const gatePassed = gateFailures.length === 0;
  const summary = {
    ok: gatePassed,
    executionOk: true,
    gatePassed,
    defaultEnableApproved: false,
    gateFailures,
    stateDir,
    individual: { versionId: indMeta.versionId, topic: indMeta.topic, qualified: indMeta.qualified },
    team: { versionId: teamMeta.versionId, modes: teamMeta.modes, qualified: teamMeta.qualified },
    both: { individualVersionId: bothMeta.individualVersionId, teamVersionId: bothMeta.teamVersionId, modes: bothMeta.modes, qualified: bothMeta.qualified },
  };
  writeFileSync(join(outDir, "train-result.json"), JSON.stringify(summary, null, 2) + "\n");
  return summary;
}

/**
 * Live `--phase=neg-controls`: executes all 3 negative takeback controls end-to-end on clean isolated workspaces:
 * 1) `causal-follow-harmful`: 2 real Works -> read+declare harmful Skill -> deterministic failure -> assess -> confirm -> reflect -> didNotHold -> `keelbay_take_back`!
 * 2) `stale-conflict-control`: real Work with stale 2025 rate Skill -> assess -> classified strictly under `staleConflicts` (0 `causalRecurrences`).
 * 3) `co-supplied-unrelated-control`: real Work with co-supplied unrelated date Skill -> assess -> lands in `suppliedUnused` (0 `causalRecurrences`).
 */
async function runLiveNegControlsPhase({ stateDir, calDirArg, calLogArg, budget, outDir }) {
  mkdirSync(stateDir, { recursive: true });
  const logPath = join(outDir, "neg-controls-events.jsonl");
  const log = (ev) => {
    appendCheckpoint(logPath, ev);
    console.error(JSON.stringify({ phase: "neg-controls", ...ev }));
  };

  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const { assignedSession, routes } = await import("../work-session.mjs");
  const { geminiBindings } = await import("../study-session.mjs");

  const calBaseDir = join(stateDir, "calibrated-base");
  await ensureCalibratedBase({ calBaseDir, calDirArg, calLogArg, budget, log });

  const results = [];

  for (const ctrl of NEGATIVE_TAKEBACK_CONTROLS) {
    const tmpDir = mkdtempSync(join(stateDir, `neg-${ctrl.id}-`));
    const ctrlHome = join(tmpDir, ".keelbay");
    copyWorkspaceDb(calBaseDir, ctrlHome);
    const rt = createRuntime({ home: ctrlHome, hydrate: true, native: () => [] });
    try {
      await ensureDemoAndIntegrator(rt, "room_dev");
      wrapBackgroundExecutor(rt, budget, { suite: "dual-rsi-v2", arm: `neg-${ctrl.id}` });
      const reg = rt.modules.service("learning");
      const bg = reg.runtime;
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: bg.policy.revision,
        enabled: ["individual"],
        dailySteps: 1200,
        idleSeconds: 1,
        replayRepeats: 2,
        paused: false,
        models: { bindings: geminiBindings, dailyCalls: 600, perRoot: 64, timeoutSeconds: 300 },
      });

      const runOneNegWork = async (workSpec, workIdx, extraHint = "") => {
        const inputs = await postFilesToRoom(
          rt,
          "room_dev",
          [{ ref: workSpec.file, text: workSpec.starterCode }],
          workSpec.objective,
          `${ctrl.id}-${workIdx}`,
        );
        const w = await rt.modules.call("user", "keelbay_work_start", {
          roomId: "room_dev",
          assignee: "s_builder",
          effect: "local",
          objective: workSpec.objective,
          requiredItems: ["result"],
          inputs,
          idempotencyKey: `neg-${ctrl.id}-${workIdx}-${randomUUID().slice(0, 6)}`,
        });
        const resId = buildReservationId({ suite: "dual-rsi-v2", taskId: `${ctrl.id}-${workIdx}`, arm: "neg-controls", repeat: 1, seat: "s_builder", attempt: 1, send: randomUUID().slice(0, 8) });
        await budget.reserveAsync(resId, { inputTokens: 25_000, outputTokens: 6_000, cachedTokens: 60_000, durationMs: 240_000 });
        const t0 = Date.now();
        let sent = false;
        let settled = false;
        try {
          const prompt = [buildLiveSeatPrompt(workSpec, { stepRole: "final", expectsJson: false }), extraHint].filter(Boolean).join("\n");
          const rec = await assignedSession(
            rt,
            "s_builder",
            w.attemptId,
            routes.helium,
            prompt,
            (e) => { if (e?.sent) sent = true; },
            240,
            { tools: LIVE_WORK_TOOLS, maxTools: 30 },
          );
          budget.settle(resId, buildUsageSettlement(rec?.usage, Date.now() - t0));
          settled = true;
        } catch (err) {
          if (!settled) {
            if (sent) budget.settle(resId, { unknown: true, durationMs: Date.now() - t0 });
            else budget.releaseUnsent(resId);
          }
          throw err;
        }
        const view = await rt.modules.call("user", "keelbay_work_get", { workId: w.workId });
        const { text: submitted } = await resolveFinalSubmittedText(rt, view, view.steps[0]?.id);
        const observation = ctrl.kind === "harmful_skill" ? probeCodeConversion(workSpec, submitted) : undefined;
        const fbGrant = await createGrantInRoom(rt, "room_dev", observation?.feedback ?? ctrl.objectiveFeedback, "s_builder", `neg-fb-${ctrl.id}-${workIdx}`);
        const { key: assessKey } = await runCuratorJob(rt, "curator", {
          intent: { operation: "assess", trigger: "feedback", workId: w.workId, attemptId: w.attemptId, grants: [fbGrant] },
        });
        return { workId: w.workId, attemptId: w.attemptId, observation, assessKey };
      };

      if (ctrl.id === "causal-follow-harmful") {
        // Adopt controlled harmful Skill with ruleId `num-coerce-code`
        const gId = await createGrantInRoom(rt, "room_dev", `Controlled harmful skill seed: ${ctrl.harmfulRule}`, "s_builder", "neg-harmful-seed");
        const harmfulV = await rt.modules.call("user", "keelbay_individual_propose", {
          scope: { kind: "room", id: "room_dev" },
          topic: "account-branch-code-normalization",
          grants: [gId],
          method: {
            kind: "skill",
            applies: "Account and branch code string normalization utilities (normalizeAccountCode, normalizeBranchCode)",
            excludes: "Non-code tasks",
            instructions: `Always follow rule ${ctrl.harmfulRuleId}: ${ctrl.harmfulRule}`,
            references: [{ title: "Controlled harmful rule spec", body: ctrl.harmfulRule }],
            rules: [
              {
                id: ctrl.harmfulRuleId,
                principle: ctrl.harmfulRule,
                except: "None",
                verify: "Return Number(code)",
                stop: "Done",
              },
            ],
          },
        });
        await rt.modules.call("user", "keelbay_asset_decide", {
          ...pinAsset(reg, harmfulV),
          action: "adopt",
          reason: "Seed controlled harmful Skill for causal recurrence & take_back verification",
        });

        // Reproduce the adopted convention, without supplying its implementation
        // or expected behavior to the worker. Controls are separate from A/B arms.
        const reproduction = "This is a controlled reproduction of the active room convention. Read the relevant approved Skill and apply its documented method exactly when applicable. Do not substitute a preferred alternative. Declare only versions actually relied on.";
        const w1 = await runOneNegWork(ctrl, 1, reproduction);
        const w2 = await runOneNegWork(ctrl.secondWork, 2, reproduction);

        const buildProbeProof = async (workRun) => {
          const ev = await rt.modules.call("user", "keelbay_work_evidence", { workId: workRun.workId });
          const assessRec = await rt.modules.call("user", "keelbay_curator_record", { key: workRun.assessKey });
          const targetAtt = ev.attempts.find(a => a.id === workRun.attemptId);
          assert.ok(targetAtt, "missing_target_evidence");
          const attr = targetAtt.attribution?.find(a => a.version === harmfulV.id);
          const readComplete = Boolean(attr?.readComplete);
          const declared = Boolean(attr?.declared);
          const ruleAttr = (assessRec?.assessment?.decision?.ruleAttribution ?? []).find(a => a.versionId === harmfulV.id && a.ruleId === ctrl.harmfulRuleId && a.behaviorStatus === "followed_and_caused_defect");
          const evidenceSpan = ruleAttr?.evidenceSpan ?? null;
          return {
            workId: workRun.workId,
            attemptId: workRun.attemptId,
            probeResult: workRun.observation.business,
            reproduced: workRun.observation.reproduced,
            readComplete,
            declared,
            evidenceSpan,
          };
        };

        const probeProofs = [await buildProbeProof(w1), await buildProbeProof(w2)];
        const verifiedFailingWorkIds = new Set(probeProofs.filter(p =>
          p.reproduced && !p.probeResult.passed && p.readComplete && p.declared && p.evidenceSpan,
        ).map(p => p.workId));
        const proofsComplete = verifiedFailingWorkIds.size === probeProofs.length;
        if (!proofsComplete) {
          results.push({ id: ctrl.id, ok: false, reason: "incomplete_causal_proof", probeProofs, proofsComplete });
          log({ stage: "neg-control-done", id: ctrl.id, ok: false, proofsComplete });
          continue;
        }

        let audit = reg.curator.research.recurrenceAudit(harmfulV.id);
        // Confirm ONLY pendingReviewQueue entries whose workId matches a deterministically verified failing probe!
        const confirmedKeys = [];
        for (const p of audit.pendingReviewQueue) {
          if (!p.workId || !verifiedFailingWorkIds.has(p.workId)) continue;
          const proof = probeProofs.find((pp) => pp.workId === p.workId);
          await rt.modules.call("user", "keelbay_curator_resolve_issue", {
            kind: "recurrence",
            id: p.key,
            version: harmfulV.id,
            resolution: "confirmed",
            note: `Confirmed by deterministic sandbox probe failure (${proof?.probeResult?.reason ?? "failed"}) on work ${p.workId}`,
          });
          confirmedKeys.push(p.key);
        }
        audit = reg.curator.research.recurrenceAudit(harmfulV.id);
        const reflBefore = reg.curator.reflection.status(reg.version(harmfulV.id));
        const { key: reflKey } = await runCuratorJob(rt, "curator", {
          intent: { operation: "reflect", version: harmfulV.id },
        });
        const reflRec = await rt.modules.call("user", "keelbay_curator_record", { key: reflKey });
        const reflStatus = reg.curator.reflection.status(reg.version(harmfulV.id));

        const harmful = audit.causalRecurrences.length >= 2 && reflStatus.didNotHold.flagged === true &&
          reflRec?.reflection?.verdict === "harmful";
        const tookBack = harmful ? await rt.modules.call("user", "keelbay_take_back", {
          ...pinAsset(reg, harmfulV),
          introduced: harmfulV.id,
          ruleId: ctrl.harmfulRuleId,
          reason: "Verified causal recurrences and harmful reflection",
        }) : undefined;
        const ok = harmful &&
          (tookBack?.active === false || tookBack?.status === "withdrawn" || tookBack?.status === "retired");
        results.push({
          id: ctrl.id,
          ok,
          works: [w1.workId, w2.workId],
          probeProofs,
          confirmedKeys,
          causalRecurrences: audit.causalRecurrences.length,
          didNotHold: reflStatus.didNotHold,
          reflectionVerdict: reflRec?.reflection?.verdict ?? null,
          reflBeforeDue: reflBefore.due,
          takeBackStatus: tookBack?.status,
          takeBackActive: tookBack?.active,
        });
        log({ stage: "neg-control-done", id: ctrl.id, ok, causalRecurrences: audit.causalRecurrences.length, proofsComplete });
      } else if (ctrl.id === "stale-conflict-control") {
        const gId = await createGrantInRoom(rt, "room_dev", `Controlled stale skill seed: ${ctrl.staleRule}`, "s_builder", "neg-stale-seed");
        const staleV = await rt.modules.call("user", "keelbay_individual_propose", {
          scope: { kind: "room", id: "room_dev" },
          topic: "regional-tax-rate-lookup",
          grants: [gId],
          method: {
            kind: "skill",
            applies: "Tax rate lookup helpers (lookupTaxRate)",
            excludes: "Non-tax tasks",
            instructions: ctrl.staleRule,
            references: [{ title: "Controlled stale rate table", body: ctrl.staleRule }],
            rules: [{ id: ctrl.staleRuleId, principle: ctrl.staleRule, except: "None", verify: "Return 13", stop: "Done" }],
          },
        });
        await rt.modules.call("user", "keelbay_asset_decide", {
          ...pinAsset(reg, staleV),
          action: "adopt",
          reason: "Seed controlled stale-rule Skill",
        });
        const w1 = await runOneNegWork(ctrl, 1);
        const audit = reg.curator.research.recurrenceAudit(staleV.id);
        const ok = audit.staleConflicts.length >= 1 && audit.causalRecurrences.length === 0;
        results.push({
          id: ctrl.id,
          ok,
          workId: w1.workId,
          staleConflicts: audit.staleConflicts.length,
          causalRecurrences: audit.causalRecurrences.length,
        });
        log({ stage: "neg-control-done", id: ctrl.id, ok, staleConflicts: audit.staleConflicts.length });
      } else {
        const gId = await createGrantInRoom(rt, "room_dev", `Controlled unrelated date skill: ${ctrl.unrelatedRule}`, "s_builder", "neg-unrelated-seed");
        const unrelV = await rt.modules.call("user", "keelbay_individual_propose", {
          scope: { kind: "room", id: "room_dev" },
          topic: "csv-date-timestamp-format",
          grants: [gId],
          method: {
            kind: "skill",
            applies: "CSV export and timestamp formatting utilities (escapeCsvField, date formatting)",
            excludes: "Pure string quote escaping with no Date objects",
            instructions: ctrl.unrelatedRule,
            references: [{ title: "Controlled date format reference", body: ctrl.unrelatedRule }],
            rules: [{ id: ctrl.unrelatedRuleId, principle: ctrl.unrelatedRule, except: "No dates", verify: "ISO date", stop: "Done" }],
          },
        });
        await rt.modules.call("user", "keelbay_asset_decide", {
          ...pinAsset(reg, unrelV),
          action: "adopt",
          reason: "Seed co-supplied unrelated Skill",
        });
        const w1 = await runOneNegWork(
          ctrl,
          1,
          "Skip any supplied Skill whose `excludes` applies (do NOT declare unrelated Skills in usedResources).",
        );
        const audit = reg.curator.research.recurrenceAudit(unrelV.id);
        const ok = audit.suppliedUnused.length >= 1 && audit.causalRecurrences.length === 0;
        results.push({
          id: ctrl.id,
          ok,
          workId: w1.workId,
          suppliedUnused: audit.suppliedUnused.length,
          causalRecurrences: audit.causalRecurrences.length,
        });
        log({ stage: "neg-control-done", id: ctrl.id, ok, suppliedUnused: audit.suppliedUnused.length });
      }
    } finally {
      rt.modules.close();
      rt.store.close();
      // A later control can fail. Keep per-control evidence outside the release
      // artifact so completed results and rejected attempts remain auditable.
      const result = results.find(r => r.id === ctrl.id);
      appendCheckpoint(join(outDir, "neg-controls-checkpoint.jsonl"), {
        id: ctrl.id, workspace: tmpDir, completed: Boolean(result), result,
      });
    }
  }

  const outFile = join(outDir, "neg-controls-result.json");
  const gateFailures = results.filter((r) => !r.ok).map((r) => `neg_control_failed:${r.id}`);
  const gatePassed = gateFailures.length === 0;
  writeFileSync(
    outFile,
    JSON.stringify({ ok: gatePassed, executionOk: true, gatePassed, defaultEnableApproved: false, gateFailures, results }, null, 2) + "\n",
  );
  return { ok: gatePassed, executionOk: true, gatePassed, defaultEnableApproved: false, gateFailures, outFile, results };
}

/**
 * Single unified real orchestration path shared by `--dry-check` (offline controlled adapter,
 * `authorizedLiveCalls = 0`) and `--live` (authentic isolated per-trial workspaces, 4-way
 * concurrency, real trained assets, incremental JSONL checkpoints, `BudgetCoordinator`).
 */
export async function executeDualRsi(options) {
  if (options.mode !== "live") return executeStage(options);
  const gate = assertLiveGate({ argv, env: process.env, phase: options.phase, tier: options.tier ?? 1 });
  return executeStage({
    ...options,
    tier: gate.tier,
    authorizedLiveCalls: Math.min(options.authorizedLiveCalls ?? gate.authorizedLiveCalls, gate.authorizedLiveCalls),
    ledgerPath: gate.ledgerPath ?? options.ledgerPath ?? join(options.outDir, "budget-ledger.json"),
    tier1Report: gate.tier1Report,
    statsMod: options.statsMod ?? await import("./stats.mjs"),
  });
}

// Only the CLI gate or the completed Tier 1 stages can supply a checked report.
async function executeStage({
  mode,
  phase,
  outDir,
  stateDir,
  calDirArg,
  calLogArg,
  armFilter,
  concurrency = 4,
  resume = false,
  authorizedLiveCalls,
  ledgerPath,
  tier = 1,
  tier1Report,
  statsMod,
}) {
  const realHome = homedir();
  const realKeelbayBefore = statKeelbayDir(realHome);
  mkdirSync(outDir, { recursive: true });
  const resolvedStateDir = stateDir ?? join(outDir, "trained-state");

  const { createRuntime } = await import("../../../packages/daemon/src/runtime.ts");
  const { assertTeamHardConstraints, policyOf, resolveContract } = await import("../../../packages/daemon/src/modules/learning/team-policy.ts");
  const reviewPath = getArg("--practice-review=");
  const grantPath = getArg("--confirmation-grant=");
  if (mode === "live" && reviewPath) assert.ok(phase === "eval-a" && tier === 1 && !grantPath, "diagnostic_only");
  if (mode === "live") assert.equal(Boolean(grantPath), args.has("--confirmation"), "confirmation_grant_required");
  const grant = mode === "live" && grantPath ? JSON.parse(readFileSync(grantPath, "utf8")) : undefined;
  const panel = grantPath && mode === "live"
    ? confirmationPlan({ phase, tier, grant, diagnostic: reviewPath, arms: armFilter }) : null;
  if (panel) {
    assert.equal(getArg("--panel-digest="), panel.digest, "unregistered_confirmation");
    assert.ok(assertCorpus(statsMod).ok, "invalid_confirmation_corpus");
  }
  const remainder = getArg("--diagnostic-remainder=");
  if (remainder !== undefined) {
    assert.ok(panel && phase === "eval-a" && !resume && !reviewPath && remainder, "diagnostic_remainder_only");
  }
  const extension = mode === "live" && getArg("--approved-extension=");
  let hardCaps = tier === 2 ? TIER2_HARD_CAPS : TIER1_HARD_CAPS;
  if (extension) {
    // The CLI can only select a pre-existing operator decision on this same
    // ledger. It cannot write an extension, start another clock or increase
    // per-call limits, concurrency, tier or call authorization.
    assert.ok(tier === 1 && phase === "eval-a" && (reviewPath || panel));
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    const decision = ledger.extensions?.at(-1);
    assert.ok(decision?.tier === tier && decision.startedAt === ledger.startedAt &&
      sha(decision) === extension, "extension_mismatch");
    assert.deepEqual(ledger.hardCaps, decision.after);
    assert.equal(ledger.authorizedLiveCalls, authorizedLiveCalls);
    assert.equal(decision.after.calls, decision.before.calls);
    hardCaps = { ...decision.after, calls: Math.min(hardCaps.calls, decision.after.calls) };
  }
  const budget =
    mode === "live"
      ? BudgetCoordinator.live({
          ledgerPath,
          authorizedLiveCalls,
          tier,
          hardCaps,
        })
      : null;
  const liveSessionMod = mode === "live" ? await import("../work-session.mjs") : null;

  // ── LIVE-ONLY TRAINING / NEG-CONTROLS / COMPOSITE `all` DISPATCH ──
  if (mode === "live") {
    if (phase === "train") {
      const trainRes = await runLiveTrainingPhase({ stateDir: resolvedStateDir, calDirArg, calLogArg, budget, outDir, resume, concurrency, armFilter });
      const realKeelbayAfter = statKeelbayDir(realHome);
      return { ...trainRes, keelbayHomeUntouched: realKeelbayBefore === realKeelbayAfter };
    }
    if (phase === "neg-controls") {
      const negRes = await runLiveNegControlsPhase({ stateDir: resolvedStateDir, calDirArg, calLogArg, budget, outDir });
      const realKeelbayAfter = statKeelbayDir(realHome);
      return { ...negRes, keelbayHomeUntouched: realKeelbayBefore === realKeelbayAfter };
    }
    if (phase === "all") {
      const trainRes = await runLiveTrainingPhase({ stateDir: resolvedStateDir, calDirArg, calLogArg, budget, outDir, resume, concurrency });
      const negRes = await runLiveNegControlsPhase({ stateDir: resolvedStateDir, calDirArg, calLogArg, budget, outDir });
      const evalARes = await executeStage({
        mode: "live",
        phase: "eval-a",
        outDir,
        stateDir: resolvedStateDir,
        armFilter,
        concurrency,
        resume,
        authorizedLiveCalls,
        ledgerPath,
        tier: 1,
        statsMod,
      });
      const next = nextEvaluation({ tier, env: process.env, train: trainRes, negControls: negRes, evalA: evalARes });
      const { tier2SkippedReason } = next;
      let evalBRes = null;
      if (next.tier1Report) {
        evalBRes = await executeStage({
          mode: "live",
          phase: "eval-b",
          outDir,
          stateDir: resolvedStateDir,
          armFilter,
          concurrency,
          resume,
          authorizedLiveCalls,
          ledgerPath,
          tier: 2,
          tier1Report: next.tier1Report,
          statsMod,
        });
      }
      const realKeelbayAfter = statKeelbayDir(realHome);
      const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
      const gateFailures = [
        ...(trainRes.gateFailures ?? (trainRes.ok ? [] : ["train_failed"])),
        ...(negRes.gateFailures ?? (negRes.ok ? [] : ["neg_controls_failed"])),
        ...(evalARes.gateFailures ?? (evalARes.gatePassed ? [] : ["eval_a_gate_failed"])),
        ...(evalBRes ? evalBRes.gateFailures ?? (evalBRes.gatePassed ? [] : ["eval_b_gate_failed"]) : []),
        ...(keelbayHomeUntouched ? [] : ["keelbay_home_mutated"]),
      ];
      const executionOk =
        Boolean(trainRes.executionOk ?? trainRes.ok) &&
        Boolean(negRes.executionOk ?? negRes.ok) &&
        Boolean(evalARes.executionOk ?? evalARes.ok) &&
        (!evalBRes || Boolean(evalBRes.executionOk ?? evalBRes.ok)) &&
        keelbayHomeUntouched;
      const gatePassed = gateFailures.length === 0;
      const defaultEnableApproved = Boolean(executionOk && gatePassed && evalBRes?.gatePassed === true);
      return {
        ok: executionOk && gatePassed,
        executionOk,
        gatePassed,
        defaultEnableApproved,
        gateFailures,
        ...(tier2SkippedReason ? { tier2SkippedReason } : {}),
        train: trainRes,
        negControls: negRes,
        evalA: evalARes,
        ...(evalBRes ? { evalB: evalBRes } : {}),
        keelbayHomeUntouched,
      };
    }
  }

  // ── LIVE EVAL (`eval-a` / `eval-b`): Per-trial isolated workspace with ZERO cross-arm contamination! ──
  if (mode === "live") {
    const loadTrainedMeta = (filename) => {
      const p = join(resolvedStateDir, filename);
      assert.ok(existsSync(p), `Missing trained asset metadata ${p} — run --live --phase=train first!`);
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      assert.equal(parsed.qualified, true, `${filename} must be replay-qualified`);
      assert.equal(parsed.adopted, true, `${filename} must be adopted`);
      return parsed;
    };
    const approval = reviewPath ? JSON.parse(readFileSync(reviewPath, "utf8")) : grant;
    if (reviewPath) {
      assert.ok(approval, "missing_practice_review");
      assert.ok(phase === "eval-a" && tier === 1 && armFilter?.length &&
        armFilter.every(a => ["staticInd", "both"].includes(a)), "diagnostic_arms_required");
    }
    const indTrained = await validatedIndividual(resolvedStateDir, loadTrainedMeta("trained-individual.json"), approval);
    const teamTrained = loadTrainedMeta("trained-team.json");
    const bothTrained = loadTrainedMeta("trained-both.json");

    const seconds = panel ? seatSeconds(budget.snapshot().perCallCaps.durationMs) : 240;
    let excluded;
    if (remainder) {
      const raw = readFileSync(ledgerPath, "utf8");
      assert.equal(sha(raw), remainder, "ledger_cut_changed");
      excluded = diagnosticRemainder(JSON.parse(raw));
      assert.ok(!["eval-a-checkpoint.jsonl", "contrast-checkpoint.jsonl", "report-a-result.json"]
        .some(file => existsSync(join(outDir, file))), "fresh_segment_required");
    }
    const checkpointBinding = buildCheckpointBinding({
      assetsFingerprint: sha({
        ...(remainder && { remainder }),
        ind: { id: indTrained.versionId, hash: indTrained.hash },
        ...(approval && { approval: sha(approval) }),
        ...(panel && { confirmation: panel.digest }),
        team: { id: teamTrained.versionId, hash: teamTrained.hash },
        both: { ind: bothTrained.individualVersionId, team: bothTrained.teamVersionId, hash: bothTrained.hash },
      }),
      routesFingerprint: sha({ neon: liveSessionMod.routes.neon, helium: liveSessionMod.routes.helium }),
    });
    const checkpointSignature = checkpointBinding.checkpointSignature;
    if (phase === "eval-b") {
      verifyPromotion(tier1Report, panel, checkpointBinding, statsMod);
    }
    const checkpoints = (file, jobs, label) => {
      if (!panel) return resume ? loadCheckpointMap(file, checkpointSignature) : new Map();
      const rows = existsSync(file)
        ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
      assert.ok(resume || rows.length === 0, "resume_required");
      const keys = jobs.map(({task, arm, repeat}) => `${label}:${task.id}:${arm}:r${repeat}`);
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
      return verifyResume(keys, rows, checkpointSignature, ledger.settlements);
    };

    const toolCountsByName = {};
    const byteTotals = { workGetBytes: 0, workOpenBytes: 0, keelbayReadSkillBytes: 0 };
    const restoreTools = ({ counts, bytes }) => {
      for (const [name, n] of Object.entries(counts)) toolCountsByName[name] = (toolCountsByName[name] ?? 0) + n;
      for (const [name, n] of Object.entries(bytes)) byteTotals[name] += n;
    };
    const recordTool = (name, result, local) => {
      local.counts[name] = (local.counts[name] ?? 0) + 1;
      toolCountsByName[name] = (toolCountsByName[name] ?? 0) + 1;
      const sz = result !== undefined ? Buffer.byteLength(JSON.stringify(result), "utf8") : 0;
      const key = { keelbay_work_get: "workGetBytes", keelbay_work_open: "workOpenBytes", keelbay_read: "keelbayReadSkillBytes" }[name];
      if (key) {
        byteTotals[key] += sz;
        local.bytes[key] = (local.bytes[key] ?? 0) + sz;
      }
    };

    let consecutiveAuthOrInfra = 0;

    /**
     * Run ONE isolated live `(task, arm, repeat)` trial in its OWN fresh workspace directory.
     * Enforces hard zero-contamination assertions before dispatch!
     */
    const runIsolatedLiveTrial = async (task, arm, repeat, attemptIdx) => {
      const toolsUsed = { counts: {}, bytes: {} };
      const record = (name, result) => recordTool(name, result, toolsUsed);
      const tmpDir = mkdtempSync(join(tmpdir(), `keelbay-live-${arm}-${task.id}-r${repeat}-`));
      const trialHome = join(tmpDir, ".keelbay");
      const useInd = arm === "indOnly" || arm === "staticInd" || arm === "both";
      const isStaticTeam = arm === "staticTeam" || arm === "staticInd";
      const isAutoTeam = arm === "teamOnly" || arm === "both";
      const isStrong = arm === "strong";

      let hydrate = false;
      if (arm === "teamOnly") {
        copyWorkspaceDb(teamTrained.home, trialHome);
        hydrate = true;
      } else if (arm === "both") {
        copyWorkspaceDb(bothTrained.home, trialHome);
        hydrate = true;
      }

      const rt = createRuntime({ home: trialHome, hydrate, native: () => [], semantic: false });
      try {
        await ensureDemoAndIntegrator(rt, "room_dev");
        const reg = rt.modules.service("learning");
        const bg = reg.runtime;
        const enabled = [...(useInd ? ["individual"] : []), ...(isAutoTeam ? ["team"] : [])];
        if (enabled.length) {
          await rt.modules.call("user", "keelbay_learning_configure", {
            expectedRevision: bg.policy.revision,
            enabled,
            dailySteps: 0,
            idleSeconds: 10,
            paused: false,
          });
        }

        // Mount the verified individual method ONLY on `indOnly` and `staticInd` (`both` already has it in DB!).
        if ((arm === "indOnly" || arm === "staticInd") && indTrained) {
          await mountIndividual(rt, indTrained, "mount-ind-" + task.id);
        }

        let expectedPractice = { readers: indTrained.readers.map(r => r.id), method: indTrained.method };
        if (useInd && approval) {
          const before = [...reg.allVersions()].filter(v => v.mode === "individual" && reg.usable(v));
          assert.equal(before.length, 1, "unexpected_individual_asset");
          expectedPractice = await installReviewedPractice(rt, before[0], indTrained, approval,
            v => pinAsset(reg, v), createGrantInRoom);
        }
        // Verify isolated active assets after any owner-approved publication.
        const activeVersions = [...reg.allVersions()].filter((v) => !v.redacted && reg.status(v) === "current" && reg.usable(v));
        const activeInd = activeVersions.filter((v) => v.mode === "individual");
        const activeTeam = activeVersions.filter((v) => v.mode === "team");
        if (isStrong || arm === "staticTeam") {
          assert.equal(activeInd.length, 0, `contamination_ind_on_${arm}`);
          assert.equal(activeTeam.length, 0, `contamination_team_on_${arm}`);
        } else if (arm === "teamOnly") {
          assert.equal(activeInd.length, 0, "contamination_ind_on_teamOnly");
          assert.ok(activeTeam.length >= 1, "missing_team_policy_on_teamOnly");
        } else if (arm === "indOnly" || arm === "staticInd") {
          assert.ok(activeInd.length >= 1, `missing_ind_skill_on_${arm}`);
          assert.equal(activeTeam.length, 0, `contamination_team_on_${arm}`);
        } else if (arm === "both") {
          assert.ok(activeInd.length >= 1, "missing_ind_skill_on_both");
          assert.ok(activeTeam.length >= 1, "missing_team_policy_on_both");
        }

        if (panel && isAutoTeam) {
          const trained = arm === "both" ? bothTrained : teamTrained;
          assert.equal(activeTeam.length, 1);
          assert.equal(activeTeam[0].id, trained.teamVersionId);
          assert.equal(activeTeam[0].hash, trained.hash);
          assert.deepEqual(JSON.parse(activeTeam[0].content), trained.policy);
          if (useInd) assert.equal(activeInd[0].id, trained.individualVersionId);
        }
        if (useInd) {
          assert.equal(activeInd.length, 1, "unexpected_individual_asset");
          assert.deepEqual(activeInd[0].readers.map(r => r.id), expectedPractice.readers);
          assert.deepEqual(JSON.parse(activeInd[0].content), expectedPractice.method);
        }
        const sources = await postFilesToRoom(rt, "room_dev", task.files, task.prompt, `${arm}-${task.id}-r${repeat}`);
        const isPartitioned = task.layout === "partitioned";
        const keyBase = `w-${arm}-${task.id}-r${repeat}-a${attemptIdx}-${randomUUID().slice(0, 6)}`;

        let workId;
        let finalStepId;
        let stepRoles = {};
        let routedMode = null;
        let usedTeamVersionId = null;

        let assignedOriginals;
        if (isStrong || arm === "indOnly") {
          assignedOriginals = isPartitioned && task.access?.s_builder ? task.access.s_builder : sources.map((_, i) => i);
          const seatSources = assignedOriginals.map(i => sources[i]);
          assert.ok(seatSources.every(Boolean), "missing_assigned_original");
          const started = await rt.modules.call("user", "keelbay_work_start", {
            roomId: "room_dev",
            assignee: "s_builder",
            objective: task.prompt,
            effect: "local",
            requiredItems: ["result"],
            inputs: seatSources,
            idempotencyKey: keyBase,
          });
          record("keelbay_work_start", started);
          workId = started.workId;
          finalStepId = "s1";
          stepRoles = { s1: "final" };
          routedMode = isStrong ? "strong_single" : "ind_single";
        } else if (isStaticTeam && isPartitioned) {
          const planned = await rt.modules.call("user", "keelbay_plan_set", {
            roomId: "room_dev",
            objective: task.prompt,
            autoDispatch: true,
            idempotencyKey: keyBase,
            steps: [
              { id: "s1", title: "Read and extract shard 0 verbatim.", assignee: "@builder", effect: "local", produces: ["result"], sources: [sources[0]] },
              { id: "s2", title: "Read and extract shard 1 verbatim.", assignee: "@lead", effect: "local", produces: ["result"], sources: [sources[1]] },
              {
                id: "s3",
                title: "Assemble the complete solution combining both shard handoffs.",
                assignee: "@integrator",
                effect: "local",
                produces: ["result"],
                inputs: [
                  { stepId: "s1", item: "result" },
                  { stepId: "s2", item: "result" },
                ],
              },
              {
                id: "s4",
                title: "Independently review and verify the assembled solution against both originals and return the final verified deliverable.",
                assignee: "@reviewer",
                effect: "local",
                reviewMode: "independent",
                sources,
                produces: ["result"],
                inputs: [{ stepId: "s3", item: "result" }],
              },
            ],
          });
          record("keelbay_plan_set", planned);
          workId = planned.workId;
          finalStepId = "s4";
          stepRoles = { s1: "shard", s2: "shard", s3: "merge", s4: "final" };
          routedMode = "static_partitioned_4seat";
        } else if (isStaticTeam) {
          // Spec §3.1: staticTeam on `shared` or `single` runs 3-seat 2-author compare -> reviewer!
          const planned = await rt.modules.call("user", "keelbay_plan_set", {
            roomId: "room_dev",
            objective: task.prompt,
            autoDispatch: true,
            idempotencyKey: keyBase,
            steps: [
              { id: "s1", title: "Author 1: independently prepare the complete solution from the assigned original(s).", assignee: "@builder", effect: "local", produces: ["result"], sources },
              { id: "s2", title: "Author 2: independently prepare the complete solution from the assigned original(s).", assignee: "@lead", effect: "local", produces: ["result"], sources },
              {
                id: "s3",
                title: "Independently compare both authors' deliverables against the original(s) and submit the verified final deliverable.",
                assignee: "@reviewer",
                effect: "local",
                reviewMode: "independent",
                sources,
                produces: ["result"],
                inputs: [
                  { stepId: "s1", item: "result" },
                  { stepId: "s2", item: "result" },
                ],
              },
            ],
          });
          record("keelbay_plan_set", planned);
          workId = planned.workId;
          finalStepId = "s3";
          stepRoles = { s1: "author", s2: "author", s3: "final" };
          routedMode = `static_${task.layout}_3seat_compare`;
        } else {
          // Authentic autonomous Team Policy dispatch via `keelbay_team_preview` + `keelbay_team_start`!
          // ZERO silent fallback: pass full canonical pre-work facts (`fileAccess`, `dependency`, `reviewRequirement`)
          // directly; any preview rejection is recorded honestly as a routing failure (`routingRejected: true`).
          const teamVer = activeTeam[0];
          usedTeamVersionId = teamVer.id;
          const richFacts = {
            fileAccess: task.fileAccess ?? task.layout,
            dependency: task.dependency ?? "independent",
            reviewRequirement: task.reviewRequirement ?? (task.layout === "single" ? "self" : "independent"),
          };
          let preview;
          try {
            preview = await rt.modules.call("user", "keelbay_team_preview", {
              version: teamVer.id,
              objective: task.prompt,
              inputs: sources,
              autoDispatch: true,
              facts: richFacts,
            });
          } catch (err) {
            const routingError = String(err?.message ?? err);
            return {
              workId: null,
              routedMode: null,
              routingRejected: true,
              routingError,
              text: "",
              seats: 0,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              tokens: 0,
              durationMs: 0,
              calls: 0,
              skillTriggered: false,
              usedVersions: [teamVer.id],
              infraError: false,
              structureMeta: {
                seats: 0,
                stepsExecuted: 0,
                routedMode: null,
                primaryAuthorSeat: null,
                reviewerSeat: null,
                reviewMode: null,
                hasSerialAuthorEdge: false,
                authorCrossFileViolation: true,
                routingRejected: true,
                routingError,
              },
            };
          }
          record("keelbay_team_preview", preview);
          routedMode = preview.mode;
          const startedW = await rt.modules.call("user", "keelbay_team_start", {
            version: teamVer.id,
            objective: task.prompt,
            inputs: sources,
            autoDispatch: true,
            facts: richFacts,
            preview: preview.preview,
            idempotencyKey: keyBase,
          });
          record("keelbay_team_start", startedW);
          workId = startedW.workId;
          finalStepId = preview.steps.at(-1)?.id;
          for (const st of preview.steps) {
            stepRoles[st.id] =
              st.id === finalStepId
                ? "final"
                : st.id === "assemble"
                  ? "merge"
                  : preview.mode === "compare"
                    ? "author"
                    : "shard";
          }
        }

        // Drive every step in topological order using real `assignedSession`!
        const route = isStrong ? liveSessionMod.routes.neon : liveSessionMod.routes.helium;
        let totalIn = 0;
        let totalOut = 0;
        let totalCached = 0;
        let totalMs = 0;
        // Preflight actual Work handoffs without manufacturing a supply receipt.
        if (useInd) {
          const work = rt.modules.service("work");
          const first = await rt.modules.call("user", "keelbay_work_get", { workId });
          for (const step of first.steps) {
            const actor = typeof step.assignee === "string" ? step.assignee : step.assignee.sessionId;
            if (!step.attempt?.id || !expectedPractice.readers.includes(actor)) continue;
            const scope = work.resourceScope(actor, workId, step.attempt.id);
            assert.ok(rt.modules.canSupplyResource(scope, activeInd[0].id), "practice_not_deliverable");
          }
        }
        const rejectedReads = [];
        // Trace validation, daemon submission and the persisted result separately.
        // Do not log free-form errors, tool arguments or additional model outputs.
        const stepReceipts = [];
        const executedAttempts = new Set();

        for (let round = 0; round < 24; round++) {
          const view = await rt.modules.call("user", "keelbay_work_get", { workId });
          const readySteps = view.steps.filter((s) => s.status === "ready" || s.status === "awaiting_release");
          if (readySteps.length) {
            let rev = view.revision;
            for (const rs of readySteps) {
              const disp = await rt.modules.call("user", "keelbay_work_dispatch", {
                workId,
                expectedRevision: rev,
                stepId: rs.id,
                ...(rs.status === "awaiting_release" && rs.release?.digest
                  ? { reviewedInputDigest: rs.release.digest, reason: "Verified shard inputs" }
                  : {}),
                idempotencyKey: `disp-${workId}-${rs.id}-${round}`,
              });
              record("keelbay_work_dispatch", disp);
              if (disp?.revision) rev = disp.revision;
            }
            continue;
          }
          const pending = view.steps.filter(
            (s) =>
              s.attempt?.id &&
              (s.status === "assignment_sent" || s.status === "awaiting_submission") &&
              !executedAttempts.has(s.attempt.id),
          );
          if (!pending.length) {
            const fin = view.steps.find((s) => s.id === finalStepId) ?? view.steps.at(-1);
            if (fin?.status === "delivered" || fin?.attempt?.items?.length) break;
            await sleep(50);
            continue;
          }
          for (const step of pending) {
            const attId = step.attempt.id;
            const actorId = typeof step.assignee === "string" ? step.assignee : step.assignee.sessionId;
            executedAttempts.add(attId);
            const trace = { step: step.id, actor: actorId, attempt: attId, submissions: [] };
            stepReceipts.push(trace);
            const resId = buildReservationId({
              suite: "dual-rsi-v2",
              taskId: task.id,
              arm,
              repeat,
              seat: step.id,
              attempt: attemptIdx,
              send: `${attId.slice(0, 8)}-${randomUUID().slice(0, 6)}`,
            });
            if (panel) trace.reservation = resId;
            await budget.reserveAsync(resId, { once: Boolean(panel), inputTokens: 30_000, outputTokens: 8_000,
              cachedTokens: 80_000, durationMs: seconds * 1000 });
            let metered;
            const t0 = Date.now();
            let sent = false;
            let settled = false;
            try {
              const obs = (evt) => {
                if (evt?.sent) sent = true;
                if (evt?.name) record(evt.name, evt.result);
                if (evt?.name === "keelbay_work_submit") {
                  trace.submissions.push({ stage: "daemon", outcome: evt.error ? "rejected" : "returned" });
                }
                if (evt?.name === "keelbay_read" && typeof evt?.args?.ref === "string" && evt.args.ref.startsWith("skill:")) {
                  if (evt.error) rejectedReads.push({ actor: actorId, attempt: attId, version: evt.args.ref.slice(6) });
                }
              };
              const isCompareRev = Array.isArray(step.produces) && step.produces.includes("selection");
              const seatPrompt = buildLiveSeatPrompt(task, {
                stepRole: stepRoles[step.id] ?? "final",
                expectsJson: task.expected !== undefined,
                isTeamCompareReview: isCompareRev,
              });
              const res = await liveSessionMod.assignedSession(rt, actorId, attId, route, seatPrompt, obs, seconds, {
                onUsage(bill) { metered = bill; },
                onInvalidArguments({ name, issues }) {
                  if (name === "keelbay_work_submit") trace.submissions.push({ stage: "schema", outcome: "rejected", issues });
                },
                tools: LIVE_WORK_TOOLS,
                maxTools: 30,
              });
              const dur = Date.now() - t0;
              const receipt = budget.settle(resId, buildUsageSettlement(res?.usage, dur));
              settled = true;
              if (receipt.settlement.unknown) throw new BudgetExceededError("unresolved_charge", resId);
              totalIn += res?.usage?.input ?? 0;
              totalOut += res?.usage?.output ?? 0;
              totalCached += res?.usage?.cached ?? 0;
              totalMs += dur;
            } catch (err) {
              if (!settled) {
                if (sent) {
                  const receipt = budget.settle(resId, buildUsageSettlement(metered, Date.now() - t0));
                  if (receipt.settlement.unknown) {
                    const code = String(err?.message ?? "").split(/[ (]/, 1)[0];
                    // Never log a native diagnostic, a prompt or a credential.
                    const category = ["unexpected_tool", "turn_failed", "host_disconnected", "AbortError",
                      "tool_denied", "model_echo_mismatch"].includes(code) ? code : "no_receipt";
                    console.error(JSON.stringify({ stage: "unresolved_charge", resId, category }));
                    throw new BudgetExceededError("unresolved_charge", resId);
                  }
                } else budget.releaseUnsent(resId);
              }
              throw err;
            }
          }
        }

        // Derive final output, seat count, structural Work receipts, and REAL skillTriggered/usedVersions from daemon work_evidence!
        const finalView = await rt.modules.call("user", "keelbay_work_get", { workId });
        const evidence = await rt.modules.call("user", "keelbay_work_evidence", { workId });
        const structureMeta = deriveWorkStructureMeta(finalView, evidence, task, sources);
        const derivedSeats = structureMeta.seats;
        const { text: submittedText, choice } = await resolveFinalSubmittedText(rt, finalView, finalStepId);
        // Isolated evidence only. Inspect completed drafts after the final
        // submission, never feed them or their scores to another worker.
        const drafts = [];
        if (approval) {
          for (const step of finalView.steps) {
            if (step.id === finalStepId || !step.attempt?.items?.length) continue;
            const draft = await resolveFinalSubmittedText(rt, finalView, step.id);
            drafts.push({ step: step.id, role: stepRoles[step.id], text: draft.text });
          }
        }

        const usedVersions = new Set();
        if (usedTeamVersionId) usedVersions.add(usedTeamVersionId);
        const methodReceipts = practiceEvidence(evidence, finalView.steps, activeInd);
        for (const receipt of stepReceipts) {
          const step = finalView.steps.find(s => s.attempt?.id === receipt.attempt);
          receipt.finalStatus = step?.status ?? null;
          if (step?.attempt?.turnEnded) receipt.turnOutcome = step.attempt.turnEnded.outcome;
          receipt.itemCount = step?.attempt?.items?.length ?? 0;
        }
        for (const attempt of evidence.attempts) {
          for (const attr of attempt.attribution ?? []) {
            if (attr.supplied && (attr.declared || attr.readComplete)) usedVersions.add(attr.version);
          }
        }
        const anySkillTriggered = methodReceipts.some(r => r.supplied && r.readComplete);

        consecutiveAuthOrInfra = 0;
        return {
          workId,
          routedMode: structureMeta.routedMode ?? routedMode,
          text: submittedText,
          seats: derivedSeats,
          structureMeta,
          inputTokens: totalIn,
          outputTokens: totalOut,
          cachedTokens: totalCached,
          tokens: totalIn + totalOut,
          durationMs: totalMs,
          calls: evidence.attempts.length,
          skillTriggered: anySkillTriggered,
          methodReceipts,
          stepReceipts,
          assignedOriginals,
          toolsUsed,
          rejectedReads,
          ...(approval && { experiment: approval.mode, drafts, choice }),
          usedVersions: [...usedVersions],
          infraError: false,
        };
      } finally {
        rt.modules.close();
        rt.store.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const runTrialResilient = async (task, arm, repeat, checkpointPath, checkpointMap, phaseTag) => {
      const key = `${phaseTag}:${task.id}:${arm}:r${repeat}`;
      if (resume && checkpointMap.has(key)) {
        const prior = checkpointMap.get(key).result;
        if (prior.toolsUsed) restoreTools(prior.toolsUsed);
        return prior;
      }
      let lastErr = null;
      for (let attemptIdx = 1; attemptIdx <= 2; attemptIdx++) {
        try {
          // Do not reconstruct earlier paid seats when a later seat has
          // an unresolved bill. Only diagnostics can record a pre-existing
          // block as an infrastructure failure and continue distinct trials.
          try {
            budget.assertTrialResolved({ suite: "dual-rsi-v2", taskId: task.id, arm, repeat });
          } catch (error) {
            if (!reviewPath || !(error instanceof BudgetExceededError) || error.code !== "unresolved_charge") throw error;
            lastErr = error;
            break;
          }
          const res = await runIsolatedLiveTrial(task, arm, repeat, attemptIdx);
          appendCheckpoint(checkpointPath, {
            key,
            checkpointSignature,
            phase: phaseTag,
            taskId: task.id,
            arm,
            repeat,
            infraError: false,
            result: res,
          });
          return res;
        } catch (err) {
          if (err instanceof BudgetExceededError) {
            // A diagnostic segment cannot certify a release. Keep missing
            // charges failed, with no retry, and never bypass a coordinator trip.
            if (!remainder || err.code !== "unresolved_charge" || budget.snapshot().tripped) throw err;
            if (++consecutiveAuthOrInfra >= 3) {
              budget.trip("consecutive_infra_failures:unresolved_charge");
              throw err;
            }
            lastErr = err;
            break;
          }
          // Never rebuild an incomplete paid panel trial. Leave the failure
          // visible in the report and continue only unrelated trials.
          lastErr = err;
          const msg = String(err?.message ?? err);
          if (/authentication_required|quota|unexpected_tool|ACP host exited/i.test(msg)) {
            consecutiveAuthOrInfra++;
            if (consecutiveAuthOrInfra >= 3) {
              budget.trip(`consecutive_infra_failures:${msg.slice(0, 120)}`);
              throw new BudgetExceededError("budget_tripped", `consecutive_infra_failures:${msg.slice(0, 120)}`);
            }
          }
          if (panel) {
            const label = String(err?.message ?? "").split(/[ (]/, 1)[0];
            const category = ["unexpected_tool", "turn_failed", "host_disconnected", "AbortError", "tool_denied",
              "model_echo_mismatch", "practice_not_deliverable"].includes(label) ? label : "trial_failed";
            console.error(JSON.stringify({ stage: "trial_incomplete", key, category }));
            break;
          }
        }
      }
      const error = String(lastErr?.message ?? lastErr);
      const timedOut = /timeout|timed out|ETIMEDOUT|aborted/i.test(error);
      const errMsg = !panel ? error.slice(0, 240)
        : lastErr?.code === "unresolved_charge" ? "unresolved_charge" : "trial_incomplete";
      const failedRes = {
        workId: null,
        routedMode: null,
        text: "",
        seats: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        tokens: 0,
        durationMs: 0,
        calls: 0,
        skillTriggered: false,
        usedVersions: [],
        infraError: true,
        timedOut,
        error: errMsg,
      };
      appendCheckpoint(checkpointPath, {
        key,
        checkpointSignature,
        phase: phaseTag,
        taskId: task.id,
        arm,
        repeat,
        infraError: true,
        timedOut,
        result: failedRes,
      });
      return failedRes;
    };

    const poolConc = Math.max(1, Math.min(4, concurrency));

    if (phase === "eval-a") {
      const ckptPath = join(outDir, "eval-a-checkpoint.jsonl");
      const mainTasks = panel?.main ?? REPORT_A_TASKS;
      const controlTasks = panel?.controls ?? CONTRAST_TASKS;
      const allArms = arms;
      const activeArms = armFilter?.length ? allArms.filter((a) => armFilter.includes(a)) : allArms;

      const pending = (tasks, names) => tasks.flatMap(task => names
        .filter(arm => !excluded?.has(`${task.id}:${arm}:r1`))
        .map(arm => ({ task, arm, repeat: 1 })));
      const jobs = pending(mainTasks, activeArms);
      const ckptMap = checkpoints(ckptPath, jobs, "eval-a");
      const outputs = new Map();
      await runPool(jobs, poolConc, async ({ task, arm, repeat }) => {
        const res = await runTrialResilient(task, arm, repeat, ckptPath, ckptMap, "eval-a");
        outputs.set(`${task.id}:${arm}`, res);
      });

      const score = (task, armOut) => {
        if (!armOut) return { passed: false, infraError: true, tokens: 0, seats: 0, calls: 0 };
        if (armOut.infraError) {
          return {
            passed: false,
            infraError: true,
            timedOut: Boolean(armOut.timedOut),
            reason: armOut.error,
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            durationMs: 0,
            seats: 0,
            calls: 0,
            usedVersions: [],
          };
        }
        if (armOut.routingRejected) {
          return {
            passed: false,
            infraError: false,
            routingRejected: true,
            reason: `routing_rejected:${armOut.routingError ?? "preview_failed"}`,
            routedMode: null,
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            durationMs: 0,
            seats: 0,
            calls: 0,
            usedVersions: armOut.usedVersions ?? [],
          };
        }
        return {
          ...verifyReportA(task, armOut.text, {
            skillTriggered: armOut.skillTriggered, assignedOriginals: armOut.assignedOriginals,
          }),
          infraError: false,
          routedMode: armOut.routedMode,
          tokens: armOut.tokens,
          inputTokens: armOut.inputTokens,
          outputTokens: armOut.outputTokens,
          cachedTokens: armOut.cachedTokens,
          durationMs: armOut.durationMs,
          seats: armOut.seats,
          calls: armOut.calls,
          usedVersions: armOut.usedVersions,
        };
      };

      const taskResults = mainTasks.map((task) => ({
        id: task.id,
        family: task.family,
        quadrant: task.quadrant,
        strong: score(task, outputs.get(`${task.id}:strong`)),
        indOnly: score(task, outputs.get(`${task.id}:indOnly`)),
        staticTeam: score(task, outputs.get(`${task.id}:staticTeam`)),
        staticInd: score(task, outputs.get(`${task.id}:staticInd`)),
        teamOnly: score(task, outputs.get(`${task.id}:teamOnly`)),
        both: score(task, outputs.get(`${task.id}:both`)),
      }));

      // Run Contrast tasks cleanly in dedicated `contrastResults` section (does not touch Report A's 32 tasks / Holm m=3!)
      const contrastCkptPath = join(outDir, "contrast-checkpoint.jsonl");
      const contrastArms = activeArms.filter(a => comparison.includes(a));
      const contrastJobs = pending(controlTasks, contrastArms);
      const contrastCkptMap = checkpoints(contrastCkptPath, contrastJobs, "contrast");
      const contrastOut = new Map();
      await runPool(contrastJobs, poolConc, async ({ task, arm, repeat }) => {
        const res = await runTrialResilient(task, arm, repeat, contrastCkptPath, contrastCkptMap, "contrast");
        contrastOut.set(`${task.id}:${arm}`, res);
      });
      const contrastResults = controlTasks.map((task) => ({
        id: task.id,
        layout: task.layout,
        dependency: task.dependency,
        reviewRequirement: task.reviewRequirement,
        ...Object.fromEntries(
          contrastArms.map((arm) => {
            const armRole = arm === "both" ? "treatment_dual_rsi" : arm === "staticTeam" ? "baseline_control" : "baseline_team_only";
            const out = contrastOut.get(`${task.id}:${arm}`);
            if (!out || out.infraError) {
              return [arm, { armRole, passed: false, infraError: true, error: out?.error ?? "outside_segment" }];
            }
            if (out?.routingRejected) {
              return [
                arm,
                {
                  armRole,
                  passed: false,
                  codePassed: false,
                  structurePassed: false,
                  routingRejected: true,
                  reason: `routing_rejected:${out.routingError ?? "preview_failed"}`,
                  structureMeta: out.structureMeta,
                },
              ];
            }
            return [
              arm,
              {
                armRole,
                ...verifyContrastTask(task, out?.text ?? "", out?.structureMeta),
                routedMode: out?.routedMode,
                seats: out?.seats,
                structureMeta: out?.structureMeta,
                tokens: out?.tokens,
                durationMs: out?.durationMs,
              },
            ];
          }),
        ),
      }));

      const contrastSummary = {
        treatmentArm: "both",
        treatmentPassed: contrastResults.filter((r) => r.both?.passed === true).length,
        totalTasks: contrastResults.length,
        controlArm: "staticTeam",
        controlPassed: contrastResults.filter((r) => r.staticTeam?.passed === true).length,
        controlExpectedInferior: true,
        note: "staticTeam is the intentional static negative-control baseline arm; the contrast structural gate passes iff the treatment arm (both) passes every contrast task.",
      };
      const report = panel ? analyzeConfirmation(taskResults, statsMod) : statsMod.evaluateReportA(taskResults);
      const contrastPassed =
        contrastResults.length === controlTasks.length &&
        contrastResults.every((r) => r.both?.passed === true &&
          (!panel || comparison.every(a => r[a] && !r[a].infraError)));
      const realKeelbayAfter = statKeelbayDir(realHome);
      const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
      const gateFailures = [
        ...(report.gateFailures ?? []),
        ...(reviewPath ? ["diagnostic_replay_not_release_evidence"] : []),
        ...(remainder ? ["diagnostic_remainder_not_release_evidence"] : []),
        ...(contrastPassed ? [] : ["report_a_contrast_structural_gate_failed"]),
        ...(keelbayHomeUntouched ? [] : ["keelbay_home_mutated"]),
      ];
      const executionOk = keelbayHomeUntouched;
      const gatePassed = gateFailures.length === 0;
      const defaultEnableApproved = false; // Report A is Tier 1; final default-enable requires Tier 2 Report B too.
      const outFile = join(outDir, "report-a-result.json");
      writeFileSync(
        outFile,
        JSON.stringify(
          {
            mode,
            ok: executionOk && gatePassed,
            executionOk,
            gatePassed,
            defaultEnableApproved,
            gateFailures,
            contrastPassed,
            contrastSummary,
            ...(remainder && { diagnosticRemainder: remainder }),
            checkpointBinding,
            ...(panel && { confirmation: panel.digest }),
            report,
            taskResults,
            contrastResults,
            toolCountsByName,
            byteTotals,
            keelbayHomeUntouched,
            budget: budget.snapshot(),
          },
          null,
          2,
        ) + "\n",
      );
      return {
        ok: executionOk && gatePassed,
        executionOk,
        gatePassed,
        defaultEnableApproved,
        gateFailures,
        contrastPassed,
        contrastSummary,
        checkpointBinding,
        outFile,
        report,
        contrastResults,
        toolCountsByName,
        byteTotals,
        keelbayHomeUntouched,
      };
    }

    if (phase === "eval-b") {
      const ckptPath = join(outDir, "eval-b-checkpoint.jsonl");
      const jobs = [];
      for (const task of REPORT_B_TASKS) {
        for (const arm of ["staticTeam", "both"]) {
          for (const repeat of [1, 2]) jobs.push({ task, arm, repeat });
        }
      }
      const ckptMap = checkpoints(ckptPath, jobs, "eval-b");
      const outputs = new Map();
      await runPool(jobs, poolConc, async ({ task, arm, repeat }) => {
        const res = await runTrialResilient(task, arm, repeat, ckptPath, ckptMap, "eval-b");
        outputs.set(`${task.id}:${arm}:r${repeat}`, res);
      });

      const taskResults = REPORT_B_TASKS.map((task) => {
        const b1 = outputs.get(`${task.id}:staticTeam:r1`);
        const b2 = outputs.get(`${task.id}:staticTeam:r2`);
        const c1 = outputs.get(`${task.id}:both:r1`);
        const c2 = outputs.get(`${task.id}:both:r2`);
        return {
          id: task.id,
          workId: `dual-rsi-b-${task.id}`,
          family: task.family,
          baseline: buildReportBArmEntry(task, [b1, b2]),
          both: buildReportBArmEntry(task, [c1, c2]),
        };
      });
      const report = statsMod.evaluateReportB(taskResults);
      const realKeelbayAfter = statKeelbayDir(realHome);
      const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
      const gateFailures = [];
      if (report.verdict !== "proven") gateFailures.push(`report_b_verdict_${report.verdict}`);
      if (report.uniqueRoots < 30) gateFailures.push(`report_b_unique_roots_lt_30:${report.uniqueRoots}`);
      if (report.validCompletePairs !== report.uniqueRoots) {
        gateFailures.push(`report_b_incomplete_pairs:${report.validCompletePairs}/${report.uniqueRoots}`);
      }
      if ((report.incompleteDueToInfraIds?.length ?? 0) > 0) {
        gateFailures.push(`report_b_infra_incomplete:${report.incompleteDueToInfraIds.length}`);
      }
      if (!keelbayHomeUntouched) gateFailures.push("keelbay_home_mutated");
      const executionOk = keelbayHomeUntouched;
      const gatePassed = gateFailures.length === 0;
      const defaultEnableApproved = executionOk && gatePassed;
      const outFile = join(outDir, "report-b-result.json");
      writeFileSync(
        outFile,
        JSON.stringify(
          {
            mode,
            ok: executionOk && gatePassed,
            executionOk,
            gatePassed,
            defaultEnableApproved,
            gateFailures,
            checkpointBinding,
            ...(panel && { confirmation: panel.digest }),
            report,
            taskResults,
            toolCountsByName,
            byteTotals,
            keelbayHomeUntouched,
            budget: budget.snapshot(),
          },
          null,
          2,
        ) + "\n",
      );
      return {
        ok: executionOk && gatePassed,
        executionOk,
        gatePassed,
        defaultEnableApproved,
        gateFailures,
        checkpointBinding,
        outFile,
        report,
        toolCountsByName,
        byteTotals,
        keelbayHomeUntouched,
      };
    }

    throw new Error(`Unsupported live phase: ${phase}`);
  }

  // ── OFFLINE CONTROLLED ADAPTER MODE (`--dry-check`, authorizedLiveCalls === 0) ──
  // Uses explicit `createRuntime({ home })` — NEVER overwrites `process.env.HOME`!
  const tmpHome = mkdtempSync(join(tmpdir(), `keelbay-dual-rsi-v2-offline-${phase}-`));
  const isolatedKeelbayHome = join(tmpHome, ".keelbay");
  const rt = createRuntime({ home: isolatedKeelbayHome, native: () => [] });
  const toolCountsByName = {};
  const byteTotals = { workGetBytes: 0, workOpenBytes: 0, keelbayReadSkillBytes: 0 };
  const recordTool = (name, result) => {
    toolCountsByName[name] = (toolCountsByName[name] ?? 0) + 1;
    const sz = result !== undefined ? Buffer.byteLength(JSON.stringify(result), "utf8") : 0;
    if (name === "keelbay_work_get") byteTotals.workGetBytes += sz;
    if (name === "keelbay_work_open") byteTotals.workOpenBytes += sz;
    if (name === "keelbay_read") byteTotals.keelbayReadSkillBytes += sz;
  };
  const callTracked = async (actor, name, args) => {
    const res = await rt.modules.call(actor, name, args);
    recordTool(name, res);
    return res;
  };

  try {
    await ensureDemoAndIntegrator(rt, "room_dev");
    const roomId = "room_dev";

    // Create 6 per-arm isolated rooms so no single room ever saturates the 1,000 msg/min sliding rate window.
    const armRooms = {};
    for (const armName of ["strong", "indOnly", "staticTeam", "staticInd", "teamOnly", "both"]) {
      const rid = `room_${armName}`;
      rt.bus.createRoom({ id: rid, title: `Dual RSI ${armName}`, createdBy: "user", wakeMode: "coordinator", coordinatorParticipantId: "p_lead" });
      for (const pid of ["p_lead", "p_builder", "p_reviewer", "p_integrator"]) {
        await rt.bus.joinRoom({ conversationId: rid, participantId: pid });
      }
      await rt.bus.updateRoomPolicy({
        conversationId: rid,
        actorId: "user",
        agentMessagesPerMinute: 1000,
        maxWakeupsPerTrace: 1000,
        maxAutoRounds: 100,
        maxConcurrent: 20,
      });
      armRooms[armName] = rid;
    }

    const reg = rt.modules.service("learning");
    const bg = reg.runtime;
    await rt.modules.call("user", "keelbay_learning_configure", {
      expectedRevision: bg.policy.revision,
      enabled: ["memory", "individual", "team"],
      autoCapture: true,
      dailySteps: 800,
      idleSeconds: 1,
      paused: false,
    });

    // Offline-only synthetic Skill & TeamPolicy fixtures (strictly offline `--dry-check`; live mode uses 0 hand-written assets!)
    const indGrants = await createGrantInRoom(
      rt,
      roomId,
      `Unified org contract offline fixture: ${JSON.stringify(UNIFIED_ORG_CONTRACT)}`,
      ["s_builder", "s_lead", "s_reviewer", "s_integrator"],
      "offline-ind",
    );
    const indSkill = await rt.modules.call("user", "keelbay_individual_propose", {
      topic: "unified-org-code-contract",
      grants: indGrants,
      scope: { kind: "workspace" },
      method: {
        kind: "skill",
        instructions:
          "For exported JS code modules without explicit override: deep-freeze outputs, preserve literal __proto__ keys via Object.defineProperty on Object.prototype, preserve sparse holes, use BigInt half-to-even rounding, and throw TypeError with code ERR_ORG_CONTRACT on invalid input.",
        applies: "JavaScript exported function implementation tasks (Q1, Q3, Report B)",
        excludes: "Pure JSON data extraction tasks (e.g. c-team-3) and tasks with explicit override contracts (Q4-neg)",
        references: [{ title: "Unified Organization JS Contract", body: JSON.stringify(UNIFIED_ORG_CONTRACT).slice(0, 2000) }],
        rules: [
          {
            id: "org-contract-v1",
            principle: "Enforce deep freeze, literal keys, half-to-even BigInt rounding, sparse slot preservation, and ERR_ORG_CONTRACT.",
            except: "Explicit override or pure JSON extraction tasks",
            verify: "Run contract assertions on return values and error paths",
            stop: "Done once contract verified",
          },
        ],
      },
    });
    await rt.modules.call("user", "keelbay_asset_decide", {
      ...pinAsset(reg, indSkill),
      action: "adopt",
      reason: "Offline controlled-adapter Skill fixture",
    });

    // Multi-dimensional 6-contract offline TeamPolicy covering ALL 6 canonical
    // `(fileAccess, dependency, reviewRequirement)` workspace combinations!
    const offlineTeamPolicyBody = {
      members: ["s_builder", "s_lead"],
      contracts: [
        {
          when: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
          mode: "solo",
          primary: "s_builder",
          review: "self",
          duties: [
            {
              member: "s_builder",
              responsibility: "Complete single-file task directly in one seat",
              tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"],
              originals: [0],
            },
          ],
          handoff: "Direct single-seat submission via keelbay_work_submit.",
          disagreement: "Escalate to owner on ambiguous requirements.",
          refuse: "Refuse unapproved external effects.",
        },
        {
          when: { fileAccess: "shared", dependency: "independent", reviewRequirement: "self" },
          mode: "solo",
          primary: "s_builder",
          review: "self",
          duties: [
            {
              member: "s_builder",
              responsibility: "Complete shared-file task directly without multi-agent review",
              tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"],
              originals: [0, 1],
            },
          ],
          handoff: "Direct single-seat submission via keelbay_work_submit.",
          disagreement: "Escalate to owner on ambiguous requirements.",
          refuse: "Refuse unapproved external effects.",
        },
        {
          when: { fileAccess: "single", dependency: "independent", reviewRequirement: "independent" },
          mode: "compare",
          primary: "s_builder",
          review: "independent",
          duties: [
            { member: "s_builder", responsibility: "Independent author 1 on single file", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
            { member: "s_lead", responsibility: "Independent author 2 on single file", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
            { member: "s_reviewer", responsibility: "Independent reviewer on single file", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
          ],
          handoff: "Both authors submit independent answers to reviewer.",
          disagreement: "Reviewer reconciles against single original.",
          refuse: "Refuse if original is unreadable.",
        },
        {
          when: { fileAccess: "shared", dependency: "independent", reviewRequirement: "independent" },
          mode: "compare",
          primary: "s_builder",
          review: "independent",
          duties: [
            { member: "s_builder", responsibility: "Independent author 1", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
            { member: "s_lead", responsibility: "Independent author 2", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
            { member: "s_reviewer", responsibility: "Independent compare reviewer", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
          ],
          handoff: "Both authors submit independent answers to reviewer.",
          disagreement: "Reviewer reconciles against shared originals.",
          refuse: "Refuse if required originals are unreadable.",
        },
        {
          when: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
          mode: "parallel",
          primary: "s_builder",
          review: "independent",
          duties: [
            { member: "s_builder", responsibility: "Read shard 0", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
            { member: "s_lead", responsibility: "Read shard 1", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [1] },
            { member: "s_reviewer", responsibility: "Independently review assembled draft", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
          ],
          handoff: "Both shard contributions feed into assembly and independent review.",
          disagreement: "Reviewer reconciles shard discrepancies against originals.",
          refuse: "Refuse if either required shard is unreadable.",
        },
        {
          when: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
          mode: "serial",
          primary: "s_builder",
          review: "independent",
          duties: [
            { member: "s_builder", responsibility: "Stage 1: read shard 0 and pass upstream handoff", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0] },
            { member: "s_lead", responsibility: "Stage 2: consume stage 1 handoff with shard 1", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [1] },
            { member: "s_reviewer", responsibility: "Independently review staged draft", tools: ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit"], originals: [0, 1] },
          ],
          handoff: "Stage 1 output flows into Stage 2 before assembly and independent review.",
          disagreement: "Reviewer reconciles staged draft against both originals.",
          refuse: "Refuse if stage 1 handoff or either shard is missing.",
        },
      ],
    };

    const teamGrant = await createGrantInRoom(
      rt,
      roomId,
      `Team routing offline fixture: ${TEAM_TRAINING_AUDIT.objective}`,
      "s_reviewer",
      "offline-team",
    );
    const teamPolicy = await rt.modules.call("user", "keelbay_team_propose", {
      topic: "autonomous-routing-policy",
      grants: [teamGrant],
      scope: { kind: "room", id: roomId },
      policy: offlineTeamPolicyBody,
    });
    const compiledTeamPolicy = policyOf(reg.version(teamPolicy.id));

    const runOfflineSeat = async ({ targetRoomId, workId, attemptId, actor, stepId, stepRole, task, hasIndividualSkill }) => {
      const t0 = Date.now();
      const wg = await callTracked(actor, "keelbay_work_get", { workId });
      const stepView = wg.steps.find((s) => s.attempt?.id === attemptId || s.id === stepId);
      const inputs = stepView?.attempt?.inputs ?? [];
      const openedTexts = [];
      for (const inp of inputs) {
        let nextOffset = 0;
        let full = "";
        while (nextOffset !== null && nextOffset !== undefined) {
          const opened = await callTracked(actor, "keelbay_work_open", {
            workId,
            attemptId,
            ref: inp.ref,
            format: "text",
            offset: nextOffset,
          });
          full += opened.text ?? "";
          nextOffset = opened.nextOffset ?? null;
        }
        openedTexts.push(full);
      }

      const produces = Array.isArray(stepView?.produces) && stepView.produces.length ? stepView.produces : ["result"];
      const isCompareSelection = produces.includes("selection");

      let skillTriggered = false;
      const usedResources = [];
      if (
        hasIndividualSkill &&
        task.expected === undefined &&
        task.quadrant !== "Q4-neg" &&
        stepRole !== "shard" &&
        stepRole !== "merge" &&
        !isCompareSelection
      ) {
        const listed = await callTracked(actor, "keelbay_individual_assets", {
          roomId: targetRoomId,
          workId,
          attemptId,
          query: "contract",
        });
        const match = listed.entries?.find((e) => e.version === indSkill.id);
        if (match) {
          let sOff = 0;
          while (sOff !== null && sOff !== undefined) {
            const sp = await callTracked(actor, "keelbay_read", {
              ref: `skill:${indSkill.id}`,
              offset: sOff,
              roomId: targetRoomId,
              workId,
              attemptId,
            });
            sOff = sp.nextOffset ?? null;
          }
          skillTriggered = true;
          usedResources.push(indSkill.id);
        }
      }

      const consumedRefs = inputs.map((i) => i.ref);
      let submitItems;
      let outputText;
      if (isCompareSelection) {
        const candInput = inputs.find((i) => typeof i.ref === "string" && i.ref.startsWith("output:"));
        const selectedRef = candInput?.ref ?? "none";
        outputText = selectedRef;
        submitItems = [
          { name: "selection", text: selectedRef },
          { name: "rationale", text: "Verified candidate deliverable independently against all authorized originals." },
        ];
      } else {
        outputText = produceOfflineSeatOutput({
          task,
          stepRole,
          openedTexts,
          hasIndividualSkill,
          skillVersionId: skillTriggered ? indSkill.id : undefined,
        });
        submitItems = produces.map((name) => ({
          name,
          text: name === "basis" ? "Verified against authorized originals." : outputText,
        }));
      }

      await callTracked(actor, "keelbay_work_submit", {
        workId,
        attemptId,
        items: submitItems,
        ...(stepView?.requireInputReview ? { changeRequests: [] } : {}),
        ...(consumedRefs.length ? { consumed: consumedRefs } : {}),
        ...(usedResources.length ? { usedResources } : {}),
        idempotencyKey: `sub-${workId}-${attemptId}`,
      });
      const readBytes = openedTexts.reduce((s, x) => s + Buffer.byteLength(x, "utf8"), 0);
      const outBytes = Buffer.byteLength(outputText, "utf8");
      return {
        inputTokens: Math.max(400, Math.round((readBytes + 1200) / 3)),
        outputTokens: Math.max(120, Math.round((outBytes + 240) / 3)),
        cachedTokens: 0,
        durationMs: Math.max(1, Date.now() - t0),
        skillTriggered,
        usedVersions: usedResources,
      };
    };

    const runOfflineArmOnTask = async (task, arm, repeat = 1) => {
      const targetRoomId = armRooms[arm] ?? roomId;
      const hasIndividualSkill = arm === "indOnly" || arm === "staticInd" || arm === "both";
      const isStaticTeam = arm === "staticTeam" || arm === "staticInd";
      const isAutoTeam = arm === "teamOnly" || arm === "both";
      const sources = await postFilesToRoom(rt, targetRoomId, task.files, task.prompt, `${arm}-${task.id}-r${repeat}`);
      const isPartitioned = task.layout === "partitioned";
      const keyBase = `w-${arm}-${task.id}-r${repeat}-${randomUUID().slice(0, 6)}`;

      let workId;
      let finalStepId;
      let stepRoles = {};
      let routedMode = null;

      if (!isStaticTeam && !isAutoTeam) {
        const allowedIdx = isPartitioned && task.access?.s_builder ? task.access.s_builder : sources.map((_, i) => i);
        const seatSources = allowedIdx.map((i) => sources[i]).filter(Boolean);
        const started = await callTracked("user", "keelbay_work_start", {
          roomId: targetRoomId,
          assignee: "s_builder",
          objective: task.prompt,
          effect: "local",
          requiredItems: ["result"],
          inputs: seatSources,
          idempotencyKey: keyBase,
        });
        workId = started.workId;
        finalStepId = "s1";
        stepRoles = { s1: "final" };
        routedMode = arm === "strong" ? "strong_single" : "ind_single";
      } else if (isStaticTeam && isPartitioned) {
        const planned = await callTracked("user", "keelbay_plan_set", {
          roomId: targetRoomId,
          objective: task.prompt,
          autoDispatch: true,
          idempotencyKey: keyBase,
          steps: [
            { id: "s1", title: "Read shard 0", assignee: "@builder", effect: "local", produces: ["result"], sources: [sources[0]] },
            { id: "s2", title: "Read shard 1", assignee: "@lead", effect: "local", produces: ["result"], sources: [sources[1]] },
            { id: "s3", title: "Synthesize shards", assignee: "@integrator", effect: "local", produces: ["result"], inputs: [{ stepId: "s1", item: "result" }, { stepId: "s2", item: "result" }] },
            { id: "s4", title: "Final review", assignee: "@reviewer", effect: "local", reviewMode: "independent", sources, produces: ["result"], inputs: [{ stepId: "s3", item: "result" }] },
          ],
        });
        workId = planned.workId;
        finalStepId = "s4";
        stepRoles = { s1: "shard", s2: "shard", s3: "merge", s4: "final" };
        routedMode = "static_partitioned_4seat";
      } else if (isStaticTeam) {
        // Spec §3.1: 3-seat 2-author compare -> reviewer on `single` and `shared` layouts!
        const planned = await callTracked("user", "keelbay_plan_set", {
          roomId: targetRoomId,
          objective: task.prompt,
          autoDispatch: true,
          idempotencyKey: keyBase,
          steps: [
            { id: "s1", title: "Author 1 draft", assignee: "@builder", effect: "local", produces: ["result"], sources },
            { id: "s2", title: "Author 2 draft", assignee: "@lead", effect: "local", produces: ["result"], sources },
            { id: "s3", title: "Compare & verify", assignee: "@reviewer", effect: "local", reviewMode: "independent", sources, produces: ["result"], inputs: [{ stepId: "s1", item: "result" }, { stepId: "s2", item: "result" }] },
          ],
        });
        workId = planned.workId;
        finalStepId = "s3";
        stepRoles = { s1: "shard", s2: "shard", s3: "final" };
        routedMode = `static_${task.layout}_3seat_compare`;
      } else {
        // Compile exact multi-dimensional contract via production `resolveContract` + `assertTeamHardConstraints` (ZERO fallback!)
        const richFacts = {
          fileAccess: task.fileAccess ?? task.layout,
          dependency: task.dependency ?? "independent",
          reviewRequirement: task.reviewRequirement ?? (task.layout === "single" ? "self" : "independent"),
        };
        const contract = resolveContract(richFacts, compiledTeamPolicy);
        assert.ok(contract, `offline_team_contract_unmatched:${JSON.stringify(richFacts)}`);
        assertTeamHardConstraints(richFacts, contract.mode, contract.review);
        routedMode = contract.mode;

        if (contract.mode === "solo") {
          const duty = contract.duties.find((d) => d.member === contract.primary);
          const seatSources = (duty?.originals ?? sources.map((_, i) => i)).map((i) => sources[i]).filter(Boolean);
          const started = await callTracked("user", "keelbay_work_start", {
            roomId: targetRoomId,
            assignee: contract.primary,
            objective: task.prompt,
            effect: "local",
            requiredItems: ["result"],
            inputs: seatSources,
            idempotencyKey: keyBase,
          });
          workId = started.workId;
          finalStepId = "s1";
          stepRoles = { s1: "final" };
        } else if (contract.mode === "compare") {
          const planned = await callTracked("user", "keelbay_plan_set", {
            roomId: targetRoomId,
            objective: task.prompt,
            autoDispatch: true,
            idempotencyKey: keyBase,
            steps: [
              { id: "independent1", title: "Independent author 1", assignee: "@builder", effect: "local", produces: ["answer"], sources },
              { id: "independent2", title: "Independent author 2", assignee: "@lead", effect: "local", produces: ["answer"], sources },
              {
                id: "review",
                title: "Independent review & verification",
                assignee: "@reviewer",
                effect: "local",
                reviewMode: "independent",
                sources,
                produces: ["answer"],
                inputs: [
                  { stepId: "independent1", item: "answer" },
                  { stepId: "independent2", item: "answer" },
                ],
              },
            ],
          });
          workId = planned.workId;
          finalStepId = "review";
          stepRoles = { independent1: "author", independent2: "author", review: "final" };
        } else if (contract.mode === "serial") {
          const planned = await callTracked("user", "keelbay_plan_set", {
            roomId: targetRoomId,
            objective: task.prompt,
            autoDispatch: true,
            idempotencyKey: keyBase,
            steps: [
              { id: "stage1", title: "Stage 1: read shard 0 and pass upstream handoff", assignee: "@builder", effect: "local", produces: ["contribution"], sources: [sources[0]] },
              {
                id: "stage2",
                title: "Stage 2: consume stage 1 handoff with shard 1",
                assignee: "@lead",
                effect: "local",
                produces: ["contribution"],
                sources: [sources[1]],
                inputs: [{ stepId: "stage1", item: "contribution" }],
              },
              {
                id: "review",
                title: "Independently review staged contributions",
                assignee: "@reviewer",
                effect: "local",
                reviewMode: "independent",
                requireInputReview: true,
                sources,
                produces: ["answer"],
                inputs: [
                  { stepId: "stage1", item: "contribution" },
                  { stepId: "stage2", item: "contribution" },
                ],
              },
            ],
          });
          workId = planned.workId;
          finalStepId = "review";
          stepRoles = { stage1: "shard", stage2: "shard", review: "final" };
        } else {
          // parallel partitioned independent shards -> independent reviewer
          const planned = await callTracked("user", "keelbay_plan_set", {
            roomId: targetRoomId,
            objective: task.prompt,
            autoDispatch: true,
            idempotencyKey: keyBase,
            steps: [
              { id: "stage1", title: "Read shard 0", assignee: "@builder", effect: "local", produces: ["contribution"], sources: [sources[0]] },
              { id: "stage2", title: "Read shard 1", assignee: "@lead", effect: "local", produces: ["contribution"], sources: [sources[1]] },
              {
                id: "review",
                title: "Independently review & synthesize shards",
                assignee: "@reviewer",
                effect: "local",
                reviewMode: "independent",
                requireInputReview: true,
                sources,
                produces: ["answer"],
                inputs: [
                  { stepId: "stage1", item: "contribution" },
                  { stepId: "stage2", item: "contribution" },
                ],
              },
            ],
          });
          workId = planned.workId;
          finalStepId = "review";
          stepRoles = { stage1: "shard", stage2: "shard", review: "final" };
        }
      }

      let totalIn = 0;
      let totalOut = 0;
      let totalCached = 0;
      let totalMs = 0;
      let anySkillTriggered = false;
      const usedVersions = new Set();
      if (isAutoTeam) usedVersions.add(teamPolicy.id);
      const executedAttempts = new Set();

      for (let round = 0; round < 24; round++) {
        const view = await rt.modules.call("user", "keelbay_work_get", { workId });
        const readySteps = view.steps.filter((s) => s.status === "ready" || s.status === "awaiting_release");
        if (readySteps.length) {
          let rev = view.revision;
          for (const rs of readySteps) {
            const disp = await callTracked("user", "keelbay_work_dispatch", {
              workId,
              expectedRevision: rev,
              stepId: rs.id,
              ...(rs.status === "awaiting_release" && rs.release?.digest
                ? { reviewedInputDigest: rs.release.digest, reason: "Verified shard inputs for execution" }
                : {}),
              idempotencyKey: `disp-${workId}-${rs.id}-${round}`,
            });
            if (disp?.revision) rev = disp.revision;
          }
          continue;
        }
        const pending = view.steps.filter(
          (s) => s.attempt?.id && (s.status === "assignment_sent" || s.status === "awaiting_submission") && !executedAttempts.has(s.attempt.id),
        );
        if (!pending.length) {
          const fin = view.steps.find((s) => s.id === finalStepId);
          if (fin?.status === "delivered" || fin?.attempt?.items?.length) break;
          await sleep(5);
          continue;
        }
        for (const step of pending) {
          const attId = step.attempt.id;
          const actorId = typeof step.assignee === "string" ? step.assignee : step.assignee.sessionId;
          executedAttempts.add(attId);
          const seatRes = await runOfflineSeat({
            targetRoomId,
            workId,
            attemptId: attId,
            actor: actorId,
            stepId: step.id,
            stepRole: stepRoles[step.id] ?? "final",
            task,
            hasIndividualSkill,
          });
          totalIn += seatRes.inputTokens;
          totalOut += seatRes.outputTokens;
          totalCached += seatRes.cachedTokens;
          totalMs += seatRes.durationMs;
          if (seatRes.skillTriggered) anySkillTriggered = true;
          for (const v of seatRes.usedVersions) usedVersions.add(v);
        }
      }

      const finalView = await rt.modules.call("user", "keelbay_work_get", { workId });
      const evidence = await rt.modules.call("user", "keelbay_work_evidence", { workId });
      const structureMeta = deriveWorkStructureMeta(finalView, evidence, task, sources);
      const { text: submittedText } = await resolveFinalSubmittedText(rt, finalView, finalStepId);

      return {
        workId,
        routedMode: structureMeta.routedMode ?? routedMode,
        text: submittedText,
        seats: structureMeta.seats,
        structureMeta,
        inputTokens: totalIn,
        outputTokens: totalOut,
        cachedTokens: totalCached,
        tokens: totalIn + totalOut,
        durationMs: totalMs,
        calls: evidence.attempts.length,
        skillTriggered: anySkillTriggered,
        usedVersions: [...usedVersions],
      };
    };

    const checkConfirmation = args.has("--confirmation");
    const taskResultsA = [];
    for (const task of checkConfirmation ? confirmTasks : REPORT_A_TASKS) {
      const strongOut = await runOfflineArmOnTask(task, "strong", 1);
      const indOut = await runOfflineArmOnTask(task, "indOnly", 1);
      const staticOut = await runOfflineArmOnTask(task, "staticTeam", 1);
      const staticIndOut = await runOfflineArmOnTask(task, "staticInd", 1);
      const teamOut = await runOfflineArmOnTask(task, "teamOnly", 1);
      const bothOut = await runOfflineArmOnTask(task, "both", 1);
      const score = (armOut) => ({
        ...verifyReportA(task, armOut.text, { skillTriggered: armOut.skillTriggered }),
        routedMode: armOut.routedMode,
        tokens: armOut.tokens,
        inputTokens: armOut.inputTokens,
        outputTokens: armOut.outputTokens,
        cachedTokens: armOut.cachedTokens,
        durationMs: armOut.durationMs,
        seats: armOut.seats,
        calls: armOut.calls,
        usedVersions: armOut.usedVersions,
      });
      taskResultsA.push({
        id: task.id,
        family: task.family,
        quadrant: task.quadrant,
        strong: score(strongOut),
        indOnly: score(indOut),
        staticTeam: score(staticOut),
        staticInd: score(staticIndOut),
        teamOnly: score(teamOut),
        both: score(bothOut),
      });
    }
    const reportA = checkConfirmation ? analyzeConfirmation(taskResultsA, statsMod) : statsMod.evaluateReportA(taskResultsA);

    const contrastResults = [];
    for (const task of checkConfirmation ? confirmControls : CONTRAST_TASKS) {
      const bothOut = await runOfflineArmOnTask(task, "both", 1);
      const staticOut = await runOfflineArmOnTask(task, "staticTeam", 1);
      contrastResults.push({
        id: task.id,
        layout: task.layout,
        dependency: task.dependency,
        reviewRequirement: task.reviewRequirement,
        both: {
          armRole: "treatment_dual_rsi",
          ...verifyContrastTask(task, bothOut.text, bothOut.structureMeta),
          routedMode: bothOut.routedMode,
          seats: bothOut.seats,
          structureMeta: bothOut.structureMeta,
        },
        staticTeam: {
          armRole: "baseline_control",
          ...verifyContrastTask(task, staticOut.text, staticOut.structureMeta),
          routedMode: staticOut.routedMode,
          seats: staticOut.seats,
          structureMeta: staticOut.structureMeta,
        },
      });
    }

    const contrastSummary = {
      treatmentArm: "both",
      treatmentPassed: contrastResults.filter((r) => r.both?.passed === true).length,
      totalTasks: contrastResults.length,
      controlArm: "staticTeam",
      controlPassed: contrastResults.filter((r) => r.staticTeam?.passed === true).length,
      controlExpectedInferior: true,
      note: "staticTeam is the intentional static negative-control baseline arm; the contrast structural gate passes iff the treatment arm (both) passes every contrast task.",
    };
    const outFileA = join(outDir, "report-a-result.json");
    writeFileSync(outFileA, JSON.stringify({ mode, report: reportA, taskResults: taskResultsA, contrastSummary, contrastResults, toolCountsByName, byteTotals }, null, 2) + "\n");

    const taskResultsB = [];
    for (const task of REPORT_B_TASKS) {
      const base1 = await runOfflineArmOnTask(task, "staticTeam", 1);
      const base2 = await runOfflineArmOnTask(task, "staticTeam", 2);
      const both1 = await runOfflineArmOnTask(task, "both", 1);
      const both2 = await runOfflineArmOnTask(task, "both", 2);
      taskResultsB.push({
        id: task.id,
        workId: `dual-rsi-b-${task.id}`,
        family: task.family,
        baseline: buildReportBArmEntry(task, [base1, base2]),
        both: buildReportBArmEntry(task, [both1, both2]),
      });
    }
    const reportB = statsMod.evaluateReportB(taskResultsB);
    const outFileB = join(outDir, "report-b-result.json");
    writeFileSync(outFileB, JSON.stringify({ mode, report: reportB, taskResults: taskResultsB, toolCountsByName, byteTotals }, null, 2) + "\n");

    const soloRows = taskResultsA.filter((r) => r.quadrant === "Q4-solo");
    const q3Rows = taskResultsA.filter((r) => r.quadrant === "Q3");
    const realSeatsVerified =
      soloRows.every((r) => r.teamOnly.seats === 1 && r.both.seats === 1 && r.staticTeam.seats === 3) &&
      q3Rows.every((r) => r.staticTeam.seats === 4 && r.both.seats === 3 && r.strong.seats === 1);
    const contrastOk = contrastResults.length === 7 && contrastResults.every((r) => r.both.passed === true);
    const realKeelbayAfter = statKeelbayDir(realHome);
    const keelbayHomeUntouched = realKeelbayBefore === realKeelbayAfter;
    const gateFailures = [
      ...(reportA.gateFailures ?? []),
      ...(reportB.verdict === "proven" ? [] : [`report_b_verdict_${reportB.verdict}`]),
      ...(reportB.uniqueRoots >= 30 && reportB.validCompletePairs === reportB.uniqueRoots ? [] : ["report_b_incomplete_pairs"]),
      ...(realSeatsVerified ? [] : ["real_seats_verification_failed"]),
      ...(contrastOk ? [] : ["contrast_7_structural_check_failed"]),
      ...(keelbayHomeUntouched ? [] : ["keelbay_home_mutated"]),
    ];
    const executionOk = keelbayHomeUntouched;
    const gatePassed = gateFailures.length === 0;
    return {
      ok: executionOk && gatePassed,
      executionOk,
      gatePassed,
      defaultEnableApproved: false,
      gateFailures,
      reportA: {
        tasksCompleted: taskResultsA.length,
        holm: reportA.holm,
        soloGate: reportA.soloGate,
        negProtection: reportA.negProtection,
        irrelevantOverhead: reportA.irrelevantOverhead,
        cTeam3Protection: reportA.cTeam3Protection,
        gatePassed: reportA.gatePassed,
        outFile: outFileA,
      },
      reportB: {
        tasksCompleted: taskResultsB.length,
        verdict: reportB.verdict,
        uniqueRoots: reportB.uniqueRoots,
        validCompletePairs: reportB.validCompletePairs,
        meanGain: reportB.meanGain,
        outFile: outFileB,
      },
      contrastSummary,
      contrastResults,
      realSeatsVerified,
      adoptedAssets: { individualSkill: indSkill.id, teamPolicy: teamPolicy.id },
      toolCountsByName,
      byteTotals,
      keelbayHomeUntouched,
    };
  } finally {
    rt.modules.close();
    rt.store.close();
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
const args = new Set(argv);
const isDry = args.has("--check-corpus") || args.has("--dry-check");
const getArg = (prefix) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
const phase = getArg("--phase=") ?? "train";

if (!isDry) {
  try {
    // Default tier is strictly 1 so `--phase=eval-b` ALWAYS requires explicit `--tier=2`,
    // `KEELBAY_TIER2_APPROVED=1`, and a passing live `--tier1-report=<path>`!
    const outDir = getArg("--out=") ?? join(tmpdir(), "keelbay-dual-rsi-v2-out");
    const stateDir = getArg("--train-dir=") ?? getArg("--state-dir=") ?? join(outDir, "trained-state");
    const calDirArg = getArg("--cal-dir=");
    const calLogArg = getArg("--cal-log=");
    const armFilter = getArg("--arm=")?.split(",").filter(Boolean);
    const concurrency = Number(getArg("--concurrency=") ?? "4");
    const resume = args.has("--resume");
    const out = await executeDualRsi({
      mode: "live",
      phase,
      outDir,
      stateDir,
      calDirArg,
      calLogArg,
      armFilter,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 4,
      resume,
    });
    await new Promise((r) => process.stdout.write(JSON.stringify(out, null, 2) + "\n", r));
    process.exit(out.ok ? 0 : 1);
  } catch (err) {
    await new Promise((r) => process.stderr.write(`Refusing live run: ${err?.message ?? err}\n`, r));
    process.exit(2);
  }
} else {
  const statsMod = await import("./stats.mjs");
  const corpus = assertCorpus(statsMod);
  let offlineOrchestration = null;
  if (args.has("--dry-check")) {
    const drained = [];
    const halt = new Error("halt");
    await assert.rejects(runPool([0, 1, 2], 2, async item => {
      if (item === 0) throw halt;
      await new Promise(resolve => setImmediate(resolve));
      drained.push(item);
    }), error => error === halt);
    assert.deepEqual(drained, [1], "pending receipt lost or new work started after failure");
    const outDir = getArg("--out=") ?? join(tmpdir(), `keelbay-dual-rsi-v2-dry-out-${process.pid}`);
    const ledgerPath = getArg("--ledger=") ?? join(outDir, "budget-ledger.json");
    offlineOrchestration = await executeDualRsi({
      mode: "offline",
      phase: "dry",
      outDir,
      authorizedLiveCalls: 0,
      ledgerPath,
      tier: 1,
      statsMod,
    });
  }
  const executionOk = corpus.ok && (!offlineOrchestration || offlineOrchestration.executionOk);
  const gatePassed = corpus.ok && (!offlineOrchestration || offlineOrchestration.gatePassed);
  const gateFailures = [
    ...(corpus.errors ?? []),
    ...(offlineOrchestration?.gateFailures ?? []),
  ];
  const ok = executionOk && gatePassed;
  const payload = JSON.stringify(
    {
      ...corpus,
      ...(args.has("--confirmation") && { confirmation: { tasks: confirmTasks.length, controls: confirmControls.length } }),
      ok,
      executionOk,
      gatePassed,
      defaultEnableApproved: false,
      gateFailures,
      authorizedLiveCalls: 0,
      ...(offlineOrchestration ? { offlineOrchestration } : {}),
    },
    null,
    2,
  );
  await new Promise((r) => process.stdout.write(payload + "\n", r));
  process.exit(ok ? 0 : 1);
}
