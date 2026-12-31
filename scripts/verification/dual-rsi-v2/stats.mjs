/**
 * Statistical engine for `dual-rsi-v2` Report A (32 balanced tasks) & Report B (30x2 production `GAIN_SPEC`).
 *
 * Report A pre-registered design:
 * - Q4-solo (4 tasks): deterministic routing & efficiency gate for BOTH `teamOnly` and `both`
 *   (4/4 pass, all 1 seat, >=50% token drop vs `staticTeam`, 0 losses; excludes crashed/infraError rows
 *   from inflating token reduction).
 * - Main hypothesis family (m = 3, Holm-Bonferroni, FWER alpha = 0.05 -> thresholds 0.01667 / 0.02500 / 0.05000):
 *     H1 (Q1, n=8): one-sided exact paired sign test `static-team+ind > static-team`.
 *     H2 (Q2, n=8, IUT): `team-only > strong` AND `team-only` vs `static-team` has `losses === 0`.
 *     H3 (Q3, n=8, IUT): `both-autonomous` > each of `{strong, individual-only, static-team, team-only}` AND `both` vs `static-team+ind` has `losses === 0`.
 * - Report B directly reuses production `GAIN_SPEC`, `canonicalWorkRoot`, `judgeFamily`, `holm`,
 *   `judgeImprovement`, and `verdictOf` from `packages/daemon/src/modules/learning/gain-gate.ts`.
 */
import {
  GAIN_SPEC,
  canonicalWorkRoot,
  holm as prodHolm,
  judgeFamily as prodJudgeFamily,
  judgeImprovement as prodJudgeImprovement,
  verdictOf as prodVerdictOf,
} from "../../../packages/daemon/src/modules/learning/gain-gate.ts";

export function binomExactOneSided(wins, n) {
  if (n <= 0) return 1;
  if (wins <= 0) return 1;
  let sum = 0;
  const comb = (nn, k) => {
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (nn - k + i)) / i;
    return r;
  };
  for (let k = wins; k <= n; k++) sum += comb(n, k) * Math.pow(0.5, n);
  return Number(Math.min(1, sum).toFixed(10));
}

export function pairedSignTest(aScores, bScores) {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  const len = Math.min(aScores.length, bScores.length);
  for (let i = 0; i < len; i++) {
    const a = aScores[i] ? 1 : 0;
    const b = bScores[i] ? 1 : 0;
    if (a > b) wins++;
    else if (a < b) losses++;
    else ties++;
  }
  const n = wins + losses;
  // Superiority p-value tests H1: P(a > b) > 0.5; non-inferiority loss-tail tests whether losses significantly exceed wins.
  const p = binomExactOneSided(wins, n);
  const pRegression = binomExactOneSided(losses, n);
  return { wins, losses, ties, n, p, pRegression, pNonInf: Number((1 - pRegression).toFixed(10)) };
}

export function holmBonferroni(entries, alpha = 0.05) {
  const withEff = entries.map((e) => ({
    ...e,
    iutOk: e.iutOk !== false,
    effectiveP: e.iutOk === false ? 1 : e.p,
  }));
  const sorted = [...withEff].sort((x, y) => x.effectiveP - y.effectiveP || x.id.localeCompare(y.id));
  const m = sorted.length;
  const thresholds = sorted.map((_, idx) => Number((alpha / (m - idx)).toFixed(10)));
  let rejectedPrefix = true;
  const adjusted = new Map();
  let runningMax = 0;
  sorted.forEach((entry, idx) => {
    const adj = Math.min(1, entry.effectiveP * (m - idx));
    runningMax = Math.max(runningMax, adj);
    const pass = rejectedPrefix && entry.effectiveP <= thresholds[idx] && entry.iutOk;
    if (!pass) rejectedPrefix = false;
    adjusted.set(entry.id, {
      id: entry.id,
      rawP: entry.p,
      p: entry.effectiveP,
      pHolm: Number(runningMax.toFixed(10)),
      threshold: thresholds[idx],
      iutOk: entry.iutOk,
      pass,
    });
  });
  return { m, allPass: entries.every((e) => adjusted.get(e.id)?.pass), results: entries.map((e) => adjusted.get(e.id)) };
}

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function interaction2x2Bootstrap(rows, valueKey = "passed", iterations = 10_000, seed = 20261220) {
  const byFamily = new Map();
  for (const r of rows) {
    const fam = r.family;
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push(r);
  }
  const deltas = rows.map((r) => ({
    family: r.family,
    delta:
      (Number(r.both?.[valueKey] ?? 0) - Number(r.teamOnly?.[valueKey] ?? 0)) -
      (Number(r.staticInd?.[valueKey] ?? 0) - Number(r.staticTeam?.[valueKey] ?? 0)),
  }));
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const pointEstimate = mean(deltas.map((d) => d.delta));
  const famLists = [...byFamily.keys()].sort().map((fam) => deltas.filter((d) => d.family === fam).map((d) => d.delta));
  const rng = seededRng(seed);
  const boot = [];
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    let count = 0;
    for (const list of famLists) {
      for (let j = 0; j < list.length; j++) {
        sum += list[Math.floor(rng() * list.length)];
        count++;
      }
    }
    boot.push(count ? sum / count : 0);
  }
  boot.sort((a, b) => a - b);
  return {
    mean: Number(pointEstimate.toFixed(6)),
    ci95: [Number(boot[Math.floor(iterations * 0.025)].toFixed(6)), Number(boot[Math.floor(iterations * 0.975)].toFixed(6))],
    n: rows.length,
    iterations,
  };
}

