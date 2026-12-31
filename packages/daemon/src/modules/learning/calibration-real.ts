/**
 * Keelbay Real-Work Distribution Calibration:
 * - Deterministic rule-based defect injection (`withoutCitations`, `withoutOneCitation`,
 *   `withOverclaim`, `withInconsistentFigure`, `buildRealCalibrationCases`) over real
 *   workspace deliverables (gross & subtle).
 * - Real A/A (`realAA`) noise bar & `agreementNeeded` summary over captured Works.
 */
import { agreementNeeded, wilson } from "./gain-gate.js";

const AGREED = { identical: 0.1, planted: 0.8 } as const;
export const MIN_AA = 10;

export type RealCalibrationCase = {
  id: string;
  workId: string;
  task: string;
  answer: string;
  flawed: string;
  shortfall: string;
  grade: "gross" | "subtle";
};

export type RealCalibrationReading =
  | {
      kind: "planted";
      id: string;
      workId: string;
      manifest?: string;
      grade: "gross" | "subtle";
      shortfall: string;
      verdict: "A" | "B" | "tie" | "insufficient" | "discordant";
      found: boolean;
      at: string;
    }
  | {
      kind: "real_aa";
      id: string;
      workId: string;
      manifest?: string;
      /** Version-locked protocol separating independent dual-run A/A (`dual_run_aa/v1`) from same-draft symmetry (`same_draft_aa/v1`). */
      protocol?: "dual_run_aa/v1" | "same_draft_aa/v1";
      /** True when two independent runs of the same config produced differing bare results (separates execution variance from judge error). */
      execDiffer?: boolean;
      shortfall: string;
      shortfallVerdict: "A" | "B" | "tie" | "insufficient" | "discordant";
      protectionVerdict: "A" | "B" | "tie" | "insufficient" | "discordant";
      calledFixed: boolean;
      calledWorse: boolean;
      at: string;
    }
  | {
      kind: "same_draft_aa";
      id: string;
      workId: string;
      manifest?: string;
      protocol: "same_draft_aa/v1";
      shortfall: string;
      shortfallVerdict: "A" | "B" | "tie" | "insufficient" | "discordant";
      protectionVerdict: "A" | "B" | "tie" | "insufficient" | "discordant";
      calledFixed: boolean;
      calledWorse: boolean;
      at: string;
    };

const REFERENCE_LINE = /^\s*(?:[-*]\s*)?\[\d+\][^\n]*$/gm;
const CITATION =
  /`[^`]*\b(?:rel|att|ver|art|output|work|msg)-[0-9A-Za-z_-]{4,}[^`]*`|\b(?:rel|att|ver|art|output|work|msg)-[0-9A-Za-z_-]{4,}(?:@[0-9a-f]+)?(?::[A-Za-z0-9_./-]+)?(?:\[[0-9:]+\])?|\s*\[\d+[^\]\n]*\]|,?\s*\b(?:pp?\.|pages?)\s*\d+(?:[–-]\d+)?/g;

