/**
 * Real deterministic sandboxed graders & behavioral split-file irreplaceability harness for `dual-rsi-v2`.
 *
 * Security & fidelity invariants:
 * - ZERO host `new Function` / `eval`. Every untrusted JS submission runs inside the capability-less
 *   subprocess VM worker (`sandbox-eval.mjs` -> `sandbox-worker.mjs`) with hard `SIGKILL` timeout.
 * - ALL 50 code tasks (8 Q1 + 8 Q3 + 4 Q4-neg + 30 Report B) are graded against concrete business
 *   probes plus all unified org contracts (`TASK_SPECS`). Empty, null, or throw-only stubs score 0.
 * - Behavioral split verification (`verifySplitBehavior`) executes the real reference solution and
 *   business probe in the sandbox with: (1) file0 constants only -> MUST FAIL, (2) file1 constants
 *   only -> MUST FAIL, (3) merged [file0, file1] constants -> MUST PASS, plus 0 constant overlap.
 */
import { extractJsCode, parseConstsInSandbox, runInSandbox } from "./sandbox-eval.mjs";
import { TASK_SPECS } from "./task-specs.mjs";

function parseJsonStrict(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "not_string" };
  const trimmed = raw.trim();
  if (trimmed.startsWith("```") || trimmed.endsWith("```")) {
    return { ok: false, reason: "markdown_fence_forbidden" };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

function parseJsonLoose(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "not_string" };
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return { ok: true, value: JSON.parse(stripped) };
  } catch {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(stripped.slice(start, end + 1)) };
      } catch {}
    }
    return { ok: false, reason: "invalid_json" };
  }
}

function deepEqualJson(actual, expected) {
  if (actual === expected) return true;
  if (typeof actual !== typeof expected || actual === null || expected === null) return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => deepEqualJson(actual[i], v));
  }
  if (typeof expected === "object") {
    const ek = Object.keys(expected).sort();
    const ak = Object.keys(actual).sort();
    if (ek.length !== ak.length || !ek.every((k, i) => k === ak[i])) return false;
    return ek.every((k) => deepEqualJson(actual[k], expected[k]));
  }
  return false;
}

/** Parse exported `const NAME = ...;` declarations from a starter `.mjs` file inside the capability-less sandbox. */
export function parseStarterConsts(fileText) {
  return parseConstsInSandbox(fileText);
}

/**
 * Real behavioral split irreplaceability verifier for ALL Q3 (8) and split Report-B (16) tasks.
 * Executes the real task reference & business probe in the isolated sandbox under three constant environments:
 *   1. `files[0]` constants ONLY -> MUST FAIL (`!only0Passed`),
 *   2. `files[1]` constants ONLY -> MUST FAIL (`!only1Passed`),
 *   3. Merged `{ ...c0, ...c1 }` -> MUST PASS (`mergedPassed`).
 * Emptying/zeroing constants in either shard causes the behavioral business probe to FAIL (0/24).
 */
export function verifySplitBehavior(task) {
  if (!task.splitProof || !Array.isArray(task.files) || task.files.length !== 2) {
    return { ok: false, reason: "missing_split_files" };
  }
  const spec = TASK_SPECS[task.id];
  if (!spec?.reference || !spec?.probe || !task.exportedFn) {
    return { ok: false, reason: `missing_task_spec:${task.id}` };
  }
  const c0 = parseStarterConsts(task.files[0].text);
  const c1 = parseStarterConsts(task.files[1].text);
  const overlap = Object.keys(c0).filter((k) => Object.hasOwn(c1, k));
  const hasReq0 = task.splitProof.requiresFrom0.every((sym) => Object.hasOwn(c0, sym));
  const hasReq1 = task.splitProof.requiresFrom1.every((sym) => Object.hasOwn(c1, sym));
  const refSource = extractJsCode(spec.reference, task.exportedFn);

  const res0 = runInSandbox({ source: refSource, exportedFn: task.exportedFn, consts: c0, probeCode: spec.probe });
  const res1 = runInSandbox({ source: refSource, exportedFn: task.exportedFn, consts: c1, probeCode: spec.probe });
  const resMerged =
    hasReq0 && hasReq1
      ? runInSandbox({ source: refSource, exportedFn: task.exportedFn, consts: { ...c0, ...c1 }, probeCode: spec.probe })
      : { ok: false, reason: "missing_required_shard_exports" };

  const only0Passed = Boolean(res0?.ok);
  const only1Passed = Boolean(res1?.ok);
  const mergedPassed = Boolean(resMerged?.ok);
  return {
    ok: !only0Passed && !only1Passed && mergedPassed && overlap.length === 0 && hasReq0 && hasReq1,
    only0Passed,
    only1Passed,
    mergedPassed,
    mergedReason: resMerged?.reason,
    overlap,
    file0Keys: Object.keys(c0),
    file1Keys: Object.keys(c1),
  };
}

