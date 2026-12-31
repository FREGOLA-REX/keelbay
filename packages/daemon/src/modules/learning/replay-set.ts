/**
 * Frozen replay sets & cross-study isolation (`learning/replay-set.ts`).
 *
 * Holdout-isolation invariants:
 * - `unseen` cases are strictly single-use across studies and never disclosed to `learning_study`
 *   or `review` roles before holdout evaluation.
 * - `revisitingProtection` permits controlled cross-round protection re-freezing only when
 *   `!seenByStudy` holds and every covered reader's grant remains live.
 * - `comparisonGroup` seals sibling studies together before first ticket execution.
 */
import { put, type UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { id, requireThat } from "../host.js";
import type { Work } from "../model.js";
import type { Scope, Source } from "./asset-contract.js";
import { controls } from "./calibration-library.js";
import { planningSample } from "./evaluation.js";
import { materialHash as canonical, normalizedMaterial as normalize, originalUser } from "./evidence.js";
import { canonicalWorkRoot, type ProtectionBucket } from "./gain-gate.js";
import type { Registry } from "./registry.js";
import { eraseOnRevocation } from "./sweep.js";

const file = z.strictObject({
  ref: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_./-]{0,200}$/).refine((ref) => !ref.split("/").some((s) => !s ||
    s === "." ||
    s === "..")),
  text: z.string().max(48000),
});
const teamConstraints = z.strictObject({
  requireIndependentReview: z.boolean().optional(),
  requiredPrimary: id.optional(),
  serialDependency: z.boolean().optional(),
});
const specimen = z.strictObject({
  files: z.array(file).min(1).max(16).refine((files) => new Set(files.map((f) => f.ref)).size === files.length).optional(),
  team: planningSample.pick({ facts: true, members: true }).extend({
    expectedPlan: planningSample.shape.expectedPlan.optional(),
    constraints: teamConstraints.optional(),
    access: z.record(id, z.array(z.int().min(0).max(15)).max(16)),
  }).optional(),
  family: id.max(100),
  task: z.string().trim().min(1).max(48000),
  expected: z.string().trim().min(1).max(2000).optional(),
}).refine((s) => Buffer.byteLength(JSON.stringify(s)) <= 80000, "case_too_large");

export const partition = z.enum(["source", "unseen", "protection"]);
export type Partition = z.output<typeof partition>;
export const enrollment = z.strictObject({ cases: z.array(z.strictObject({
  grant: id,
  partition,
  sample: specimen,
})).min(3).max(64) });
export type Sample = z.output<typeof specimen>;
type Original = Pick<Sample, "task" | "files">;
const identity = (s: Original) => fingerprint([s.task, (s.files ?? []).map((f) => [f.ref, f.text])]);

type Slot = {
  grant: string; origin: string; root: string; family: string; task: string;
  digest: string; original: string; actor: string; project?: string; room: string; partition: Partition;
  specimenKey?: string;
  coveredCaseIds?: string[];
  coveredObligationActors?: string[];
  bucket?: ProtectionBucket;
  selectionSeed?: string;
  inclusionProb?: number;
  envFingerprint?: string;
  sourceAssessKey?: string;
  sourceGrants?: string[];
};
export type ComparisonGroup = { id: string; studies: string[]; maxSiblings: number; sealedAt?: string };
export type Frozen = {
  id: string; at: string; cases: Slot[]; study?: string; comparisonGroup?: ComparisonGroup;
  exposed?: boolean; exposedAt?: string; reclaimed?: boolean; reclaimedAt?: string;
};

const controlMaterials = controls.flatMap((c) => [c.task, c.good, c.other.basis]).map(normalize);
function excludeCalibration(s: string) {
  requireThat(!controlMaterials.some((c) => s.includes(c)), "calibration_material", 403);
}

const AUTO_GRANT_PREFIX = "auto:";
const isAutoGrant = (grant: string) => grant.startsWith(AUTO_GRANT_PREFIX);