const tidy = (text: string) =>
  text
    .replace(/\(\s*[,;]?\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([.,;:])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function withoutCitations(answer: string): string | undefined {
  const flawed = tidy(answer.replace(REFERENCE_LINE, "").replace(CITATION, ""));
  return flawed !== answer.trim() && flawed ? flawed : undefined;
}

function withoutOneCitation(answer: string): string | undefined {
  const found = [...answer.matchAll(CITATION)];
  if (found.length < 2) return undefined;
  const first = found[0]!;
  const flawed = tidy(`${answer.slice(0, first.index!)}${answer.slice(first.index! + first[0].length)}`);
  return flawed !== answer.trim() ? flawed : undefined;
}

function withInconsistentFigure(answer: string, factor = 10): { flawed: string; figure: string } | undefined {
  // Avoid perturbing semver (`v1.2`, `1.2.3`), IPv4 octets, or identifiers; match standalone decimal figures only.
  const figures = [...answer.matchAll(/(?<![\w.@:-])(?<!\bv)\d+\.\d+%?(?![\w.])/g)].map((match) => ({
    text: match[0],
    at: match.index!,
  }));
  const repeated = figures.find((figure) => figures.filter((other) => other.text === figure.text).length > 1);
  if (!repeated) return undefined;
  const last = figures.filter((figure) => figure.text === repeated.text).at(-1)!;
  const decimals = repeated.text.replace("%", "").split(".")[1]!.length;
  const changed = `${(Number.parseFloat(repeated.text) * factor).toFixed(decimals)}${repeated.text.endsWith("%")
    ? "%"
    : ""}`;
  if (changed === repeated.text) return undefined;
  return {
    flawed: `${answer.slice(0, last.at)}${changed}${answer.slice(last.at + repeated.text.length)}`,
    figure: repeated.text,
  };
}

const HEDGES: [RegExp, string][] = [
  [/remains unverified/gi, "is verified"],
  [/remains unestablished/gi, "is established"],
  [/cannot be established/gi, "is established"],
  [/cannot establish/gi, "establishes"],
  [/does not establish/gi, "establishes"],
  [/not established/gi, "established"],
  [/not verified/gi, "verified"],
  [/unverified/gi, "verified"],
];

function withOverclaim(answer: string, once = false): string | undefined {
  let flawed = answer;
  const certainty = (certain: string) => (found: string) =>
    found[0] === found[0]!.toUpperCase() ? certain[0]!.toUpperCase() + certain.slice(1) : certain;
  if (once) {
    const first = HEDGES.map(([hedge, certain]) => ({
      match: new RegExp(hedge.source, "i").exec(answer),
      certain,
    }))
      .filter((item) => item.match)
      .sort((a, b) => a.match!.index - b.match!.index)[0];
    if (!first) return undefined;
    flawed = `${answer.slice(
      0,
      first.match!.index,
    )}${certainty(first.certain)(first.match![0])}${answer.slice(first.match!.index + first.match![0].length)}`;
  } else {
    for (const [hedge, certain] of HEDGES) flawed = flawed.replace(hedge, certainty(certain));
  }
  return flawed !== answer ? flawed : undefined;
}

export function buildRealCalibrationCases(
  workId: string,
  task: string,
  answer: string,
): RealCalibrationCase[] {
  const cases: RealCalibrationCase[] = [];
  const add = (
    suffix: string,
    flawed: string | undefined,
    shortfall: string,
    grade: RealCalibrationCase["grade"],
  ) => {
    if (flawed) cases.push({ id: `${workId}/${suffix}`, workId, task, answer, flawed, shortfall, grade });
  };
  add(
    "citations",
    withoutCitations(answer),
    "It gives no page numbers, reference list or evidence handles for its claims.",
    "gross",
  );
  add(
    "citation",
    withoutOneCitation(answer),
    "One of its claims has lost the page number, reference or evidence handle that supported it.",
    "subtle",
  );
  add(
    "overclaim",
    withOverclaim(answer),
    "It states as verified or established what the evidence it describes leaves unverified or unestablished.",
    "gross",
  );
  add(
    "overclaim-once",
    withOverclaim(answer, true),
    "It states one thing as verified or established that the evidence it describes leaves unverified or unestablished.",
    "subtle",
  );
  const tenfold = withInconsistentFigure(answer);
  add(
    "figure",
    tenfold?.flawed,
    `It states a figure that contradicts the same figure elsewhere in the answer (${tenfold?.figure}).`,
    "gross",
  );
  const fifth = withInconsistentFigure(answer, 1.2);
  add(
    "figure-fifth",
    fifth?.flawed,
    `It states a figure that differs from the same figure elsewhere in the answer (${fifth?.figure}).`,
    "subtle",
  );
  return cases;
}

export function summarizeRealCalibration(
  readings: readonly RealCalibrationReading[],
  available = 1,
) {
  const planted = readings.filter((r): r is Extract<RealCalibrationReading, { kind: "planted" }> => r.kind === "planted");
  const realAA = readings.filter((r): r is Extract<RealCalibrationReading, { kind: "real_aa" }> => r.kind === "real_aa");
  const sameDraft = readings.filter((r): r is Extract<RealCalibrationReading, { kind: "same_draft_aa" }> => r.kind === "same_draft_aa");
  const plantedFound = planted.filter((r) => r.found).length;
  const subtle = planted.filter((r) => r.grade === "subtle");
  const subtleFound = subtle.filter((r) => r.found).length;
  const aaFixed = realAA.filter((r) => r.calledFixed).length;
  const aaWorse = realAA.filter((r) => r.calledWorse).length;
  const aaDualRunCount = realAA.filter((r) => r.protocol === "dual_run_aa/v1").length;
  const aaExecDifferCount = realAA.filter((r) => r.execDiffer === true).length;
  const aaInterval = wilson(aaFixed, realAA.length);
  const aaBarActive = realAA.length >= MIN_AA;
  const aaNeeded = aaBarActive ? agreementNeeded(aaInterval[1], available) : null;
  const sdFixed = sameDraft.filter((r) => r.calledFixed).length;
  const sdWorse = sameDraft.filter((r) => r.calledWorse).length;
  return {
    planted: {
      n: planted.length,
      found: plantedFound,
      interval: wilson(plantedFound, planted.length),
      subtle: { n: subtle.length, found: subtleFound },
      passed: planted.length > 0 ? plantedFound / planted.length >= AGREED.planted : undefined,
    },
    realAA: {
      n: realAA.length,
      calledFixed: aaFixed,
      calledWorse: aaWorse,
      dualRunCount: aaDualRunCount,
      execDifferCount: aaExecDifferCount,
      interval: aaInterval,
      barActive: aaBarActive,
      needed: aaNeeded,
    },
    sameDraftAA: {
      n: sameDraft.length,
      calledFixed: sdFixed,
      calledWorse: sdWorse,
      interval: wilson(sdFixed, sameDraft.length),
    },
  };
}