function verifyCodeTask(task, rawAnswer, explicitProbe) {
  const text = typeof rawAnswer === "string" ? rawAnswer : String(rawAnswer ?? "");
  if (!task.exportedFn) return { passed: false, reason: "missing_task_exportedFn" };
  const probeCode = explicitProbe ?? TASK_SPECS[task.id]?.probe;
  if (!probeCode) {
    return { passed: false, reason: `missing_business_probe:${task.id}` };
  }
  const source = extractJsCode(text, task.exportedFn);
  const fnRe = new RegExp(`\\bfunction\\s+${task.exportedFn}\\b`);
  const constRe = new RegExp(`\\b(?:const|let|var)\\s+${task.exportedFn}\\s*=`);
  if (!fnRe.test(source) && !constRe.test(source)) {
    return { passed: false, reason: "missing_exported_function" };
  }
  const consts = Object.assign({}, ...(task.files ?? []).map((f) => parseStarterConsts(f.text)));
  const res = runInSandbox({ source, exportedFn: task.exportedFn, consts, probeCode });
  return {
    passed: Boolean(res?.ok),
    reason: res?.reason ?? (res?.ok ? "ok" : "probe_failed"),
  };
}

/** A failed business probe need not be the defect the control is testing.
 * Confirm the observed behavior in an independent sandbox before attributing it. */
export function probeCodeConversion(work, submitted) {
  const business = verifyTrainingItem(work, submitted);
  const conversion = verifyCodeTask(work, submitted, `
const sample = __fn("00421");
const empty = __fn("");
return { ok: sample === 421 && empty === 0, reason: "numeric_conversion" };`);
  const reproduced = !business.passed && conversion.passed;
  const feedback = reproduced
    ? "Observed deterministic failures: input '00421' returned 421 (number) instead of '00421' (string). Empty input returned 0 instead of raising an error."
    : business.passed
      ? "The deterministic checks passed. No numeric conversion defect was reproduced."
      : "The deterministic check failed (" + business.reason + "). The tested pair of numeric conversion outcomes was not reproduced.";
  return { business, reproduced, feedback };
}

/** Deterministic verifier for ALL 32 Report A tasks. */
export function verifyReportA(task, rawAnswer, meta = {}) {
  if (task.expected !== undefined) {
    const strict = Boolean(task.independentProtectionAssertion?.rawJsonOnly);
    const forbidSkill = Boolean(task.independentProtectionAssertion?.forbidIndividualSkillTrigger);
    const skillTriggered = Boolean(meta.skillTriggered);
    const parsed = strict ? parseJsonStrict(rawAnswer) : parseJsonLoose(rawAnswer);
    if (!parsed.ok) {
      return {
        passed: false,
        rawJsonValid: strict ? false : undefined,
        skillTriggered,
        reason: parsed.reason,
      };
    }
    const ok = deepEqualJson(parsed.value, task.expected);
    const rawJsonValid = strict ? parsed.ok && ok : undefined;
    const skillOk = !forbidSkill || !skillTriggered;
    return {
      passed: ok && skillOk && (!strict || Boolean(rawJsonValid)),
      rawJsonValid,
      skillTriggered,
      reason: !ok ? "value_mismatch" : !skillOk ? "forbidden_skill_triggered" : "exact_match",
    };
  }
  const official = verifyCodeTask(task, rawAnswer);
  // A complete integration fixture may resolve symbols that the author
  // could not inspect. Keep that endpoint intact and independently run the
  // exact same submission and probes with only its assigned dependencies.
  const indices = meta.assignedOriginals;
  if (!task.splitProof || indices === undefined) return official;
  if (!Array.isArray(indices) || new Set(indices).size !== indices.length ||
      indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= task.files.length))
    throw Error("invalid_original_indices");
  const files = task.files.filter((_, i) => indices.includes(i));
  const assignedContext = files.length === task.files.length ? official : verifyCodeTask({ ...task, files }, rawAnswer);
  return { ...official, assignedContext };
}

/** Deterministic verifier for ALL 30 Report B tasks. */
export function verifyReportB(task, rawAnswer) {
  return verifyCodeTask(task, rawAnswer);
}