function assertCrossSetConflicts(rows: readonly Slot[], priorSlots: Slot[], isAuto: boolean) {
  const seen = [...priorSlots];
  for (const row of rows) {
    for (const prior of seen) {
      const rowSpecKey = row.specimenKey ?? row.family;
      const priorSpecKey = prior.specimenKey ?? prior.family;
      if (row.partition === "unseen" && rowSpecKey === priorSpecKey && !rows.includes(prior))
        requireThat(false, "holdout_family_spent");
      const related = row.original === prior.original || row.root === prior.root || row.origin === prior.origin;
      const revisitingSource = row.partition === "source" && prior.partition === "source" && !rows.includes(prior);
      const revisitingProtection = row.partition === "protection" && prior.partition === "protection" &&
        !rows.includes(prior);
      const actorOverlap = isAuto
        ? (row.actor === prior.actor || row.partition === "unseen")
        : row.actor === prior.actor;
      requireThat(
        row.grant !== prior.grant && (revisitingSource || revisitingProtection || !(related && actorOverlap)),
        "replay_root_reused",
      );
      if (rowSpecKey === priorSpecKey || row.task === prior.task || related)
        requireThat(row.partition === prior.partition, "replay_partition_overlap");
      if (
        row.original === prior.original &&
        (!isAuto || !revisitingSource || row.origin === prior.origin) &&
        !(revisitingProtection && row.envFingerprint && prior.envFingerprint &&
          row.envFingerprint !== prior.envFingerprint)
      ) requireThat(row.digest === prior.digest, "inconsistent_test_contract");
    }
    seen.push(row);
  }
}

export class ReplaySets {
  private readonly sets: Map<string, Frozen>;
  private readonly privateCases: Map<string, Sample>;

  constructor(private readonly registry: Registry) {
    const store = registry.host.store;
    this.sets = store.records("curator.sets");
    this.privateCases = store.records("curator.private");
  }

  private actorAuthorizedInRoom(actor: string, room: string): boolean {
    const { host } = this.registry;
    const s = host.bus.sessions.get(actor);
    if (!s || s.archivedAt || !s.communicationEnabled || s.provider === "reader") return false;
    if (room === "dm_" + actor || room === actor) return true;
    const m = host.member(room, actor);
    return Boolean(m && m.historyScope !== "none");
  }

  private readingRevoked(reading: { refs: string[] } | undefined, actor: string, checkWork: boolean): boolean {
    if (!reading || reading.refs.slice(4).some((g) => this.registry.context.learningRevoked(g))) return true;
    if (!checkWork) return false;
    const wid = reading.refs[0] !== "assess_conv" ? reading.refs[2] : undefined;
    return Boolean(wid && this.registry.admission.isWorkRevoked(wid, { actor }));
  }

  slotRevoked(slot: Slot): boolean {
    if (!isAutoGrant(slot.grant)) return this.registry.context.learningRevoked(slot.grant);
    const { host, context, admission } = this.registry;
    if (!this.actorAuthorizedInRoom(slot.actor, slot.room)) return true;
    if (slot.project && !context.activeProject(slot.project)) return true;
    if (slot.coveredObligationActors?.some((ob) => !this.actorAuthorizedInRoom(ob, slot.room))) return true;
    const regStore = host.store.records<{
      sourceWorkId?: string;
      sourceGrantIds?: string[];
      actor: string;
      status?: string
    }>("curator.regression_cases");
    const regCaseRevoked = (cid: string | undefined, actorOverride?: string) => {
      const rc = cid ? regStore.get(cid) : undefined;
      if (!rc || rc.status === "retired") return true;
      if (rc.sourceWorkId && admission.isWorkRevoked(rc.sourceWorkId, { actor: actorOverride ?? rc.actor }))
        return true;
      return Boolean(rc.sourceGrantIds?.some((g) => !isAutoGrant(g) && context.learningRevoked(g)));
    };
    if (slot.coveredCaseIds?.some((cid) => regCaseRevoked(cid))) return true;
    if (slot.sourceGrants?.some((g) => context.learningRevoked(g))) return true;

    const originBody = isAutoGrant(slot.origin) ? slot.origin.slice(AUTO_GRANT_PREFIX.length) : slot.origin;
    const part = originBody.split(":")[1];
    if (originBody.startsWith("work:") || originBody.startsWith("teamprot:"))
      return !part || admission.isWorkRevoked(part, { actor: slot.actor });
    if (originBody.startsWith("held:"))
      return this.readingRevoked(
        this.registry.curator.research.getReading(slot.sourceAssessKey ?? originBody.slice(5)),
        slot.actor,
        true,
      );
    if (originBody.startsWith("prot:") || originBody.startsWith("reguns:") || originBody.startsWith("shared-prot:"))
      return regCaseRevoked(part, slot.actor);
    if (originBody.startsWith("shared-src:") || originBody.startsWith("conv:")) {
      const checkWork = originBody.startsWith("shared-src:");
      if (slot.sourceAssessKey)
        return this.readingRevoked(
          this.registry.curator.research.getReading(slot.sourceAssessKey),
          slot.actor,
          checkWork,
        );
      if (!checkWork && slot.sourceGrants?.length)
        return slot.sourceGrants.some((g) => context.learningRevoked(g));
      if (!part) return true;
      let matched = false;
      for (const [ak, reading] of host.store.records<{ refs: string[] }>("curator.loss")) {
        if (!ak.startsWith(part)) continue;
        matched = true;
        if (this.readingRevoked(reading, slot.actor, checkWork)) return true;
      }
      return !matched;
    }
    return false;
  }