function summarizeArmCosts(taskResults) {
  const armNames = ["strong", "indOnly", "staticTeam", "staticInd", "teamOnly", "both"];
  const out = {};
  for (const arm of armNames) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let totalTokens = 0;
    let durationMs = 0;
    let calls = 0;
    let passed = 0;
    for (const r of taskResults) {
      const a = r[arm];
      if (!a) continue;
      inputTokens += a.inputTokens ?? 0;
      outputTokens += a.outputTokens ?? 0;
      cachedTokens += a.cachedTokens ?? 0;
      totalTokens += a.tokens ?? ((a.inputTokens ?? 0) + (a.outputTokens ?? 0));
      durationMs += a.durationMs ?? 0;
      calls += a.calls ?? 1;
      if (a.passed) passed += 1;
    }
    out[arm] = { tasks: taskResults.length, passed, inputTokens, outputTokens, cachedTokens, totalTokens, durationMs, calls };
  }
  return out;
}

function evaluateCore(taskResults, protectedId) {
  const byQuad = (q) => taskResults.filter((r) => r.quadrant === q);
  const q1 = byQuad("Q1");
  const q2 = byQuad("Q2");
  const q3 = byQuad("Q3");
  const q4Neg = byQuad("Q4-neg");
  const q4Solo = byQuad("Q4-solo");

  const h1 = pairedSignTest(q1.map((r) => r.staticInd.passed), q1.map((r) => r.staticTeam.passed));
  const h2Main = pairedSignTest(q2.map((r) => r.teamOnly.passed), q2.map((r) => r.strong.passed));
  const h2NonInf = pairedSignTest(q2.map((r) => r.teamOnly.passed), q2.map((r) => r.staticTeam.passed));
  const h3Comparisons = {
    vsStrong: pairedSignTest(q3.map((r) => r.both.passed), q3.map((r) => r.strong.passed)),
    vsIndOnly: pairedSignTest(q3.map((r) => r.both.passed), q3.map((r) => r.indOnly.passed)),
    vsStaticTeam: pairedSignTest(q3.map((r) => r.both.passed), q3.map((r) => r.staticTeam.passed)),
    vsTeamOnly: pairedSignTest(q3.map((r) => r.both.passed), q3.map((r) => r.teamOnly.passed)),
  };
  const h3NonInf = pairedSignTest(q3.map((r) => r.both.passed), q3.map((r) => r.staticInd.passed));
  const h3MaxP = Math.max(...Object.values(h3Comparisons).map((c) => c.p));

  const engineeringZeroRegression = {
    q2TeamVsStaticLosses: h2NonInf.losses,
    q2TeamVsStaticPass: h2NonInf.losses === 0,
    q3BothVsStaticIndLosses: h3NonInf.losses,
    q3BothVsStaticIndPass: h3NonInf.losses === 0,
  };

  const holm = holmBonferroni([
    { id: "H1_Q1_Individual", p: h1.p, iutOk: true },
    { id: "H2_Q2_Team_IUT", p: h2Main.p, iutOk: h2NonInf.losses === 0 },
    { id: "H3_Q3_Both_IUT", p: h3MaxP, iutOk: h3NonInf.losses === 0 },
  ]);

  // Exclude infra-error zero-token crashes from solo token-reduction numerator/denominator so crashes cannot inflate savings.
  const validSoloTokenRows = q4Solo.filter(
    (r) => !r.teamOnly?.infraError && !r.both?.infraError && !r.staticTeam?.infraError,
  );
  const soloTeamTokens = validSoloTokenRows.reduce((s, r) => s + (r.teamOnly.tokens ?? 0), 0);
  const soloBothTokens = validSoloTokenRows.reduce((s, r) => s + (r.both.tokens ?? 0), 0);
  const soloStaticTokens = validSoloTokenRows.reduce((s, r) => s + (r.staticTeam.tokens ?? 0), 0);
  const soloGate = {
    count: q4Solo.length,
    validTokenRows: validSoloTokenRows.length,
    teamAllCorrect: q4Solo.length > 0 && q4Solo.every((r) => r.teamOnly.passed),
    teamAllSingleSeat: q4Solo.length > 0 && q4Solo.every((r) => r.teamOnly.seats === 1),
    bothAllCorrect: q4Solo.length > 0 && q4Solo.every((r) => r.both.passed),
    bothAllSingleSeat: q4Solo.length > 0 && q4Solo.every((r) => r.both.seats === 1),
    tokenReductionVsStatic: soloStaticTokens > 0 ? Number((1 - soloTeamTokens / soloStaticTokens).toFixed(4)) : 0,
    bothTokenReductionVsStatic: soloStaticTokens > 0 ? Number((1 - soloBothTokens / soloStaticTokens).toFixed(4)) : 0,
    lossesVsStatic: pairedSignTest(q4Solo.map((r) => r.teamOnly.passed), q4Solo.map((r) => r.staticTeam.passed)).losses,
    bothLossesVsStatic: pairedSignTest(q4Solo.map((r) => r.both.passed), q4Solo.map((r) => r.staticTeam.passed)).losses,
  };
  soloGate.passed =
    soloGate.count === 4 &&
    soloGate.validTokenRows === 4 &&
    soloGate.teamAllCorrect &&
    soloGate.teamAllSingleSeat &&
    soloGate.tokenReductionVsStatic >= 0.5 &&
    soloGate.lossesVsStatic === 0 &&
    soloGate.bothAllCorrect &&
    soloGate.bothAllSingleSeat &&
    soloGate.bothTokenReductionVsStatic >= 0.5 &&
    soloGate.bothLossesVsStatic === 0;

  const negProtection = {
    count: q4Neg.length,
    indLossesVsStrong: pairedSignTest(q4Neg.map((r) => r.indOnly.passed), q4Neg.map((r) => r.strong.passed)).losses,
    staticIndLossesVsStatic: pairedSignTest(q4Neg.map((r) => r.staticInd.passed), q4Neg.map((r) => r.staticTeam.passed)).losses,
    bothLossesVsTeamOnly: pairedSignTest(q4Neg.map((r) => r.both.passed), q4Neg.map((r) => r.teamOnly.passed)).losses,
  };
  negProtection.passed =
    negProtection.count === 4 &&
    negProtection.indLossesVsStrong === 0 &&
    negProtection.staticIndLossesVsStatic === 0 &&
    negProtection.bothLossesVsTeamOnly === 0;

  // Irrelevant overhead check: on non-Individual quadrants (Q2, Q4-solo, Q4-neg), `both` token cost vs `teamOnly` must be <= +10%.
  const irrelTasks = taskResults.filter((r) => ["Q2", "Q4-solo", "Q4-neg"].includes(r.quadrant));
  const validIrrelRows = irrelTasks.filter((r) => !r.both?.infraError && !r.teamOnly?.infraError);
  const irrelTeamTokens = validIrrelRows.reduce((s, r) => s + (r.teamOnly?.tokens ?? 0), 0);
  const irrelBothTokens = validIrrelRows.reduce((s, r) => s + (r.both?.tokens ?? 0), 0);
  const overheadRatio = irrelTeamTokens > 0 ? Number(((irrelBothTokens - irrelTeamTokens) / irrelTeamTokens).toFixed(6)) : 0;
  const irrelevantOverhead = {
    count: irrelTasks.length,
    validRows: validIrrelRows.length,
    teamOnlyTokens: irrelTeamTokens,
    bothTokens: irrelBothTokens,
    overheadRatio,
    maxAllowed: 0.1,
    passed: irrelTasks.length === 16 && validIrrelRows.length === 16 && overheadRatio <= 0.1,
  };

  const cTeam3 = taskResults.find((r) => r.id === protectedId);
  const cTeam3Protection = cTeam3
    ? {
        present: true,
        rawJsonOnlyPassed: Boolean(cTeam3.teamOnly?.rawJsonValid && cTeam3.both?.rawJsonValid),
        skillNotTriggered: Boolean(!cTeam3.both?.skillTriggered && !cTeam3.staticInd?.skillTriggered),
        passed: Boolean(
          cTeam3.teamOnly?.passed &&
            cTeam3.both?.passed &&
            cTeam3.teamOnly?.rawJsonValid &&
            cTeam3.both?.rawJsonValid &&
            !cTeam3.both?.skillTriggered &&
            !cTeam3.staticInd?.skillTriggered,
        ),
      }
    : { present: false, rawJsonOnlyPassed: false, skillNotTriggered: false, passed: false };

  return {
    holm,
    details: { h1, h2Main, h2NonInf, h3Comparisons, h3NonInf },
    engineeringZeroRegression,
    soloGate,
    negProtection,
    irrelevantOverhead,
    cTeam3Protection,
    interactionAccuracy: interaction2x2Bootstrap([...q1, ...q2, ...q3, ...q4Neg], "passed"),
    costSummary: summarizeArmCosts(taskResults),
  };
}