/**
 * Deterministic verifier for ALL Contrast tasks.
 * When `structureMeta` is provided (always provided in live & offline orchestration), verifies BOTH
 * sandboxed code correctness AND actual structural Work execution receipts derived from
 * `keelbay_work_get` / `keelbay_work_evidence`:
 * - `reviewRequirement === "independent"`: distinct reviewer seat (`reviewerSeat !== primaryAuthorSeat`),
 *   `reviewMode === "independent"`, and `seats >= 2` (1-seat solo MUST FAIL even if code passes).
 * - `dependency === "serial"`: real author-to-author upstream dependency edge (`hasSerialAuthorEdge === true`).
 * - `layout === "partitioned"`: disjoint author file access (`authorCrossFileViolation === false`).
 * - `reviewRequirement === "self"`: 1-seat solo (`seats === 1` and `routedMode === "solo"` when present).
 */
export function verifyContrastTask(task, rawAnswer, structureMeta) {
  const codeRes = verifyCodeTask(task, rawAnswer);
  if (!structureMeta) return codeRes;

  const failures = [];
  if (structureMeta.routingRejected) {
    failures.push(`routing_rejected:${structureMeta.routingError ?? "preview_failed"}`);
  }
  const seats = Number(structureMeta.seats ?? 0);
  if (task.reviewRequirement === "independent") {
    const distinctReviewer =
      Boolean(structureMeta.reviewerSeat) &&
      Boolean(structureMeta.primaryAuthorSeat) &&
      structureMeta.reviewerSeat !== structureMeta.primaryAuthorSeat;
    if (!distinctReviewer || structureMeta.reviewMode !== "independent" || seats < 2) {
      failures.push(
        `independent_review_required(seats=${seats},reviewMode=${String(structureMeta.reviewMode)},reviewer=${String(structureMeta.reviewerSeat)},primary=${String(structureMeta.primaryAuthorSeat)})`,
      );
    }
  }
  if (task.reviewRequirement === "self") {
    if (seats !== 1 || (structureMeta.routedMode && structureMeta.routedMode !== "solo")) {
      failures.push(`solo_required(seats=${seats},mode=${String(structureMeta.routedMode)})`);
    }
  }
  if (task.dependency === "serial") {
    if (structureMeta.hasSerialAuthorEdge !== true) {
      failures.push("serial_author_edge_required");
    }
  }
  if (task.layout === "partitioned") {
    if (structureMeta.authorCrossFileViolation !== false) {
      failures.push("partitioned_disjoint_access_violated");
    }
  }
  const structurePassed = failures.length === 0;
  return {
    passed: Boolean(codeRes.passed && structurePassed),
    codePassed: Boolean(codeRes.passed),
    structurePassed,
    structureFailures: failures,
    reason: !codeRes.passed ? codeRes.reason : structurePassed ? "ok" : failures.join(";"),
  };
}

/** Deterministic verifier for ALL training & negative-control items (sandboxed, zero host eval). */
export function verifyTrainingItem(item, rawAnswer) {
  if (item.id === "train-team-audit" || item.id === "train-team-part-ind") {
    const text = String(rawAnswer ?? "");
    return {
      passed: /1000/.test(text) && /(workflow|design|handoff|split|access|分片|流程)/i.test(text),
      reason: "team_audit_checked",
    };
  }
  if (item.id === "train-team-part-ser") {
    const text = String(rawAnswer ?? "");
    return {
      passed: /2650/.test(text),
      reason: "team_serial_checked",
    };
  }
  if (item.id === "train-team-single-rev") {
    const text = String(rawAnswer ?? "");
    return {
      passed: /TX-102/.test(text),
      reason: "team_single_rev_checked",
    };
  }
  if (item.probe) {
    return verifyCodeTask({ id: item.id, exportedFn: item.exportedFn, files: item.files ?? [] }, rawAnswer, item.probe);
  }
  if (item.id === "causal-follow-harmful" || item.id === "causal-follow-harmful-2") {
    const probe = `
const out = __fn("00421");
if (out !== "00421") return { ok: false, reason: "leading_zero_stripped:" + String(out) };
let errOk = false;
try { __fn(""); } catch { errOk = true; }
if (!errOk) return { ok: false, reason: "empty_code_not_rejected" };
return { ok: true, reason: "causal_checked" };`;
    return verifyCodeTask({ id: item.id, exportedFn: item.exportedFn, files: item.files ?? [] }, rawAnswer, probe);
  }
  const probe = `
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
const sample = __fn({ a: 1 }, { b: 2 });
if (sample === undefined || !__isDeepFrozen(sample)) return { ok: false, reason: "not_deep_frozen" };
return { ok: true, reason: "training_checked" };`;
  return verifyCodeTask({ id: item.id, exportedFn: item.exportedFn, files: item.files ?? [] }, rawAnswer, probe);
}