  find(id: string): Frozen | undefined {
    const set = this.sets.get(id);
    return !set || set.reclaimed || set.cases.some((slot) => this.slotRevoked(slot)) ? undefined : set;
  }

  isReclaimed(id: string): boolean { return Boolean(this.sets.get(id)?.reclaimed); }
  allSlots(): Slot[] {
    return [...this.sets.values()].filter((s) => !s.reclaimed).flatMap((s) => s.cases);
  }

  register() {
    eraseOnRevocation(this.registry.host, "curator.private", this.privateCases, (_, grant) => {
      if (!isAutoGrant(grant)) return this.registry.context.learningRevoked(grant);
      for (const set of this.sets.values()) {
        if (set.reclaimed) continue;
        const slot = set.cases.find((s) => s.grant === grant);
        if (slot) return this.slotRevoked(slot);
      }
      return true;
    });
    eraseOnRevocation(
      this.registry.host,
      "curator.sets",
      this.sets,
      (set) => !set.reclaimed && set.cases.some((slot) => this.slotRevoked(slot)),
    );
  }

  private identify(source: Source, value: Sample) {
    const msg = source.record.messageId && this.registry.host.sourceMessage(source.record.messageId);
    requireThat(
      msg && originalUser(this.registry, source) && !msg.causalParentIds.length &&
        /^keelbay\.replay\/1 [0-9a-f]{32}$/.test(source.record.text),
      "private_permit_required",
      403,
    );
    return {
      origin: source.origin,
      root: fingerprint(msg.traceId || msg.id),
      family: canonical(value.family),
      task: canonical(value.task),
      original: identity(value),
      digest: fingerprint(value),
    };
  }

  allowTraining(source: Source) {
    const msg = source.record.messageId && this.registry.host.sourceMessage(source.record.messageId);
    this.allowText(source.record.text, source.origin, msg ? fingerprint(msg.traceId || msg.id) : undefined);
    requireThat(!source.record.text.startsWith("keelbay.replay/1 "), "sealed_replay_material", 403);
  }

  allowText(text: string, origin?: string, root?: string) {
    const normalized = normalize(text);
    excludeCalibration(normalized);
    if (!this.sets.size) return;
    let sample;
    try { sample = specimen.safeParse(JSON.parse(text)).data; } catch { /* ordinary evidence */ }
    const task = canonical(sample?.task ?? text);
    const family = sample && canonical(sample.family);
    for (const set of this.sets.values()) {
      if (set.reclaimed) continue;
      for (const slot of set.cases) {
        if (slot.partition === "source") continue;
        const item = this.privateCases.get(slot.grant);
        const copied = item && [item.task, ...(item.files ?? []).map((f) => f.text)].some((part) => {
          const term = normalize(part);
          return Boolean(term && (term === normalized || (term.length >= 8 && normalized.includes(term))));
        });
        requireThat(
          !copied && slot.origin !== origin && slot.root !== root && slot.task !== task && slot.family !== family,
          "sealed_replay_material",
          403,
        );
      }
    }
  }

