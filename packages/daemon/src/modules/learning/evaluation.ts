import { documentText, put, type UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { changedScreen } from "../format-verifier/fields.js";
import { id, requireThat, text, type Host } from "../host.js";
import type { WorkService } from "../work.js";
import type { AssetVersion, Source } from "./asset-contract.js";
import type { Job } from "./background.js";
import type { Registry } from "./registry.js";
import { contract, facts, memberIds } from "./team-policy.js";
import { material } from "./team-selection.js";

export type EvaluationMode = "individual" | "team";
export type Score = {
  baseline: boolean;
  candidate: boolean;
  protected: boolean;
  critical: boolean;
  controls?: Record<string, boolean>;
  selected?: string;
  flagged?: string[];
  candidates?: string[];
  best?: number;
  loss?: number | null;
};
const labelSchema = z.strictObject({
  expected: z.enum(["pass", "flag"]),
  protected: z.boolean(),
  critical: z.boolean().optional(),
});
export type Label = z.output<typeof labelSchema>;
export type Case = {
  label?: Label;
  grant: string;
  actor: string;
  origin: string;
  root: string;
  material: string;
  contrast?: string;
  profile: string;
};
export type Result = Case & Score;
export type Replay = {
  source: string;
  actor: string;
  epoch: number;
  membership?: number;
  grants: string[];
  environment: string;
};
export type ObservedWork = {
  used: ReadonlySet<string>;
  calls: ReadonlyMap<string, number>;
  view?: ReturnType<WorkService["view"]>;
};
export type EvaluationHistory = {
  known(material: string, at: string): boolean;
  baselineHash: string;
};
export type AlternativeComparison = {
  rules: number;
  strongest: number;
  tied: number;
  ahead: number;
  unseen?: {cases:number;strongest:number;candidate:number}
};
export type TestHarness = {
  operation?: string;
  activity: (v: AssetVersion, roots: ObservedWork[], history: () => EvaluationHistory) => object;
  mode: EvaluationMode;
  version: string;
  environment: (v: AssetVersion) => unknown;
  example: (source: Source) => {
    kind: "team" | "skill" | "playbook";
    material: unknown;
    contrast?: unknown;
    labelled: boolean;
    members?: string[];
  };
  // The evaluator sees frozen owner labels. The method receives only its
  // inputs; it has no ability to supply a score, invoke providers or edit a case.
  profile: (source: Source, v: AssetVersion, exact: boolean) => {
    material: unknown;
    profile: string;
    contrast?: unknown;
    distinction?: unknown;
  };
  legacyCompatible: (source: Source, v: AssetVersion, prior?: AssetVersion, result?: Result) => boolean;
  // Run before the immutable cases are stored. Live authority and case
  // identity are rechecked separately on every job step and subsequent use.
  validateCases?: (sources: Source[], v: AssetVersion) => void;
  evaluate: (source: Source, v: AssetVersion, baseline?: AssetVersion) => Score;
  comparisons?: (results: Result[], v: AssetVersion) => { label: string; count: number }[];
  alternatives?: (v: AssetVersion) => {
    hash: string;
    compare: (results: Result[]) => AlternativeComparison
  } | undefined;
  applicable?: (version: AssetVersion) => boolean;
  qualify: (results: Result[], v: AssetVersion, alternatives?: AlternativeComparison) => string | undefined;
};
export const evaluateSchema = z.strictObject({
  version: id,
  hash: id,
  grants: z.array(id).min(3).max(96),
  labels: z.record(id, labelSchema).optional(),
});

function registerEvaluationTools(host: Host, mode: EvaluationMode, api: {
  examples: (grants: string[]) => unknown;
  enroll: (input: z.output<typeof evaluateSchema>) => unknown;
  report: (id: string) => unknown;
}) {
  const owner = (actor: string) => actor === "user";
  host.tool(
    "keelbay_" + mode + "_examples",
    "List compatible examples among authorized owner messages. Return eligibility metadata only, never drafts or answers.",
    z.strictObject({ grants: z.array(id).min(1).max(96) }),
    true,
    (_, i) => api.examples(i.grants),
    owner,
  );
  host.tool(
    "keelbay_" + mode + "_evaluate",
    "Freeze independent owner-labelled test cases and compare the exact proposed method with its previous version. Runs locally under the daily quota.",
    evaluateSchema,
    false,
    (_, i) => api.enroll(i),
    owner,
  );
  host.tool(
    "keelbay_" + mode + "_report",
    "Inspect frozen controls and separate evidence from actual work for one exact version. Neither delivery nor acceptance proves correctness.",
    z.strictObject({ version: id }),
    true,
    (_, i) => api.report(i.version),
    owner,
  );
}

export const sample = z.strictObject({
  draft: z.string().max(3000),
  expected: z.enum(["pass", "flag"]),
  protected: z.boolean(),
  critical: z.boolean().optional(),
});
export function individualSample(source: Source) {
  let value;
  try {
    value = JSON.parse(documentText(source.record.text));
  } catch {
    throw Error("invalid_individual_sample");
  }
  const result = sample.safeParse(value);
  requireThat(result.success, "invalid_individual_sample", 422);
  return result.data;
}
export const example = z.strictObject({
  objective: text,
  facts: facts.default({}),
  protected: z.boolean(),
  critical: z.boolean().optional(),
  expected: text,
  answers: z.record(id, z.array(text).min(2).max(4)),
});
export const planningSample = example.omit({ expected:true, answers:true }).extend({
  members: memberIds,
  expectedPlan: contract.pick({mode:true,review:true}).extend({primary:id.nullable()}),
});
export type PlanSample = z.output<typeof planningSample>;
export function planSample(s: Source) {
  try { return planningSample.safeParse(JSON.parse(s.record.text)).data; }
  catch { return undefined; }
}
export function teamExample(s: Source) {
  let raw;
  try {
    raw = JSON.parse(s.record.text);
  } catch {
    throw Error("invalid_team_case");
  }
  const parsed = example.safeParse(raw);
  requireThat(parsed.success, "independent_score_required", 422);
  return parsed.data;
}

export function firstAnswers(row: z.output<typeof example>) {
  return Object.values(row.answers).map(a => a[0]!);
}

export type Run = {
  // Bound to the evaluation, not the continued presence of retired rules.
  inputContract?: "json-source/v1" | "team-contrast/v1" | "team-contrast/v2";
  alternativesHash?: string;
  alternativeComparison?: AlternativeComparison;
  baselineEquivalent?: true;
  replay?: Replay;
  version: string;
  candidateHash: string;
  baselineHash: string;
  environment: string;
  cases: Case[];
  training?: { root: string; material?: string }[];
  results: Result[];
  startedAt: string;
  finishedAt?: string;
  jobId?: string;
  verdict?: "passed" | "failed";
  reason?: string;
};

// Learning owns the records even when the evaluator that produced them
// is switched off or absent. Keep a single lazy table per evaluation mode.
export class EvaluationRecords {
  private readonly tables = new Map<EvaluationMode, Map<string, Run>>();
  constructor(private readonly registry: Registry) {}

  records(mode: EvaluationMode) {
    let rows = this.tables.get(mode);
    if (!rows) {
      rows = this.registry.host.store.records<Run>("learning.eval." + mode);
      this.tables.set(mode, rows);
    }
    return rows;
  }
  save(tx: UnitOfWork, mode: EvaluationMode, run: Run) {
    this.registry.host.store.putRecord(tx, "learning.eval." + mode, run.version, run);
    put(tx, this.records(mode), run.version, run);
  }

  // At erasure time only the baseline half of a legacy comparison is
  // about to become unverifiable. Record equivalence in the same transaction.
  // This never runs an evaluator, grants access or changes an outcome.
  preserve(tx: UnitOfWork, check: AssetVersion, prior: AssetVersion, versions: AssetVersion[]) {
    if (prior.mode === "memory") return;
    for (const next of versions) {
      if (next.redacted || next.baseline !== prior.id || next.transferFrom === prior.id) continue;
      const run = this.records(prior.mode).get(next.id);
      if (!run || run.inputContract || run.baselineEquivalent || run.baselineHash !== prior.hash ||
          run.candidateHash !== next.hash) continue;
      if (this.equivalent(run, prior.mode, check))
        this.save(tx, prior.mode, { ...run, baselineEquivalent: true });
    }
  }

  private equivalent(run: Run, mode: EvaluationMode, check: AssetVersion) {
    try {
      return run.cases.every(c => {
        const source = this.registry.context.learningSource(c.grant, true);
        if (source.origin !== c.origin || source.actor !== c.actor) return false;
        const answers = mode === "team"
          ? firstAnswers(teamExample(source))
          : [c.label ? source.record.text : individualSample(source).draft];
        return !changedScreen(check, answers);
      });
    } catch {
      // Unavailable inputs cannot create a proof or prevent cleanup.
      return false;
    }
  }
}

// Local comparisons and model replays have separate, immutable evidence
// owners. Project only overlap checks and aggregate outcomes across teams.
type TransferInput = {root:string;material?:string};
function transferEvidence(reg:Registry,runs:ReadonlyMap<string,Run>,id:string) {
  const source=reg.version(id);
  requireThat(source?.mode==="team","transfer_unavailable");
  if(!source.study){
    const run=runs.get(id);
    requireThat(run?.verdict==="passed","transfer_unavailable");
    return {
      results:run.results,
      known:(row:TransferInput)=>[...(run.training??[]),...run.cases].some(p=>
        p.root===row.root || !!p.material && p.material===row.material),
    };
  }
  // Never fall back to an owner-labelled run attached to a Curator
  // candidate. Only its qualified real replay can furnish the comparison.
  const replay=reg.curator.replay;
  const report=replay.report(id);
  requireThat(report.qualified,"transfer_unavailable");
  const roots=new Set<string>();
  const materials=new Set<string>();
  for(const set of [report.ticket.set,...report.ticket.protections]){
    for(const slot of replay.sets.get(set).cases){
      roots.add(slot.root);
      materials.add(fingerprint(material(replay.sets.open(slot).task)));
    }
  }
  return {
    results:report.results.filter(r=>r.control==="base").map(r=>({
      baseline:r.before===true,candidate:r.after===true,protected:r.partition==="protection",
    })),
    known:(row:TransferInput)=>roots.has(fingerprint(row.root)) || !!row.material&&materials.has(row.material),
  };
}

function requireIndependentTransfer(reg:Registry,runs:ReadonlyMap<string,Run>,source:string,
  training:TransferInput[],cases:Case[]) {
  const seen=new Set<string>();
  for(let id:string|undefined=source;id;id=reg.version(id)?.transferFrom){
    requireThat(!seen.has(id),"transfer_unavailable");
    seen.add(id);
    const prior=transferEvidence(reg,runs,id);
    requireThat(!training.some(prior.known),"source_training_overlap",422);
    requireThat(!cases.some(prior.known),"source_evaluation_overlap",422);
  }
}

const correct = (r: Pick<Result,"candidate"|"baseline"|"protected">[]) => ({
  cases: r.length,
  baseline: r.filter((x) => x.baseline).length,
  candidate: r.filter((x) => x.candidate).length,
  protected: r.filter((x) => x.protected).length,
  regressions: r.filter((x) => x.baseline && !x.candidate).length,
});

function evaluationReport(
  id: string, registry: Registry, runs: ReadonlyMap<string, Run>, suite: TestHarness,
  recorded: (scope: "training" | "cases") => Pick<EvaluationHistory, "known">,
  subject: (id: string) => AssetVersion | undefined, current: (v: AssetVersion, run: Run) => boolean,
) {
  /** Later experiments must not erase earlier observations. Compare the
   * review time with the first enrollment, never the current wall clock. */
  function history(v: AssetVersion): EvaluationHistory {
    const training = recorded("training");
    const cases = recorded("cases");
    return {
      known: (material, at) => training.known(material, at) || cases.known(material, at),
      baselineHash: runs.get(v.id)!.baselineHash,
    };
  }
  function observations(v: AssetVersion) {
    const host = registry.host;
    const roots = host.store.provenance.observations(v.id, suite.operation);
    const work = host.service<WorkService>("work");
    let declared = 0,
      accepted = 0;
    const details: ObservedWork[] = [];
    for (const [id, facts] of roots) {
      const view = work?.view("user", id);
      details.push({ ...facts, view });
      if (!facts.used.size) continue;
      declared++;
      if (view && "accepted" in view && view.accepted?.attemptIds.some((a) => facts.used.has(a))) accepted++;
    }
    return {
      observations: { supplied: roots.size, declared, accepted: work ? accepted : null },
      activity: work ? suite.activity(v, details, () => history(v)) : undefined,
    };
  }
  function report(id: string) {
    const v = subject(id),
      run = runs.get(id);
    if (run?.replay && !v) return { version: id, status: "invalidated" };
    requireThat(v && v.mode === suite.mode, "unavailable", 404);
    if (!run) return { version: id, status: "not_evaluated" };
    if (!registry.supported(v) || !registry.host.checkOnce(run, () => current(v, run)))
      return { version: id, status: "invalidated" };
    const readers = v.readers.map((t) => ({ actor: t.id, ...correct(run.results.filter((x) => x.actor === t.id)) }));
    const job = run.jobId ? registry.runtime.job(run.jobId) : undefined;
    const status = run.verdict ?? (job?.state === "cancelled" || job?.state === "failed" ? job.state : "pending");
    const { training: _training, alternativesHash: _alternativesHash, ...visible } = run;
    return {
      ...visible,
      status,
      readers,
      summary: correct(run.results),
      comparisons: suite.comparisons?.(run.results, v),
      ...(v.transferFrom ? { sourceComparison: correct(transferEvidence(registry,runs,v.transferFrom).results) } : {}),
      ...(run.replay ? {} : observations(v)),
    };
  }
  return report(id);
}

const contrast = (run:Run)=>run.inputContract==="team-contrast/v1" || run.inputContract==="team-contrast/v2";
const exactInputs = (run: Run) => run.inputContract === "json-source/v1" || contrast(run);

// Distinguish examples within a set. Never use this finer identity for
// holdout separation, fresh evidence, transfer or proof of independence.
const exampleKey = (
  material: string,
  distinction?: unknown,
) => distinction ? material + "/" + fingerprint(distinction) : material;

export class Evaluation {
  private readonly runs: ReadonlyMap<string, Run>;
  constructor(
    private readonly registry: Registry,
    private readonly suite: TestHarness,
  ) {
    this.runs = registry.evaluations.records(suite.mode);
  }
  cases(version: string): readonly Case[] {
    return this.runs.get(version)?.cases ?? [];
  }
  private save(tx: UnitOfWork, run: Run) {
    this.registry.evaluations.save(tx, this.suite.mode, run);
  }
  private environment(v: AssetVersion) {
    return fingerprint([this.suite.version, this.suite.environment(v)]);
  }
  private labelled(source: Source, label?: Label): Source {
    if (label) {
      requireThat(
        this.suite.mode === "individual" && !this.suite.example(source).labelled,
        "outcome_already_recorded",
        422,
      );
    }
    return label
      ? { ...source, record: { ...source.record, text: JSON.stringify({ ...label, draft: source.record.text }) } }
      : source;
  }
  private ownerSource(grant: string) {
    const source = this.registry.context.learningSource(grant, true);
    const message = source.record.messageId && this.registry.host.sourceMessage(source.record.messageId);
    requireThat(
      message &&
        message.senderId === "user" &&
        message.source === "user" &&
        !message.causalParentIds.length &&
        !source.parents.length,
      "independent_owner_case_required",
      422,
    );
    return { source, root: message.traceId };
  }

  // Keep holdout material independent across versions, readers and scopes:
  // copying a known answer to a new grant cannot make it a fresh example.
  private recorded(partition: "training" | "cases") {
    const roots = new Set<string>(),
      materials = new Map<string, string>();
    const include = ({ root, material }: { root: string; material?: string }, at = "") => {
      roots.add(root);
      if (material && (!materials.has(material) || at < materials.get(material)!)) materials.set(material, at);
    };
    for (const run of this.runs.values()) for (const item of run[partition] ?? []) include(item, run.startedAt);
    return {
      include,
      has: (root: string, material?: string) => roots.has(root) || (!!material && materials.has(material)),
      known: (material: string, at: string) => materials.has(material) && materials.get(material)! <= at,
    };
  }
  private examples(grants: string[]) {
    if (!this.registry.runtime.enabled(this.suite.mode)) return [];
    const holdout = this.recorded("cases");
    const training = this.recorded("training");
    return [...new Set(grants)].flatMap((id) => {
      try {
        const { source, root } = this.ownerSource(id);
        const { kind, material, labelled, members } = this.suite.example(source);
        const key = fingerprint(material);
        return [{ id, kind, labelled, members, holdout: holdout.has(root, key), trained: training.has(root, key) }];
      } catch {
        // Stale, incompatible and unauthorized sources reveal no metadata.
        return [];
      }
    });
  }
  training(grants: string[], labels?: Record<string, Label>) {
    const holdout = this.recorded("cases");
    const roots = new Set<string>(),
      materials = new Set<string>();
    requireThat(!labels || Object.keys(labels).every((k) => grants.includes(k)), "unexpected_label", 422);
    return grants.map((grant) => {
      const { source, root } = this.ownerSource(grant);
      const input = this.labelled(source, labels?.[grant]);
      const item = this.suite.example(input);
      requireThat(item.labelled, "invalid_individual_sample", 422);
      const key = fingerprint(item.material);
      requireThat(!holdout.has(root, key), "training_overlap", 422);
      const identity = exampleKey(key, item.contrast);
      requireThat(!roots.has(root) && !materials.has(identity), "duplicate_training_case", 422);
      roots.add(root);
      materials.add(identity);
      return input;
    });
  }

  private readCase(v: AssetVersion, g: string, label?: Label, exact = true) {
    const current = this.ownerSource(g);
    const source = this.labelled(current.source, label);
    requireThat(
      !v.support.includes(source.origin) &&
        v.readers.some((t) => t.id === source.actor) &&
        source.projectId === (v.scope.kind === "project" ? v.scope.id : v.teamProject?.id),
      "independent_owner_case_required",
      422,
    );
    const { material, profile, contrast, distinction } = this.suite.profile(source, v, exact);
    const sample: Case = {
      label,
      origin: source.origin,
      root: current.root,
      grant: g,
      actor: source.actor,
      profile,
      material: fingerprint(material),
      ...(contrast ? { contrast: fingerprint(contrast) } : {}),
    };
    return { sample, source, distinction };
  }
  private current(v: AssetVersion, run: Run, evidenceOnly = false) {
    try {
      if (
        v.hash !== run.candidateHash ||
        v.mode !== this.suite.mode ||
        (!evidenceOnly && this.environment(v) !== run.environment)
      )
        return false;
      const prior = run.baselineHash !== "builtin" && v.baseline ? this.registry.version(v.baseline) : undefined;
      if (run.baselineHash !== (prior?.hash ?? "builtin")) return false;
      const exact = exactInputs(run);
      if (contrast(run) &&
        (!this.suite.alternatives || !run.alternativesHash ||
          (run.verdict && !run.alternativeComparison))) return false;
      if (run.inputContract==="team-contrast/v2" && run.verdict && !run.alternativeComparison?.unseen)return false;
      if (run.inputContract && !exact) return false;
      const baseline = run.baselineEquivalent ? undefined : prior;
      return run.cases.every((c, i) => {
        const { sample, source } = this.readCase(v, c.grant, c.label, exact);
        return fingerprint(sample) === fingerprint(c) &&
          (exact || this.suite.legacyCompatible(source, v, baseline, run.results[i]));
      });
    } catch {
      return false;
    }
  }
  // A relocation is an independent evaluation of an existing immutable
  // method on one new reader. Keep the inputs, never a second method body.
  private subject(id: string, replay = this.runs.get(id)?.replay): AssetVersion | undefined {
    if (!replay) return this.registry.version(id);
    const v = this.registry.version(replay.source);
    const s = this.registry.host.bus.sessions.get(replay.actor);
    if (!v || !s || !this.registry.portable(v) || this.registry.environment(s) !== replay.environment) return;
    return {
      ...v,
      id,
      baseline: undefined,
      grants: replay.grants,
      scope: v.scope.kind === "session" ? { kind: "session", id: s.id } : v.scope,
      readers: [{ id: s.id, epoch: replay.epoch, membership: replay.membership }],
    };
  }
  private replayKey(replay: Replay) {
    return "trial:" + fingerprint(replay);
  }
  recheck(replay: Replay, cases: string[]) {
    const key = this.replayKey(replay) + ":" + fingerprint(cases);
    const v = this.subject(key, replay);
    requireThat(v && v.mode === "individual", "method_unavailable");
    return this.enroll({ version: key, hash: v.hash, grants: cases }, replay);
  }
  latest(replay: Replay) {
    const key = this.replayKey(replay) + ":";
    const run = [...this.runs.values()].reverse().find((t) => t.version.startsWith(key));
    if (!run) return;
    const report = this.report(run.version);
    return { status: report.status, checked: run.results.length, total: run.cases.length, reason: run.reason };
  }
  proof(replay: Replay, pin?: string) {
    const match = this.replayKey(replay) + ":";
    for (const run of pin ? [this.runs.get(pin)] : [...this.runs.values()].reverse()) {
      if (!run?.version.startsWith(match) || run.verdict !== "passed") continue;
      const v = this.subject(run.version);
      if (v && this.registry.supported(v) && this.registry.host.checkOnce(run, () => this.current(v, run)))
        return run.version;
    }
  }
  private valid(job: Job) {
    const id = job.refs[0]!,
      v = this.subject(id),
      run = this.runs.get(id);
    return !!(
      v &&
      run &&
      (run.replay || this.registry.status(v) === "candidate") &&
      this.registry.supported(v) &&
      run.results.length === job.cursor &&
      this.current(v, run) &&
      (!v.baseline || this.registry.status(this.registry.version(v.baseline)!) === "current")
    );
  }
  private baseline(v: AssetVersion) {
    if (!v.baseline || v.baseline === v.transferFrom) return;
    const prior = this.registry.version(v.baseline);
    requireThat(prior && this.registry.usable(prior), "baseline_changed");
    return prior;
  }
  private requireProtected(run: Run, cases: Case[]) {
    const job = run.jobId && this.registry.runtime.job(run.jobId);
    requireThat(!job || job.state !== "queued", "evaluation_pending");
    requireThat(
      run.results
        .filter((x) => x.protected || x.critical || !x.candidate)
        .every((x) => cases.some((c) => c.origin === x.origin && c.profile === x.profile)),
      "protected_case_missing",
      422,
    );
  }
  private enroll(input: z.infer<typeof evaluateSchema>, replay?: Replay) {
    const r = this.registry,
      v = this.subject(input.version, replay);
    requireThat(
      v &&
        v.mode === this.suite.mode &&
        (replay || r.status(v) === "candidate") &&
        v.hash === input.hash &&
        r.supported(v),
      "candidate_not_current",
    );
    requireThat(!this.suite.applicable || this.suite.applicable(v), "format_evaluation_unavailable", 422);
    const labels = input.labels ?? {};
    requireThat(
      Object.keys(labels).every((g) => this.suite.mode === "individual" && input.grants.includes(g)),
      "unexpected_case_label",
      422,
    );
    const existing = this.runs.get(v.id);
    if (existing) {
      requireThat(
        fingerprint(input.grants.map((g) => [g, labels[g]])) ===
          fingerprint(existing.cases.map((c) => [c.grant, c.label])),
        "evaluation_frozen",
      );
      const prior = existing.jobId && r.runtime.job(existing.jobId);
      if (prior && (prior.state === "failed" || prior.state === "cancelled") && this.current(v, existing)) {
        this.baseline(v);
        r.host.store.command(r.host.bus, (tx) => {
          const job = r.runtime.enqueue(
            tx,
            this.suite.mode,
            "independent_evaluation",
            [v.id],
            existing.cases.length,
            existing.results.length,
          );
          this.save(tx, { ...existing, jobId: job.id });
        });
      }
      return this.report(v.id);
    }
    const baseline = this.baseline(v);
    const inputs = input.grants.map((id) => this.readCase(v, id, labels[id]));
    this.suite.validateCases?.(
      inputs.map((item) => item.source),
      v,
    );
    const cases = inputs.map((item) => item.sample);
    requireThat(
      new Set(cases.map((c) => c.root)).size === cases.length &&
        new Set(inputs.map(i => exampleKey(i.sample.material, i.distinction))).size === cases.length,
      "duplicate_evaluation_root",
      422,
    );
    // Check again when freezing, including explicit proposals and proposals
    // created before another evaluation. Only fingerprints survive source loss.
    const holdouts = this.recorded("cases"),
      trained = this.recorded("training");
    const training = v.grants.map((g) => {
      const src = r.source(g);
      requireThat(!src.parents.length, "derived_training_sample", 422);
      const root = src.record.messageId ? r.host.sourceMessage(src.record.messageId)?.traceId : src.origin;
      requireThat(root, "training_source_missing", 422);
      let material: string | undefined;
      try {
        material = fingerprint(this.suite.example(src).material);
      } catch {
        // Unstructured defect reports have no draft or objective to compare.
      }
      requireThat(!holdouts.has(root, material), "training_overlap", 422);
      trained.include({ root, material });
      return { root, material };
    });
    requireThat(
      cases.every((c) => !trained.has(c.root, c.material)),
      "training_overlap",
      422,
    );
    if (replay) {
      const previous = this.cases(replay.source);
      // Enforce the reader’s own safety history even on a revised method.
      // A fresh command, alternative grant or new room must not clear a loss.
      for (const run of this.runs.values()) {
        const past = run.replay;
        if (
          !past ||
          past.actor !== replay.actor ||
          past.environment !== replay.environment ||
          r.version(past.source)?.assetId !== v.assetId
        )
          continue;
        this.requireProtected(run, cases);
      }
      requireThat(
        cases.every((c) => !previous.some((p) => p.material === c.material || p.root === c.root)),
        "source_evaluation_overlap",
        422,
      );
    }
    const environment = this.environment(v);
    if (v.transferFrom) {
      requireIndependentTransfer(r,this.runs,v.transferFrom,training,cases);
      for (const past of this.runs.values()) {
        const other = r.version(past.version);
        if (
          !other ||
          other.transferFrom !== v.transferFrom ||
          other.scope.id !== v.scope.id ||
          other.teamProject?.id !== v.teamProject?.id ||
          other.readers[0]?.id !== v.readers[0]?.id ||
          past.environment !== environment
        )
          continue;
        this.requireProtected(past, cases);
      }
    }
    const priorCases = [...this.runs.values()]
      .filter((run) => {
        const candidate = r.version(run.replay?.source ?? run.version);
        return (
          candidate?.assetId === v.assetId ||
          (candidate?.kind === v.kind && candidate.topic === v.topic && candidate.scope.id === v.scope.id)
        );
      })
      .flatMap(run => run.cases.map(c => ({ ...c, exact: exactInputs(run) })));
    // Older materials cannot attest to the absence of a source distinction.
    // Keep their broader label protection, including after source erasure.
    requireThat(
      cases.every(c => !priorCases.some(p =>
        p.profile !== c.profile && (p.origin === c.origin ||
          (p.material === c.material && (!p.exact || p.contrast === c.contrast))),
      )),
      "case_label_changed",
      422,
    );
    for (const reader of v.readers) {
      const own = cases.filter((c) => c.actor === reader.id);
      requireThat(
        own.length >= 3 && own.some((c) => !priorCases.some((p) => c.root === p.root || c.material === p.material)),
        "fresh_cases_for_every_reader",
        422,
      );
    }
    const prior = baseline && this.runs.get(baseline.id);
    if (prior)
      requireThat(
        prior.results
          .filter((row) => row.protected)
          .every((row) => cases.some((c) => c.origin === row.origin && c.actor === row.actor)),
        "protected_case_missing",
        422,
      );
    // An older daemon must not resume this job or use its verdict without
    // understanding the extra controls. Existing frozen runs keep their contract.
    const alternatives = this.suite.alternatives?.(v);
    const run: Run = {
      ...(replay ? { replay } : {}),
      version: v.id,
      ...(alternatives
        ? { inputContract: "team-contrast/v2" as const, alternativesHash: alternatives.hash }
        : { inputContract: "json-source/v1" as const }),
      candidateHash: v.hash,
      baselineHash: baseline?.hash ?? "builtin",
      environment,
      cases,
      training,
      results: [],
      startedAt: new Date().toISOString(),
    };
    r.host.store.command(r.host.bus, (tx) => {
      this.save(tx, run);
      const job = r.runtime.enqueue(tx, this.suite.mode, "independent_evaluation", [v.id], cases.length);
      this.save(tx, { ...run, jobId: job.id });
      r.host.store.provenance.link(tx, v.id, [
        ...(replay ? [replay.source, ...replay.grants.map((g) => "grant:" + g)] : []),
        ...cases.flatMap((c) => ["grant:" + c.grant, "source:" + c.origin]),
      ]);
    });
    return this.report(v.id);
  }
  private verdict(v: AssetVersion, results: Result[], alternatives?: AlternativeComparison) {
    if (results.some((r) => (r.protected || r.critical) && !r.candidate)) return "protected_or_critical_failure";
    if (results.some((r) => r.baseline && !r.candidate)) return "regression";
    for (const reader of v.readers) {
      const own = results.filter((c) => c.actor === reader.id);
      if (!own.some((c) => c.protected)) return "reader_protection_missing";
      if (!own.some((c) => !c.protected)) return "holdout_missing";
    }
    if (!results.some((c) => !c.baseline && c.candidate && !c.protected)) return "no_independent_gain";
    return this.suite.qualify(results, v, alternatives);
  }
  private step(job: Job, tx: UnitOfWork) {
    const v = this.subject(job.refs[0]!)!,
      run = this.runs.get(v.id)!;
    const c = run.cases[job.cursor]!;
    const result = this.suite.evaluate(this.labelled(this.registry.source(c.grant), c.label), v, this.baseline(v));
    const next: Run = { ...run, results: [...run.results, { ...c, ...result }] };
    if (next.results.length === next.cases.length) {
      if (contrast(run)) {
        const alternatives = this.suite.alternatives?.(v);
        requireThat(alternatives && alternatives.hash === run.alternativesHash, "transfer_unavailable");
        next.alternativeComparison = alternatives.compare(next.results);
      }
      const reason = this.verdict(v, next.results, next.alternativeComparison);
      next.verdict = reason ? "failed" : "passed";
      next.reason = reason ?? "independent_gain";
      next.finishedAt = new Date().toISOString();
    }
    this.save(tx, next);
  }
  report(id: string) {
    return evaluationReport(id, this.registry, this.runs, this.suite, scope => this.recorded(scope),
      key => this.subject(key), (v, run) => this.current(v, run));
  }
  register(qualification?: (v: AssetVersion) => boolean | undefined) {
    const r = this.registry,
      mode = this.suite.mode;
    const release = r.qualify(mode, (v, evidenceOnly) => {
      const authority = qualification?.(v);
      if (authority !== undefined) return authority;
      const run = this.runs.get(v.id);
      // A check of historical evidence must not cache a live roster decision.
      return (
        !!run &&
        run.verdict === "passed" &&
        r.host.checkOnce(evidenceOnly ? run.cases : run, () => this.current(v, run, evidenceOnly))
      );
    });
    const unregister = r.runtime.register(mode, { valid: (j) => this.valid(j), step: (j, t) => this.step(j, t) });
    registerEvaluationTools(r.host, mode, {
      examples: grants => this.examples(grants),
      enroll: input => this.enroll(input),
      report: id => this.report(id),
    });
    return () => {
      unregister();
      release();
    };
  }
}
