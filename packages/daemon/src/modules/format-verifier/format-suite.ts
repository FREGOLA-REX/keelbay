import { documentText } from "@keelbay/core";
import type { Host } from "../host.js";
import { requireThat } from "../host.js";
import type { AssetVersion, Source } from "../learning/asset-contract.js";
import type { TestHarness } from "../learning/evaluation.js";
import { individualSample as parse, sample } from "../learning/evaluation.js";
import type { WorkService } from "../work.js";
import { changedScreen, checkedContrast, fieldContrast, fields, readFields, review, type FieldFinding } from "./fields.js";
import { reportSections, reviewReport, sections, type SectionFinding } from "./sections.js";

export function materialOf(text: string) {
  try {
    const draft = JSON.parse(documentText(text));
    return draft && typeof draft === "object" && !Array.isArray(draft)
      ? Object.entries(draft).sort(([a], [b]) => a.localeCompare(b))
      : draft;
  } catch {
    return text.trim();
  }
}

function individualExample(source: Source) {
  const raw = source.record.text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentText(raw));
  } catch {
    /* report */
  }
  const item = sample.safeParse(parsed);
  const draft = item.success ? item.data.draft : raw;
  const kind: "playbook" | "skill" = typeof readFields(draft, new Set()) === "string" ? "playbook" : "skill";
  if (!item.success) {
    requireThat(
      raw.length <= 3000 && (kind === "skill" || reportSections(draft).headingSeen),
      "invalid_training_draft",
      422,
    );
    if (parsed && typeof parsed === "object")
      requireThat(
        !("answers" in parsed && "objective" in parsed && "expected" in parsed),
        "invalid_training_draft",
        422,
      );
  }
  return {
    kind, material: materialOf(draft), labelled: item.success,
    contrast: kind === "skill" ? fieldContrast(draft) : undefined,
  };
}
export type CheckDetails = { fields: FieldFinding[]; sections: SectionFinding[] };
export function checkDraft(kind: string, draft: string, v?: AssetVersion, details?: CheckDetails) {
  const verifier = v?.content ? JSON.parse(v.content).verifier : undefined;
  if (!verifier) return [];
  return kind === "playbook"
    ? reviewReport(draft, sections.parse(verifier), details?.sections)
    : review(draft, fields.parse(verifier), details?.fields);
}

// These labelled drafts measure the optional mechanical contract only.
// They cannot grant a learned version permission to run.
export function formatSuite(host: Host): TestHarness {
  return {
      mode: "individual",
      applicable: (v) => !!JSON.parse(v.content).verifier && (!v.study || v.id.startsWith("trial:")),
      operation: "individual_review",
      activity(v, roots) {
        const work = host.service<WorkService>("work")!;
        // A reviewer often checks a proposed answer and then submits a
        // decision. Neither side is evidence of checking the other.
        const checkedInputs = { passed: 0, flagged: 0, unconfirmed: 0 };
        const checkedOutputs = { ...checkedInputs };
        const count = (totals: typeof checkedInputs, size: number, matches: { verdict: "pass" | "flag" }[]) => {
          totals.unconfirmed += size - matches.length;
          for (const m of matches) {
            if (m.verdict === "pass") totals.passed++;
            else totals.flagged++;
          }
        };
        let calls = 0,
          checked = 0,
          declaredWithCheck = 0,
          acceptedWithCheck = 0;
        for (const r of roots) {
          if (!r.calls.size) continue;
          checked++;
          for (const count of r.calls.values()) calls += count;
          const usedCheck = (a: string) => r.used.has(a) && r.calls.has(a);
          if ([...r.used].some(usedCheck)) declaredWithCheck++;
          if (!r.view || !("accepted" in r.view) || !r.view.accepted) continue;
          const selected = r.view.accepted.attemptIds.filter(usedCheck);
          if (!selected.length) continue;
          acceptedWithCheck++;
          for (const { attempt } of r.view.steps) {
            if (!attempt?.items || !selected.includes(attempt.id)) continue;
            const evidence = work.evidence.formatChecks(attempt).find((check) => check.version === v.id);
            count(checkedInputs, attempt.inputs.length, evidence?.inputs ?? []);
            count(checkedOutputs, attempt.items.length, evidence?.outputs ?? []);
          }
        }
        return {
          calls,
          checked,
          declaredWithCheck,
          acceptedWithCheck,
          ...(acceptedWithCheck ? { checkedInputs, checkedOutputs } : {}),
        };
      },
      example: individualExample,
      version: "individual/v1",
      environment: (v) => ({
        readers: v.readers,
        collaboration: "frozen_single_draft",
        baseline: v.kind === "skill" ? "json-object/v1" : "no-required-sections/v1",
      }),
      profile(source, v, exact) {
        const item = parse(source);
        const verifier = v.content ? JSON.parse(v.content).verifier : undefined;
        const contrast = exact && v.kind === "skill" ? fieldContrast(item.draft) : undefined;
        return {
          material: materialOf(item.draft), profile: item.expected, contrast,
          distinction: contrast && verifier ? checkedContrast(contrast, fields.parse(verifier)) : undefined,
        };
      },
      legacyCompatible(source, v, prior, result) {
        const { draft, expected } = parse(source);
        if (changedScreen(v, [draft])) return false;
        // An already rejected draft cannot become acceptable under stricter
        // rules. This fact survives erasure of an old baseline's content.
        const rejected = result && result.baseline === (expected === "flag");
        return !prior || rejected || !changedScreen(prior, [draft]);
      },
      evaluate(source, v, prior) {
        const test = parse(source);
        const score = (version?: AssetVersion) => {
          // Baseline for mechanical skill format checks without a prior version is json-object/v1.
          if (!version && v.kind === "skill") {
            return (typeof readFields(test.draft, new Set()) === "string" ? "flag" : "pass") === test.expected;
          }
          return (checkDraft(v.kind, test.draft, version).length ? "flag" : "pass") === test.expected;
        };
        return { baseline: score(prior), candidate: score(v), protected: test.protected, critical: !!test.critical };
      },
      qualify(rows, v) {
        for (const reader of v.readers) {
          const own = rows.filter((x) => x.actor === reader.id);
          if (!own.some((r) => r.profile === "pass" && r.protected) || !own.some((r) => r.profile === "flag"))
            return "positive_and_negative_required";
        }
        if (rows.some((r) => !r.candidate)) return "unresolved_error";
      },
    };
}