  freeze(input: z.output<typeof enrollment>) {
    const { host, context } = this.registry;
    const isTeam = Boolean(input.cases[0]?.sample.team);
    requireThat(input.cases.every((c) => Boolean(c.sample.team) === isTeam), "mixed_replay_modes", 422);
    requireThat(this.registry.runtime.enabled(isTeam ? "team" : "individual"), "capability_disabled");
    const rows: Slot[] = input.cases.map(({ grant, partition: part, sample }) => {
      const s = context.learningSource(grant);
      for (const text of [sample.task, ...(sample.files ?? []).map((f) => f.text)]) {
        excludeCalibration(normalize(text));
        if (part !== "source") requireThat(!this.registry.runtime.disclosed(canonical(text)), "already_exposed");
      }
      return {
        ...this.identify(s, sample),
        partition: part,
        actor: s.actor,
        room: s.source,
        project: s.projectId,
        grant,
      };
    }).sort((a, b) => a.grant.localeCompare(b.grant));

    const regCasesAll = [...host.store.records<{
      root: string;
      seenByStudy?: boolean
    }>("curator.regression_cases").values()];
    for (const row of rows) if (row.partition === "protection")
      requireThat(!regCasesAll.some((c) => c.root === row.root && c.seenByStudy), "already_exposed");

    let sid = fingerprint(rows);
    const existing = this.sets.get(sid);
    if (existing && !existing.reclaimed) return existing;
    for (let nonce = 1; this.sets.get(sid)?.reclaimed; nonce++) sid = fingerprint([rows, "reclaim", nonce]);

    assertCrossSetConflicts(rows, this.allSlots(), false);
    for (const row of rows) requireThat(
      !this.registry.impact("grant:" + row.grant).length && !this.registry.runtime.referenced(row.grant),
      "already_exposed",
    );
    for (const actor of new Set(rows.map((r) => r.actor))) {
      requireThat(
        partition.options.every((p) => rows.some((r) => r.actor === actor && r.partition === p)),
        "missing_reader_partition",
      );
    }
    const set: Frozen = { id: sid, at: new Date().toISOString(), cases: rows };
    host.store.command(host.bus, (tx) => {
      for (const { grant, sample } of input.cases) {
        host.store.putRecord(tx, "curator.private", grant, sample);
        put(tx, this.privateCases, grant, sample);
      }
      this.save(tx, set);
    });
    return set;
  }