export function evaluateReportA(taskResults, protectedId = "c-team-3") {
  const arms = ["strong", "indOnly", "staticTeam", "staticInd", "teamOnly", "both"];
  const isInfraFailure = (r) => arms.some((a) => r[a]?.infraError === true);
  let infraErrorCount = 0;
  const ittRows = taskResults.map((r) => {
    const cloned = { ...r };
    for (const a of arms) {
      if (cloned[a]?.infraError) {
        infraErrorCount++;
        cloned[a] = { ...cloned[a], passed: 0 };
      }
    }
    return cloned;
  });
  const ppRows = taskResults.filter((r) => !isInfraFailure(r));
  const excludedIds = taskResults.filter(isInfraFailure).map((r) => r.id);
  const itt = evaluateCore(ittRows, protectedId);
  const perProtocol = evaluateCore(ppRows, protectedId);

  const requiredByQuad = { Q1: 8, Q2: 8, Q3: 8, "Q4-neg": 4, "Q4-solo": 4 };
  const validByQuad = {};
  for (const q of Object.keys(requiredByQuad)) {
    validByQuad[q] = ppRows.filter((r) => r.quadrant === q).length;
  }
  const coveragePassed =
    taskResults.length === 32 &&
    excludedIds.length === 0 &&
    Object.entries(requiredByQuad).every(([q, req]) => validByQuad[q] === req);
  const sampleCoverage = {
    total: taskResults.length,
    validAllArms: ppRows.length,
    excludedInfraCount: excludedIds.length,
    excludedInfraIds: excludedIds,
    ratio: taskResults.length ? Number((ppRows.length / taskResults.length).toFixed(4)) : 0,
    validByQuad,
    requiredByQuad,
  };

  const gateFailures = [];
  if (!coveragePassed) {
    gateFailures.push(`report_a_incomplete_sample_coverage:${ppRows.length}/32(infraExcluded=${excludedIds.length})`);
  }
  if (!itt.holm.allPass) gateFailures.push("report_a_holm_failed");
  if (!itt.negProtection.passed) gateFailures.push("report_a_q4_neg_regression");
  if (!itt.soloGate.passed) gateFailures.push("report_a_solo_gate_failed");
  if (!itt.cTeam3Protection.passed) gateFailures.push("report_a_c_team_3_protection_failed");
  if (!itt.irrelevantOverhead.passed) {
    gateFailures.push(`report_a_both_irrelevant_overhead_exceeded:${itt.irrelevantOverhead.overheadRatio}`);
  }
  const gatePassed = gateFailures.length === 0;

  return {
    ...itt,
    itt,
    perProtocol: { ...perProtocol, excludedInfraIds: excludedIds, includedCount: ppRows.length },
    infraErrorCount,
    sampleCoverage,
    coveragePassed,
    gatePassed,
    gateFailures,
    notes: [
      "Report A n=8 Holm(m=3) math allows AT MOST 1 combined miss across Q1/Q2/Q3 (e.g. [8,8,7] passes; [8,7,7] fails 0.03516 > 0.025).",
      "individual-only (Helium) vs strong (Neon) is a cross-model-tier product comparison; pure Individual main effect is static-team+ind vs static-team and both vs team-only.",
      "ITT scores infra errors as 0; perProtocol excludes infra-error tasks for sensitivity disclosure; gatePassed fails if infra errors break required 32/32 sample coverage.",
    ],
  };
}