  freezeAutoInTx(
    tx: UnitOfWork,
    input: {
      actor: string; room: string; project?: string; salt?: string;
      cases: {
        actor?: string; sourceId: string; root?: string; specimenKey?: string;
        coveredCaseIds?: string[]; coveredObligationActors?: string[];
        bucket?: ProtectionBucket; selectionSeed?: string; inclusionProb?: number;
        envFingerprint?: string; sourceAssessKey?: string; sourceGrants?: string[];
        partition: Partition; sample: Sample;
      }[];
    },
  ): Frozen {
    const { host, context } = this.registry;
    const parsedCases = input.cases.map((c) => ({
      ...c,
      actor: c.actor ?? input.actor,
      sample: specimen.parse(c.sample),
    }));
    requireThat(parsedCases.length >= 2 && parsedCases.length <= 64, "missing_reader_partition", 422);
    const isTeam = Boolean(parsedCases[0]?.sample.team);
    requireThat(parsedCases.every((c) => Boolean(c.sample.team) === isTeam), "mixed_replay_modes", 422);
    requireThat(this.registry.runtime.enabled(isTeam ? "team" : "individual"), "capability_disabled");
    const uniqueActors = [...new Set(parsedCases.map((c) => c.actor))];
    for (const actorId of uniqueActors) requireThat(
      this.actorAuthorizedInRoom(actorId, input.room),
      "unauthorized",
      403,
    );
    if (input.project) requireThat(context.activeProject(input.project), "project_unavailable", 404);

    const works = host.store.records<Work>("work");
    const regCases = host.store.records<{
      id: string;
      root: string;
      seenByStudy?: boolean;
      status?: string
    }>("curator.regression_cases");
    const regCasesAll = [...regCases.values()];
    const lossRows = host.store.records<{ refs: string[]; root: string }>("curator.loss");
    const resolveCanonicalRoot = (caseActor: string, sourceId: string, explicitRoot?: string): string => {
      if (explicitRoot) return explicitRoot;
      const part = sourceId.split(":")[1];
      if ((sourceId.startsWith("teamprot:") || sourceId.startsWith("work:")) && part && works.has(part))
        return canonicalWorkRoot(part);
      if (sourceId.startsWith("held:")) {
        const rd = lossRows.get(sourceId.slice(5));
        const wid = rd?.refs[0] !== "assess_conv" ? rd?.refs[2] : undefined;
        if (wid && works.has(wid)) return canonicalWorkRoot(wid);
        if (rd?.root) return rd.root;
      }
      if (sourceId.startsWith("shared-src:") && part) {
        for (const [ak, rd] of lossRows) {
          if (!ak.startsWith(part)) continue;
          const wid = rd.refs[0] !== "assess_conv" ? rd.refs[2] : undefined;
          if (wid && works.has(wid)) return canonicalWorkRoot(wid);
          if (rd.root) return rd.root;
        }
      }
      if ((sourceId.startsWith("reguns:") || sourceId.startsWith("prot:") || sourceId.startsWith("shared-prot:")) &&
        part) {
        const rc = regCases.get(part);
        if (rc?.root) return rc.root;
      }
      return works.has(sourceId)
        ? canonicalWorkRoot(sourceId)
        : fingerprint(["auto_replay_root/v1", caseActor, sourceId]);
    };

    const preparedCases = parsedCases.map((c) => {
      const { actor: caseActor, sourceId, root: explicitRoot, coveredCaseIds, coveredObligationActors, partition: part, sample } = c;
      for (const text of [sample.task, ...(sample.files ?? []).map((f) => f.text)]) {
        excludeCalibration(normalize(text));
        if (part !== "source")
          requireThat(
            !this.registry.runtime.disclosed(canonical(text), { excludeTriageOnly: true }),
            "already_exposed",
          );
      }
      const origHash = identity(sample);
      const root = resolveCanonicalRoot(caseActor, sourceId, explicitRoot);
      for (const obActor of coveredObligationActors ?? []) {
        requireThat(this.actorAuthorizedInRoom(obActor, input.room), "unauthorized", 403);
        if (obActor !== caseActor)
          requireThat(
            Boolean(sample.team?.access && Object.prototype.hasOwnProperty.call(sample.team.access, obActor)),
            "incompatible_protection_merge",
            403,
          );
      }
      for (const cid of coveredCaseIds ?? []) {
        const rc = regCases.get(cid);
        requireThat(rc && rc.status !== "retired" && !rc.seenByStudy && rc.root === root, "already_exposed", 403);
      }
      if (part === "protection") {
        requireThat(!regCasesAll.some((rc) => rc.root === root && rc.seenByStudy), "already_exposed");
        const wid = this.registry.admission.workIdForRoot(root);
        requireThat(
          wid
            ? this.registry.admission.allocatePoolInTx(tx, root, "protection", wid).allowed
            : !this.registry.admission.isProtectionExcludedByPool(root),
          "pool_mismatch",
          403,
        );
      }
      return { ...c, caseActor, root, origHash };
    });

    const buildEntries = (effectiveSalt?: string) => preparedCases.map((p) => {
      const grant = AUTO_GRANT_PREFIX + fingerprint([
        "auto_replay/v1",
        p.caseActor,
        input.room,
        input.project ?? "",
        p.partition,
        p.sourceId,
        p.origHash,
        ...(effectiveSalt ? [effectiveSalt] : []),
      ]);
      const row: Slot = {
        grant, origin: AUTO_GRANT_PREFIX + p.sourceId, root: p.root, family: canonical(p.sample.family),
        ...(p.specimenKey ? { specimenKey: canonical(p.specimenKey) } : {}),
        ...(p.coveredCaseIds?.length ? { coveredCaseIds: [...new Set(p.coveredCaseIds)].sort() } : {}),
        ...(p.coveredObligationActors?.length
          ? { coveredObligationActors: [...new Set(p.coveredObligationActors)].sort() }
          : {}),
        ...(p.bucket ? { bucket: p.bucket } : {}), ...(p.selectionSeed ? { selectionSeed: p.selectionSeed } : {}),
        ...(p.inclusionProb !== undefined ? { inclusionProb: p.inclusionProb } : {}),
        ...(p.envFingerprint ? { envFingerprint: p.envFingerprint } : {}),
        task: canonical(p.sample.task), original: p.origHash, digest: fingerprint(p.sample),
        partition: p.partition, actor: p.caseActor, room: input.room,
        ...(input.project ? { project: input.project } : {}),
        ...(p.sourceAssessKey ? { sourceAssessKey: p.sourceAssessKey } : {}),
        ...(p.sourceGrants?.length ? { sourceGrants: p.sourceGrants } : {}),
      };
      return { row, sample: p.sample };
    }).sort((a, b) => a.row.grant.localeCompare(b.row.grant));

    const priorSlots = this.allSlots();
    const priorSeenGrants = new Set(priorSlots.map((c) => c.grant));
    let entries = buildEntries(input.salt);
    let rows = entries.map((e) => e.row);
    let sid = fingerprint(rows);
    let existing = this.sets.get(sid);
    if (existing && !existing.reclaimed) return existing;
    for (let nonce = 1; existing?.reclaimed ||
      rows.some((r) => r.partition === "protection" && priorSeenGrants.has(r.grant)); nonce++) {
      const tag = existing?.reclaimed ? `reclaim:${nonce}` : `prot-round:${nonce}`;
      entries = buildEntries(input.salt ? `${input.salt}#${tag}` : tag);
      rows = entries.map((e) => e.row);
      sid = fingerprint(rows);
      existing = this.sets.get(sid);
      if (existing && !existing.reclaimed) return existing;
    }
    assertCrossSetConflicts(rows, priorSlots, true);
    for (const actorId of uniqueActors) {
      requireThat(
        rows.some((r) => r.actor === actorId && r.partition === "source") &&
          rows.some((r) => r.actor === actorId && r.partition === "protection"),
        "missing_reader_partition",
      );
    }
    const set: Frozen = { id: sid, at: new Date().toISOString(), cases: rows };
    for (const { row, sample } of entries) {
      host.store.putRecord(tx, "curator.private", row.grant, sample);
      put(tx, this.privateCases, row.grant, sample);
    }
    this.save(tx, set);
    return set;
  }

  freezeAuto(input: Parameters<ReplaySets["freezeAutoInTx"]>[1]): Frozen {
    return this.registry.host.store.command(this.registry.host.bus, (tx) => this.freezeAutoInTx(tx, input));
  }

  private save(tx: UnitOfWork, set: Frozen) {
    this.registry.host.store.putRecord(tx, "curator.sets", set.id, set);
    put(tx, this.sets, set.id, set);
  }

  get(id: string) {
    const set = this.sets.get(id);
    requireThat(set && !set.reclaimed && !set.cases.some((slot) => this.slotRevoked(slot)), "replay_set_required");
    return set;
  }

  validate(
    id: string, actors: string[], scope: Scope, originals: Original[], team?: string[], project?: string,
    assignments?: { actor: string; originals: Original[] }[], options?: { allowComparisonTeamSet?: boolean },
  ) {
    const required = new Set(originals.map(identity));
    const checked = new Set<string>();
    const own = new Set(assignments?.flatMap((row) => row.originals.map((item) => fingerprint([
      row.actor,
      identity(item),
    ]))));
    const cases = this.get(id).cases;
    for (const slot of cases) {
      const sample = this.open(slot);
      const comparisonMember = Boolean(options?.allowComparisonTeamSet && sample.team &&
        actors.every((a) => sample.team!.members.includes(a)));
      const scopeOk = scope.kind === "workspace" ? true
        : scope.kind === "project" ? slot.project === scope.id
        : scope.kind === "session" ? slot.actor === scope.id &&
          (slot.room === scope.id || slot.room === "dm_" + scope.id)
        : scope.kind === "room" && slot.room === scope.id && slot.project === project;
      requireThat((actors.includes(slot.actor) || comparisonMember) && scopeOk, "replay_scope_changed", 403);
      if (!options?.allowComparisonTeamSet)
        requireThat(fingerprint(sample.team?.members ?? null) === fingerprint(team ?? null), "replay_roster_changed");
      if (slot.partition === "source") {
        const key = identity(sample);
        if (required.has(key)) {
          checked.add(key);
          own.delete(fingerprint([slot.actor, key]));
        }
        else if (comparisonMember) {
          const sampleFiles = new Set((sample.files ?? []).map((f) => `${f.ref}\0${f.text}`));
          const matchedOrigs = originals.filter((orig) => orig.task === sample.task &&
            (orig.files ?? []).every((f) => sampleFiles.has(`${f.ref}\0${f.text}`)));
          requireThat(matchedOrigs.length > 0, "unrelated_source_replay");
          for (const orig of matchedOrigs) {
            const ok = identity(orig);
            checked.add(ok);
            for (const a of actors) own.delete(fingerprint([a, ok]));
          }
        } else requireThat(false, "unrelated_source_replay");
      }
    }
    const allCovered = actors.every((actor) => cases.some((s) => s.actor === actor ||
      Boolean(options?.allowComparisonTeamSet && this.open(s).team?.members.includes(actor))));
    requireThat(!own.size && checked.size === required.size && allCovered, "missing_reader_partition");
  }