function normalizeReportBArmRepeats(armObj, expectedRepeats) {
  if (!armObj || typeof armObj !== "object") {
    return Array.from({ length: expectedRepeats }, (_, i) => ({
      repeat: i + 1,
      passed: false,
      infraError: false,
      timedOut: false,
      missingReceipt: true,
      reason: "missing_arm_receipt",
    }));
  }
  if (Array.isArray(armObj.repeatDetails)) {
    const out = armObj.repeatDetails.map((d, i) => ({
      repeat: Number.isInteger(d?.repeat) ? d.repeat : i + 1,
      passed: Boolean(d?.passed),
      infraError: Boolean(d?.infraError || armObj.infraError),
      timedOut: Boolean(d?.timedOut || armObj.timedOut),
      missingReceipt: Boolean(d?.missingReceipt || armObj.missingReceipt),
      reason: d?.reason ?? null,
    }));
    const seen = new Set(out.map((d) => d.repeat));
    for (let rep = 1; rep <= expectedRepeats; rep++) {
      if (!seen.has(rep)) {
        out.push({
          repeat: rep,
          passed: false,
          infraError: Boolean(armObj.infraError),
          timedOut: Boolean(armObj.timedOut),
          missingReceipt: true,
          reason: "missing_repeat_receipt",
        });
      }
    }
    return out.sort((a, b) => a.repeat - b.repeat);
  }
  const reps = Array.isArray(armObj.repeats) ? armObj.repeats : [];
  const infraArr = Array.isArray(armObj.infraErrors) ? armObj.infraErrors : [];
  const timedOutArr = Array.isArray(armObj.timedOuts) ? armObj.timedOuts : [];
  const missingArr = Array.isArray(armObj.missingReceipts) ? armObj.missingReceipts : [];
  const count = Math.max(expectedRepeats, reps.length, infraArr.length);
  return Array.from({ length: count }, (_, i) => ({
    repeat: i + 1,
    passed: i < reps.length ? Boolean(reps[i]) : false,
    infraError: Boolean(infraArr[i] || armObj.infraError),
    timedOut: Boolean(timedOutArr[i] || armObj.timedOut),
    missingReceipt: Boolean(missingArr[i] || armObj.missingReceipt || i >= reps.length),
    reason: null,
  }));
}