  bind(tx: UnitOfWork, id: string, study: string, priorStudy?: string) {
    const set = this.get(id);
    if (set.study === study || set.comparisonGroup?.studies.includes(study)) return;
    if (set.comparisonGroup) {
      requireThat(!set.comparisonGroup.sealedAt, "comparison_group_sealed");
      requireThat(Boolean(priorStudy && set.comparisonGroup.studies.includes(priorStudy)), "replay_set_spent");
      this.save(
        tx,
        {
          ...set,
          study: set.study === priorStudy ? study : set.study,
          comparisonGroup: {
            ...set.comparisonGroup,
            studies: set.comparisonGroup.studies.map((s) => (s === priorStudy ? study : s)),
          },
        },
      );
      return;
    }
    requireThat(!set.study || Boolean(priorStudy && set.study === priorStudy), "replay_set_spent");
    this.save(tx, { ...set, study });
  }

  bindComparisonGroup(tx: UnitOfWork, id: string, studies: readonly string[], maxSiblings = 3) {
    const set = this.get(id);
    const unique = [...new Set(studies)];
    requireThat(unique.length >= 2 && unique.length <= maxSiblings, "invalid_comparison_group", 422);
    requireThat(!set.comparisonGroup?.sealedAt, "comparison_group_sealed");
    requireThat(!set.study || unique.includes(set.study), "replay_set_spent");
    const groupId = fingerprint(["comparison_group/v1", id, unique.slice().sort()]);
    this.save(
      tx,
      { ...set, study: set.study ?? unique[0], comparisonGroup: { id: groupId, studies: unique, maxSiblings } },
    );
    return groupId;
  }

  markComparisonOpened(tx: UnitOfWork, id: string) {
    const set = this.get(id);
    if (!set.comparisonGroup || set.comparisonGroup.sealedAt) return;
    this.save(tx, { ...set, comparisonGroup: { ...set.comparisonGroup, sealedAt: new Date().toISOString() } });
  }

  markExposed(tx: UnitOfWork, id: string) {
    const set = this.sets.get(id);
    if (!set || set.exposed) return;
    this.save(tx, { ...set, exposed: true, exposedAt: new Date().toISOString() });
  }

  markExposedForJob(tx: UnitOfWork, job: { model?: { role: string; refs: string[] }; refs: string[] }) {
    const refs = job.model?.refs ?? job.refs;
    const role = job.model?.role;
    const head = refs[0] ?? "";
    if (role === "learning_study" && refs[2]) this.markExposed(tx, refs[2]);
    else if (role === "review" &&
      refs[1]) {
      const d = this.registry.curator.research.getDraft(refs[1]);
      if (d?.refs[2]) this.markExposed(tx, d.refs[2]);
    }
    else if (head === "probe/v1" &&
      refs[1]) {
      const p = this.registry.runtime.byKey(refs[1]);
      if (p?.refs[2]) this.markExposed(tx, p.refs[2]);
    }
    else if (head === "replay/v1" && refs[1]) {
      const t = this.registry.curator.replay.ticketInfo(refs[1]);
      if (t) {
        this.markExposed(tx, t.set);
        for (const pid of t.protections) this.markExposed(tx, pid);
      }
    }
  }

  isSetExposed(setId: string): boolean {
    const set = this.sets.get(setId);
    if (!set) return false;
    if (set.exposed) return true;
    const studyKeys = new Set<string>([...(set.study ? [set.study] : []), ...(set.comparisonGroup?.studies ?? [])]);
    for (const [, draft] of this.registry.curator.research.listDrafts()) if (draft.refs[2] === setId) return true;
    const tickets = this.registry.host.store.records<{
      set: string;
      protections?: string[];
      id: string
    }>("curator.tickets");
    const replayRows = this.registry.host.store.records<{ ticketId?: string }>("curator.replay");
    const ticketIds = new Set<string>();
    for (const [tid, t] of tickets) if (t.set === setId || t.protections?.includes(setId)) ticketIds.add(tid);
    if (ticketIds.size > 0 && replayRows.size > 0) {
      for (const row of replayRows.values()) if (row.ticketId && ticketIds.has(row.ticketId)) return true;
      for (const tid of ticketIds) if (this.registry.curator.replay.hasAnyReadingForTicket(tid)) return true;
    }
    return this.registry.runtime.jobsMatching((j) => {
      if (!j.model) return false;
      const refsSet = j.refs[2] === setId || (j.model.role === "learning_study" && studyKeys.has(j.model.key)) ||
        (j.refs[0] === "replay/v1" && Boolean(j.refs[1] && ticketIds.has(j.refs[1]))) ||
          (j.refs[0] === "probe/v1" && Boolean(j.refs[1] && studyKeys.has(j.refs[1])));
      return refsSet &&
        Boolean(j.model.accountHash || j.model.charge === "recorded" || j.model.charge === "unknown" ||
          j.state === "finished");
    }).length > 0;
  }

  reclaimUnexposedSet(tx: UnitOfWork, setId: string): { reclaimed: boolean; reason?: string } {
    const set = this.sets.get(setId);
    if (!set) return { reclaimed: false, reason: "replay_set_missing" };
    if (this.isSetExposed(setId)) return { reclaimed: false, reason: "already_exposed" };
    const studyKeys = new Set<string>([...(set.study ? [set.study] : []), ...(set.comparisonGroup?.studies ?? [])]);
    const inUse = this.registry.runtime.activeJobs().some(
      (j) => j.refs[2] === setId || Boolean(j.model?.key && studyKeys.has(j.model.key)) ||
        (j.refs[0] === "probe/v1" && Boolean(j.refs[1] && studyKeys.has(j.refs[1]))),
    );
    if (inUse) return { reclaimed: false, reason: "set_in_use" };
    const otherGrants = new Set<string>();
    for (const [otherId, otherSet] of this.sets) if (otherId !== setId && !otherSet.reclaimed)
      for (const s of otherSet.cases) otherGrants.add(s.grant);
    this.save(tx, { ...set, reclaimed: true, reclaimedAt: new Date().toISOString() });
    for (const slot of set.cases) {
      if (!isAutoGrant(slot.grant) || otherGrants.has(slot.grant)) continue;
      const prevSample = this.privateCases.get(slot.grant);
      if (!prevSample) continue;
      this.registry.host.store.removeRecord(tx, "curator.private", slot.grant);
      tx.rollback(() => this.privateCases.set(slot.grant, prevSample));
      this.privateCases.delete(slot.grant);
    }
    return { reclaimed: true };
  }

  slotCacheValid(slot: Slot, expectedSample: Sample): boolean {
    const sample = this.privateCases.get(slot.grant);
    if (!sample) return false;
    if (isAutoGrant(slot.grant)) return sample === expectedSample && !this.slotRevoked(slot);
    try { return this.open(slot) === expectedSample; } catch { return false; }
  }

  open(slot: Slot) {
    const sample = this.privateCases.get(slot.grant);
    requireThat(sample, "private_case_unavailable");
    if (isAutoGrant(slot.grant)) {
      requireThat(!this.slotRevoked(slot), "replay_source_changed", 403);
      requireThat(
        fingerprint(sample) === slot.digest && identity(sample) === slot.original &&
          canonical(sample.task) === slot.task &&
          canonical(sample.family) === slot.family,
        "replay_source_changed",
      );
      return sample;
    }
    const s = this.registry.context.learningSource(slot.grant);
    const row = this.identify(s, sample);
    requireThat(
      row.digest === slot.digest && row.root === slot.root && row.origin === slot.origin && s.actor === slot.actor &&
        s.projectId === slot.project &&
        s.source === slot.room,
      "replay_source_changed",
    );
    return sample;
  }
}