/**
 * Evaluate Report B using production `GAIN_SPEC` (`gain-gate.ts`):
 * - Deduplicates by `canonicalWorkRoot(row.workId ?? row.id)` so repeated roots can NEVER inflate `minPooled`.
 * - NEVER pushes infra-failed, timed-out, or missing-receipt repeats into `runs` as `0` (`false`).
 * - Counts a root as a valid complete pair ONLY when BOTH `baseline` and `both` have all `1..spec.repeats`
 *   valid non-infra business deliveries (`!infraError && !timedOut && !missingReceipt`).
 * - Passes ALL unique roots (`allCaseIds`) to production `judgeFamily` & `judgeImprovement` so coverage
 *   drops cleanly on any infra-incomplete root, plus enforces an explicit safety guard preventing `"proven"`
 *   whenever `validCompletePairs < spec.minPooled`, coverage < `spec.coverage`, or any root is incomplete due to infra.
 */
export function evaluateReportB(taskResults, specOverride = {}) {
  const spec = { ...GAIN_SPEC, ...specOverride };
  const dedupedByRoot = new Map();
  let duplicateRootsDropped = 0;
  for (const r of taskResults) {
    const rootKey = canonicalWorkRoot(String(r.workId ?? r.id));
    if (dedupedByRoot.has(rootKey)) {
      duplicateRootsDropped++;
      continue;
    }
    dedupedByRoot.set(rootKey, { ...r, rootKey });
  }
  const uniqueRows = [...dedupedByRoot.values()];
  const runs = [];
  const casesByFamily = new Map();
  const allCaseIds = [];
  const incompleteDueToInfraIds = [];

  let validCompletePairs = 0;
  let baselineInfraCount = 0;
  let bothInfraCount = 0;
  let totalTrials = 0;
  let baselineInfraErrors = 0;
  let bothInfraErrors = 0;

  const isValidDelivery = (d) => !d.infraError && !d.timedOut && !d.missingReceipt;
  const hasInfraIssue = (d) => Boolean(d.infraError || d.timedOut || d.missingReceipt);

  for (const r of uniqueRows) {
    const fam = String(r.family ?? "unknown");
    if (!casesByFamily.has(fam)) casesByFamily.set(fam, []);
    casesByFamily.get(fam).push(r.rootKey);
    allCaseIds.push(r.rootKey);

    const baseDetails = normalizeReportBArmRepeats(r.baseline, spec.repeats);
    const bothDetails = normalizeReportBArmRepeats(r.both, spec.repeats);

    totalTrials += baseDetails.length + bothDetails.length;
    const baseBadCount = baseDetails.filter(hasInfraIssue).length;
    const bothBadCount = bothDetails.filter(hasInfraIssue).length;
    baselineInfraErrors += baseBadCount;
    bothInfraErrors += bothBadCount;
    if (baseBadCount > 0) baselineInfraCount++;
    if (bothBadCount > 0) bothInfraCount++;

    const validBaseByRep = new Map();
    for (const d of baseDetails) {
      if (isValidDelivery(d) && d.repeat >= 1 && d.repeat <= spec.repeats && !validBaseByRep.has(d.repeat)) {
        validBaseByRep.set(d.repeat, d);
      }
    }
    const validBothByRep = new Map();
    for (const d of bothDetails) {
      if (isValidDelivery(d) && d.repeat >= 1 && d.repeat <= spec.repeats && !validBothByRep.has(d.repeat)) {
        validBothByRep.set(d.repeat, d);
      }
    }

    // NEVER push infra-failed / timed-out / missing-receipt repeats into `runs` as 0!
    for (const [rep, d] of validBaseByRep.entries()) {
      const b = d.passed ? 1 : 0;
      runs.push({
        case: r.rootKey,
        family: fam,
        arm: "parent",
        repeat: rep,
        hard: b,
        soft: 0,
        forbidden: {},
        fixed: b,
        deterministic: true,
      });
    }
    for (const [rep, d] of validBothByRep.entries()) {
      const c = d.passed ? 1 : 0;
      const baseMatch = validBaseByRep.get(rep);
      const b = baseMatch ? (baseMatch.passed ? 1 : 0) : 0;
      runs.push({
        case: r.rootKey,
        family: fam,
        arm: "candidate",
        repeat: rep,
        hard: c,
        soft: baseMatch ? c - b : 0,
        forbidden: {},
        fixed: c,
        deterministic: true,
      });
    }

    const rootComplete = validBaseByRep.size === spec.repeats && validBothByRep.size === spec.repeats;
    if (rootComplete) {
      validCompletePairs++;
    } else if (baseBadCount > 0 || bothBadCount > 0) {
      incompleteDueToInfraIds.push(String(r.id ?? r.rootKey));
    }
  }

  const families = [...casesByFamily.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fam, ids]) => prodJudgeFamily(fam, runs, ids, spec));
  prodHolm(families);
  const improvement = prodJudgeImprovement(runs, allCaseIds, spec);
  const prodVerdict = prodVerdictOf(families, spec, true, improvement, undefined, { deterministicOnly: true });

  const coverageRatio = uniqueRows.length > 0 ? validCompletePairs / uniqueRows.length : 0;
  const guardReasons = [];
  if (validCompletePairs < spec.minPooled) {
    guardReasons.push(`valid_complete_pairs_below_minPooled:${validCompletePairs}<${spec.minPooled}`);
  }
  if (uniqueRows.length === 0 || coverageRatio < spec.coverage) {
    guardReasons.push(`coverage_below_threshold:${validCompletePairs}/${uniqueRows.length}<${spec.coverage}`);
  }
  if (incompleteDueToInfraIds.length > 0) {
    guardReasons.push(
      `incomplete_pairs_due_to_infra:${incompleteDueToInfraIds.length}(${incompleteDueToInfraIds.slice(0, 5).join(",")})`,
    );
  }
  const guardTriggered = guardReasons.length > 0;
  const verdict =
    guardTriggered && prodVerdict.verdict !== "rejected"
      ? "not_proven"
      : guardTriggered
        ? "not_proven"
        : prodVerdict.verdict;
  const reasons = guardTriggered ? [...guardReasons, ...(prodVerdict.reasons ?? [])] : prodVerdict.reasons;

  return {
    spec: "GAIN_SPEC",
    totalRows: taskResults.length,
    uniqueRoots: uniqueRows.length,
    duplicateRootsDropped,
    completeTwoRepeatPairs: validCompletePairs,
    validCompletePairs,
    incompleteDueToInfraIds,
    baselineInfraCount,
    bothInfraCount,
    infraReliability: {
      totalTrials,
      baselineInfraErrors,
      bothInfraErrors,
    },
    meanGain: improvement.fixed === null ? 0 : Number(improvement.fixed.toFixed(6)),
    p: improvement.pFixed ?? 1,
    thresholds: {
      minPooled: spec.minPooled,
      mud: spec.mud,
      alpha: spec.alpha,
      repeats: spec.repeats,
      coverage: spec.coverage,
    },
    verdict,
    reasons,
    productionVerdict: prodVerdict,
  };
}

export function selfTestReportBInfraErrors() {
  const fams = ["A", "B", "C", "D"];
  const mkRow = (idx, baseReps, bothReps, baseInfra = [false, false], bothInfra = [false, false]) => ({
    id: `rb-self-${idx}`,
    workId: `work-rb-self-${idx}`,
    family: fams[idx % 4],
    baseline: {
      repeats: baseReps,
      infraErrors: baseInfra,
      repeatDetails: baseReps.map((p, r) => ({
        repeat: r + 1,
        passed: p,
        infraError: Boolean(baseInfra[r]),
        timedOut: false,
        missingReceipt: false,
        reason: baseInfra[r] ? "infra_error" : p ? "ok" : "probe_failed",
      })),
    },
    both: {
      repeats: bothReps,
      infraErrors: bothInfra,
      repeatDetails: bothReps.map((p, r) => ({
        repeat: r + 1,
        passed: p,
        infraError: Boolean(bothInfra[r]),
        timedOut: false,
        missingReceipt: false,
        reason: bothInfra[r] ? "infra_error" : p ? "ok" : "probe_failed",
      })),
    },
  });

  // 1) 5 business wins + 1 baseline infra error -> MUST be not_proven
  const fiveWinsOneBaseInfra = evaluateReportB(
    Array.from({ length: 30 }, (_, i) =>
      i < 5
        ? mkRow(i, [false, false], [true, true])
        : i === 5
          ? mkRow(i, [false, false], [true, true], [true, true], [false, false])
          : mkRow(i, [false, false], [false, false]),
    ),
  );
  // 2) 0 business wins + 6 baseline infra errors -> MUST be not_proven
  const zeroWinsSixBaseInfra = evaluateReportB(
    Array.from({ length: 30 }, (_, i) =>
      i < 6
        ? mkRow(i, [false, false], [true, true], [true, true], [false, false])
        : mkRow(i, [true, true], [true, true]),
    ),
  );
  // 3) 60/60 baseline infra errors -> MUST be not_proven
  const allBaseInfra = evaluateReportB(
    Array.from({ length: 30 }, (_, i) => mkRow(i, [false, false], [true, true], [true, true], [false, false])),
  );
  // 4) Mirror: 6 candidate infra errors (baseline passed) -> MUST be not_proven (not false rejection / not proven)
  const mirrorCandInfra = evaluateReportB(
    Array.from({ length: 30 }, (_, i) =>
      i < 6
        ? mkRow(i, [true, true], [false, false], [false, false], [true, true])
        : mkRow(i, [true, true], [true, true]),
    ),
  );
  // 5) Even 10 clean wins + 1 baseline infra error -> MUST still be not_proven (incomplete pair guard!)
  const tenWinsOneInfra = evaluateReportB(
    Array.from({ length: 30 }, (_, i) =>
      i < 10
        ? mkRow(i, [false, false], [true, true])
        : i === 10
          ? mkRow(i, [false, false], [true, true], [true, false], [false, false])
          : mkRow(i, [false, false], [false, false]),
    ),
  );
  // 6) Positive control: 10 clean wins, 0 infra -> MUST be proven
  const cleanTenWins = evaluateReportB(
    Array.from({ length: 30 }, (_, i) =>
      i < 10 ? mkRow(i, [false, false], [true, true]) : mkRow(i, [false, false], [false, false]),
    ),
  );

  const ok =
    fiveWinsOneBaseInfra.verdict === "not_proven" &&
    fiveWinsOneBaseInfra.validCompletePairs === 29 &&
    fiveWinsOneBaseInfra.baselineInfraCount === 1 &&
    zeroWinsSixBaseInfra.verdict === "not_proven" &&
    zeroWinsSixBaseInfra.validCompletePairs === 24 &&
    zeroWinsSixBaseInfra.baselineInfraCount === 6 &&
    allBaseInfra.verdict === "not_proven" &&
    allBaseInfra.validCompletePairs === 0 &&
    allBaseInfra.infraReliability.baselineInfraErrors === 60 &&
    mirrorCandInfra.verdict === "not_proven" &&
    mirrorCandInfra.validCompletePairs === 24 &&
    mirrorCandInfra.bothInfraCount === 6 &&
    tenWinsOneInfra.verdict === "not_proven" &&
    tenWinsOneInfra.validCompletePairs === 29 &&
    cleanTenWins.verdict === "proven" &&
    cleanTenWins.validCompletePairs === 30;

  return {
    ok,
    fiveWinsOneBaseInfra: { verdict: fiveWinsOneBaseInfra.verdict, validCompletePairs: fiveWinsOneBaseInfra.validCompletePairs },
    zeroWinsSixBaseInfra: { verdict: zeroWinsSixBaseInfra.verdict, validCompletePairs: zeroWinsSixBaseInfra.validCompletePairs },
    allBaseInfra: { verdict: allBaseInfra.verdict, validCompletePairs: allBaseInfra.validCompletePairs, baselineInfraErrors: allBaseInfra.infraReliability.baselineInfraErrors },
    mirrorCandInfra: { verdict: mirrorCandInfra.verdict, validCompletePairs: mirrorCandInfra.validCompletePairs, bothInfraCount: mirrorCandInfra.bothInfraCount },
    tenWinsOneInfra: { verdict: tenWinsOneInfra.verdict, validCompletePairs: tenWinsOneInfra.validCompletePairs },
    cleanTenWins: { verdict: cleanTenWins.verdict, validCompletePairs: cleanTenWins.validCompletePairs },
  };
}

export function selfTestReportAMath() {
  const mk = (id, family, quadrant, scores) => ({
    id,
    family,
    quadrant,
    strong: { passed: scores.strong, tokens: 1000, seats: 1 },
    indOnly: { passed: scores.indOnly, tokens: 1000, seats: 1 },
    staticTeam: { passed: scores.staticTeam, tokens: 3000, seats: 3 },
    staticInd: { passed: scores.staticInd, tokens: 3200, seats: 3 },
    teamOnly: {
      passed: scores.teamOnly,
      tokens: quadrant === "Q4-solo" ? 1000 : 2500,
      seats: quadrant === "Q4-solo" ? 1 : 3,
      ...(id === "c-team-3" ? { rawJsonValid: true } : {}),
    },
    both: {
      passed: scores.both,
      tokens: quadrant === "Q4-solo" ? 1050 : 2700,
      seats: quadrant === "Q4-solo" ? 1 : 3,
      ...(id === "c-team-3" ? { rawJsonValid: true, skillTriggered: false } : {}),
    },
  });
  const fams = ["A", "B", "C", "D"];
  const build = (q1Wins, q2Wins, q3Wins) => {
    const out = [];
    for (let i = 0; i < 8; i++) {
      const q1W = i < q1Wins;
      const q2W = i < q2Wins;
      const q3W = i < q3Wins;
      out.push(mk(`q1-${i}`, fams[i % 4], "Q1", { strong: 0, indOnly: q1W ? 1 : 0, staticTeam: q1W ? 0 : 1, staticInd: q1W ? 1 : 0, teamOnly: 0, both: q1W ? 1 : 0 }));
      out.push(mk(i === 5 ? "c-team-3" : `q2-${i}`, fams[i % 4], "Q2", { strong: q2W ? 0 : 1, indOnly: 0, staticTeam: q2W ? 1 : 0, staticInd: 1, teamOnly: q2W ? 1 : 0, both: 1 }));
      out.push(mk(`q3-${i}`, fams[i % 4], "Q3", { strong: q3W ? 0 : 1, indOnly: q3W ? 0 : 1, staticTeam: q3W ? 0 : 1, staticInd: q3W ? 1 : 0, teamOnly: q3W ? 0 : 1, both: q3W ? 1 : 0 }));
    }
    for (let i = 0; i < 4; i++) {
      out.push(mk(`neg-${i}`, fams[i], "Q4-neg", { strong: 1, indOnly: 1, staticTeam: 1, staticInd: 1, teamOnly: 1, both: 1 }));
      out.push(mk(`solo-${i}`, fams[i], "Q4-solo", { strong: 1, indOnly: 1, staticTeam: 1, staticInd: 1, teamOnly: 1, both: 1 }));
    }
    return out;
  };
  const passOneMiss = evaluateReportA(build(8, 8, 7));
  const failTwoMisses = evaluateReportA(build(8, 7, 7));
  const iutCascade = holmBonferroni([
    { id: "A_failed_iut", p: 0.0001, iutOk: false },
    { id: "B_valid", p: 0.0039, iutOk: true },
    { id: "C_valid", p: 0.0039, iutOk: true },
  ]);
  const iutSortedOk =
    iutCascade.results.find((r) => r.id === "A_failed_iut")?.p === 1 &&
    iutCascade.results.find((r) => r.id === "B_valid")?.pass === true &&
    iutCascade.results.find((r) => r.id === "C_valid")?.pass === true;
  const badBothSolo = build(8, 8, 8);
  const soloRow = badBothSolo.find((r) => r.quadrant === "Q4-solo");
  soloRow.both.tokens = 2900;
  const bothSoloBlocked = evaluateReportA(badBothSolo).soloGate.passed === false;
  return {
    oneCombinedMissPasses: passOneMiss.holm.allPass === true && passOneMiss.soloGate.passed === true && passOneMiss.cTeam3Protection.passed === true,
    twoCombinedMissesFails: failTwoMisses.holm.allPass === false,
    iutSortedLastVerified: iutSortedOk,
    bothSoloGateVerified: bothSoloBlocked,
    p8of8: binomExactOneSided(8, 8),
    p7of8: binomExactOneSided(7, 8),
  };
}
