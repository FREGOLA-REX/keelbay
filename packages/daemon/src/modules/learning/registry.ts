import {
  ACTIVE_ASSET_KINDS,
  ALL_ASSET_KINDS,
  ASSET_STATUSES,
  LEGACY_ASSET_KINDS,
  put,
  type LearningOverviewDto,
  type Session,
  type UnitOfWork,
} from "@keelbay/core";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { fingerprint } from "../catalog.js";
import type { Context } from "../context.js";
import { requireThat, type Host } from "../host.js";
import { BlindDrafts } from "../work-blind.js";
import { LearningAdmission } from "./admission.js";
import { AgentHistory, type Agents } from "./agents.js";
import type {
  AdmissionSnapshot,
  Asset,
  AssetVersion,
  decideAsset,
  Decision,
  Proposal,
  Qualification,
  Scope,
  Source,
  Status,
  VersionPin,
} from "./asset-contract.js";
import { linkedMembers, resolveDecision, type AssetChange } from "./asset-decision.js";
import { prepareProposal, type ProposalOptions } from "./asset-proposal.js";
import { AssetRecall, memoryTopics, peers } from "./asset-recall.js";
import { Background, type Mode } from "./background.js";
import { Curator } from "./curator.js";
import { EvaluationRecords } from "./evaluation.js";
import { memoryEvidence } from "./memory.js";
import { MemoryLedger } from "./memory-ledger.js";
import type { MemoryMaintainer } from "./memory-maintainer.js";
import { proposeSurvivingSplit } from "./memory-resolution.js";
import { PracticeOutputs } from "./practice-outputs.js";
import type { ProbeRecord } from "./study-tools.js";
import { eraseOnRevocation } from "./sweep.js";
import { isPolicy } from "./team-policy.js";

const conflictTopic = (v: AssetVersion) => (v.kind === "playbook"
  ? null
  : v.kind === "usercard" ? "usercard" : v.topic.toLowerCase());
const LEGACY_KIND_SET = new Set<string>(LEGACY_ASSET_KINDS);
const ACTIVE_KIND_SET = new Set<string>(ACTIVE_ASSET_KINDS);
const ALL_KIND_SET = new Set<string>(ALL_ASSET_KINDS);
const ASSET_STATUS_SET = new Set<string>(ASSET_STATUSES);

function reservesTopic(
  selected: AssetVersion,
  resolve: (id: string) => AssetVersion | undefined,
  ended: (grant: string) => boolean,
) {
  const pending = new Set([selected]);
  for (const version of pending) {
    const lost = version.claims?.length
      ? version.claims.some((c) => c.grants.every(ended))
      : version.independentSupport ? version.grants.every(ended) : version.grants.some(ended);
    if (version.redacted || lost) return false;
    for (const id of version.parents) {
      const p = resolve(id);
      if (p) pending.add(p);
    }
    if (version.transferFrom) {
      const s = resolve(version.transferFrom);
      if (s) pending.add(s);
    }
  }
  return true;
}

export class Registry {
  private history?: AgentHistory;
  get agentHistory() { return (this.history ??= new AgentHistory(this)); }
  readonly curator: Curator;
  readonly admission: LearningAdmission;
  readonly blind: BlindDrafts;
  readonly runtime: Background;
  readonly recall: AssetRecall;
  readonly outputs: PracticeOutputs;
  readonly context: Context;
  readonly ledger: MemoryLedger;
  private readonly assets: Map<string, Asset>;
  private readonly admissions: Map<string, AdmissionSnapshot>;
  private readonly versions = new Map<string, AssetVersion>();
  private readonly pairedTeams = new Map<string, string>();
  readonly evaluations = new EvaluationRecords(this);
  private readonly qualifiers = new Map<Mode, Qualification>();
  private scan?: IterableIterator<AssetVersion>;

  constructor(readonly host: Host) {
    this.runtime = new Background(host);
    this.context = host.service<Context>("context")!;
    this.ledger = new MemoryLedger(host);
    this.assets = host.store.records("learning.assets");
    this.outputs = new PracticeOutputs(this, this.assets, (asset, outputReview) => {
      host.store.command(host.bus, (tx) => {
        if (outputReview) host.store.provenance.link(tx, this.outputs.link(outputReview), [outputReview.version]);
        this.save(tx, { ...asset, revision: asset.revision + 1, outputReview });
      });
    });
    this.admissions = host.store.records("curator.admissions");
    this.admission = new LearningAdmission(this);
    this.runtime.setAdmissionHook({
      policySlice: (req) => this.admission.policySliceForRequest(req),
      cancelReason: (job) => this.admission.cancelReasonForPolicyChange(job),
      assertAllowed: (req) => this.admission.assertRequestAllowed(req),
      onModelAuthorized: (tx, job) => this.curator.replay.sets.markExposedForJob(tx, job),
    });
    this.curator = new Curator(this);
    this.blind = new BlindDrafts(this);
    this.recall = new AssetRecall(this, this.assets);

    const migrated: Asset[] = [];
    for (const asset of this.assets.values()) {
      let changed = false;
      const nextVersions = asset.versions.map((v) => {
        if (!LEGACY_KIND_SET.has(v.kind)) {
          requireThat(ACTIVE_KIND_SET.has(v.kind) && ALL_KIND_SET.has(v.kind), "invalid_asset_kind", 422);
          return v;
        }
        changed = true;
        // Validate UserCard privacy/scope boundaries before upgrading legacy `preference`:
        // project, workspace, or shared_boundary multi-member room preferences downgrade safely to `fact`.
        const candidateCard: AssetVersion = { ...v, kind: "usercard" };
        const readerId = v.readers[0]?.id;
        const canBecomeUserCard =
          v.scope.kind !== "project" &&
          v.scope.kind !== "workspace" &&
          Boolean(readerId) &&
          (v.scope.kind === "session" ||
            (v.scope.kind === "room" &&
              Boolean(v.scope.id) &&
              (host.roomTrustTopology(v.scope.id) === "personal_team" ||
                !this.recall.isMultiMemberRoom(v.scope.id)))) &&
          this.recall.userCardAllowed(candidateCard, {
            actor: readerId!,
            ...(v.scope.kind === "room" && v.scope.id ? { roomId: v.scope.id } : {}),
            query: "",
          });
        return canBecomeUserCard ? candidateCard : { ...v, kind: "fact" as const };
      });
      if (changed) migrated.push({ ...asset, versions: nextVersions });
    }
    if (migrated.length) {
      host.store.command(host.bus, (tx) => {
        for (const asset of migrated) {
          host.store.putRecord(tx, "learning.assets", asset.id, asset);
          put(tx, this.assets, asset.id, asset);
        }
      });
    }
    for (const asset of this.assets.values()) {
      for (const v of asset.versions) {
        this.versions.set(v.id, v);
        if (v.reviewCheck) {
          requireThat(!this.pairedTeams.has(v.reviewCheck), "duplicate_joint_version");
          this.pairedTeams.set(v.reviewCheck, v.id);
        }
      }
    }
  }

  qualify(mode: Mode, test: Qualification) {
    this.qualifiers.set(mode, test);
    return () => { this.qualifiers.delete(mode); };
  }

  private save(tx: UnitOfWork, a: Asset) {
    this.host.store.putRecord(tx, "learning.assets", a.id, a);
    put(tx, this.assets, a.id, a);
    this.host.bus.moduleChanged("learning", a.id);
  }

  source(grant: string) {
    const src = this.context.learningSource(grant);
    this.curator.replay.sets.allowTraining(src);
    return src;
  }

  revisionBase(id: string) {
    const a = this.assets.get(id);
    if (!a) return;
    return this.current(a) ?? a.versions.slice().reverse().find((v) => !v.redacted);
  }

  version(id: string) { return this.versions.get(id); }

  pinned(input: VersionPin) {
    const a = this.assets.get(input.assetId);
    const v = this.version(input.version);
    requireThat(
      a && v && a.id === v.assetId && a.revision === input.expectedRevision && v.hash === input.hash,
      "stale_revision",
    );
    return v;
  }

  private pin(v: AssetVersion): VersionPin {
    return {
      assetId: v.assetId,
      version: v.id,
      hash: v.hash,
      expectedRevision: this.assets.get(v.assetId)!.revision,
    };
  }

  linked(v: AssetVersion) { return linkedMembers(this.assets, v); }

  partner(v: AssetVersion) {
    const pid = v.reviewCheck ?? this.pairedTeams.get(v.id);
    if (!pid) return;
    const other = this.version(pid);
    requireThat(other, "joint_version_missing");
    return other;
  }

  selectedVersion(v: AssetVersion) {
    return this.version(this.selected(this.assets.get(v.assetId)!) ?? "");
  }

  individualVersions(readers: string[], roomId: string, planned?: AssetVersion) {
    const versions: string[] = [];
    const installed = new Map(readers.map((actor) => [
      actor,
      this.agentHistory.candidates(actor, undefined, "individual"),
    ]));
    for (const [actor, mounts] of installed) {
      for (const { value: v, valid } of mounts?.values() ?? []) {
        if ((v.scope.kind === "workspace" || (v.scope.kind === "room" && v.scope.id === roomId)) && valid()) {
          versions.push(v.readers.some((t) => t.id === actor && !this.agentHistory.isDetachedVersion(actor, v.id))
            ? v.hash : fingerprint([actor, v.hash]));
        }
      }
    }
    for (const a of this.assets.values()) {
      if (a.mode !== "individual") continue;
      const cur = a.id === planned?.assetId ? planned : this.current(a);
      if (
        cur && (cur.scope.kind === "workspace" || (cur.scope.kind === "room" && cur.scope.id === roomId)) &&
        cur.readers.some((r) => readers.includes(r.id) && !this.agentHistory.isDetachedVersion(r.id, cur.id) && !installed.get(r.id)?.has(cur.assetId)) &&
        (cur === planned ? this.supported(cur) : this.intrinsic(cur))
      ) versions.push(cur.hash);
    }
    return versions.sort();
  }

  environment(s: Session) {
    if (s.archivedAt || s.provider === "reader" || !s.communicationEnabled) return;
    return fingerprint([
      s.workspaceId,
      s.bindingEpoch ?? 1,
      s.nativeIdentity,
      s.provider,
      s.harness,
      s.adapterId,
      s.host,
    ]);
  }

  portable(v: AssetVersion) {
    return v.mode !== "team" && v.readers.length === 1 && !v.parents.length && !this.partner(v) &&
      ["current", "retired"].includes(this.status(v)) &&
      this.intrinsic(v);
  }

  slot(v: AssetVersion) {
    return JSON.stringify([v.mode, conflictTopic(v), v.scope.kind, v.scope.kind === "session" ? null : v.scope.id]);
  }

  private reserves(v: AssetVersion) {
    return reservesTopic(v, (id) => this.parent(id), (id) => this.context.learningEnded(id));
  }

  conflictsFor(actor: string) {
    let slots: Map<string, string> | undefined;
    return (v: AssetVersion) => {
      if (!slots) {
        slots = new Map();
        for (const a of this.assets.values()) {
          const cur = this.current(a);
          if (cur && cur.mode !== "team" && cur.readers.some((r) => r.id === actor) &&
            !this.agentHistory.isDetachedVersion(actor, cur.id) && this.reserves(cur))
            slots.set(this.slot(cur), a.id);
        }
      }
      const id = slots.get(this.slot(v));
      return Boolean(id && id !== v.assetId);
    };
  }

  agentOptions() {
    const ind = this.host.service<import("./individual.js").IndividualChecks>("individual");
    return [...this.versions.values()].flatMap((v) => {
      if (v.mode === "team" || v.readers.length !== 1 || !["current", "retired"].includes(this.status(v)))
        return [];
      const available = this.portable(v);
      return [{
        version: v.id, reader: v.readers[0]!.id, kind: v.kind, assetId: v.assetId, available, current: this.status(v) === "current",
        ...(v.mode === "individual" ? { hasVerifier: Boolean(ind?.hasVerifier(v.id)) } : {}),
        ...(available ? { scope: v.scope, topic: v.topic, content: v.content, partialQuote: v.partialQuote } : {}),
      }];
    });
  }

  current(a: Asset) { return this.version(this.selected(a) ?? ""); }

  private selected(a: Asset) {
    for (let i = a.decisions.length - 1; i >= 0; i--) {
      const d = a.decisions[i]!;
      if (d.action === "retire") return;
      if (d.action === "adopt" || d.action === "rollback") {
        if (a.decisions.slice(i + 1).some((x) => x.version === d.version &&
          (x.action === "withdraw" || x.action === "dispute")))
          return;
        return d.version;
      }
    }
  }

  private latestDecision(a: Asset, versionId: string, pred?: (d: Decision) => boolean): Decision | undefined {
    for (let i = a.decisions.length - 1; i >= 0; i--) {
      const d = a.decisions[i]!;
      if (d.version === versionId && (!pred || pred(d))) return d;
    }
    return undefined;
  }

  status(v: AssetVersion): Status {
    const a = this.assets.get(v.assetId)!;
    const d = this.latestDecision(a, v.id);
    let st: Status;
    if (!d) st = "candidate";
    else if (d.action === "reject") st = "rejected";
    else if (d.action === "dispute") st = "disputed";
    else if (d.action === "withdraw") st = "withdrawn";
    else st = this.selected(a) === v.id ? "current" : "retired";
    requireThat(ASSET_STATUS_SET.has(st), "invalid_asset_status", 500);
    return st;
  }

  adoptedAt(v: AssetVersion): string | undefined {
    const a = this.assets.get(v.assetId);
    return a ? this.latestDecision(a, v.id, (d) => d.action === "adopt" || d.action === "rollback")?.at : undefined;
  }

  parent(id: string) { return this.version(id) ?? this.host.service<Agents>("agents")?.original(id); }

  supportsReader(p: AssetVersion, id: string, readers: string[], scope: Scope) {
    if (p.id === id) return this.usable(p) && readers.every((actor) => p.readers.some((t) => t.id === actor));
    return readers.every((actor) => this.host.allowedParents(
      actor,
      [id],
      scope.kind === "room" ? scope.id : undefined,
    ));
  }

  shareMemory(tx: UnitOfWork, version: string, hash: string, grants: string[], roomId: string) {
    const v = this.version(version);
    requireThat(v && v.hash === hash, "stale_revision");
    return this.propose(
      tx,
      "memory",
      { scope: { kind: "room", id: roomId }, topic: v.topic, grants, expiresAt: v.expiresAt },
      v.kind,
      v.content,
      { share: v },
    );
  }

  propose(
    tx: UnitOfWork,
    mode: Mode,
    input: Proposal,
    kind: AssetVersion["kind"],
    content: string,
    options: ProposalOptions = {},
  ) {
    const { version: v, target: a } = prepareProposal(
      this,
      this.assets,
      this.versions,
      mode,
      input,
      kind,
      content,
      options,
    );
    if (!a) return v;
    if (options.reviewCheck) put(tx, this.pairedTeams, options.reviewCheck.id, v.id);
    put(tx, this.versions, v.id, v);
    this.host.store.provenance.link(tx, v.id, [
      ...v.parents, ...(options.reviewCheck
        ? [options.reviewCheck.id]
        : []), ...(v.transferFrom
        ? [v.transferFrom]
        : []),
      ...(v.promotedFrom
        ? [v.promotedFrom.version]
        : []), ...v.grants.map((g) => "grant:" + g), ...v.support.map((g) => "source:" + g),
    ]);
    this.save(tx, { ...a, revision: a.revision + 1, versions: [...a.versions, v] });
    return v;
  }

  transferable(v: AssetVersion | undefined, visited?: Set<string>, successor?: string): boolean {
    if (!v || v.mode !== "team") return false;
    const status = this.status(v);
    if (status !== "current" && !(status === "retired" && successor === v.assetId)) return false;
    const peer = this.partner(v);
    const snap = v.study ? this.admissions.get(v.id) : undefined;
    const basisOk = !v.study || this.curator.replay.hasValidAdmissionBasis(v, peer, snap);
    const qualifiedForTransfer = basisOk &&
      (Boolean(snap?.qualified) || (!snap && Boolean(v.study) && this.hasPriorAdopt(v)) ||
        Boolean(this.qualifiers.get("team")?.(v, true)));
    return this.supported(v, visited) && qualifiedForTransfer &&
      (!peer || (["current", "retired"].includes(this.status(peer)) && this.intrinsic(peer, visited)));
  }

  liveGrants(v: AssetVersion, grants: string[] = v.grants) {
    if (v.claims?.length) {
      const allowed = new Set(grants);
      const live: string[] = [];
      for (const claim of v.claims) {
        const active = claim.grants.filter((g) => allowed.has(g) && !this.context.learningRevoked(g));
        if (!active.length) return [];
        live.push(...active);
      }
      return [...new Set(live)].sort();
    }
    return v.independentSupport ? grants.filter((g) => !this.context.learningRevoked(g)) : grants;
  }

  supported(v: AssetVersion, visited = new Set<string>(), options?: { pendingStudy?: string }): boolean {
    if ((v.mode === "team" && !isPolicy(v)) || v.redacted || !this.runtime.enabled(v.mode) ||
      (v.expiresAt && Date.parse(v.expiresAt) <= Date.now()))
      return false;
    if (visited.has(v.id)) return true;
    if (v.study && v.study !== options?.pendingStudy && !this.curator.research.retained(v)) return false;
    visited.add(v.id);
    try {
      if (v.teamProject &&
        v.teamProject.revision !== this.context.projectBinding(v.scope.id!, v.teamProject.id)?.revision)
        return false;
      if (v.transferFrom && !this.transferable(this.version(v.transferFrom), visited, v.assetId)) return false;
      const grants = this.liveGrants(v);
      if (!grants.length) return false;
      for (const gid of grants) {
        const s = this.source(gid);
        const reader = v.readers.find((t) => t.id === s.actor && t.epoch === s.epoch);
        if (!reader || !v.support.includes(s.origin) || s.parents.some((pid) => !v.parents.includes(pid)))
          return false;
        if (v.scope.kind === "room") {
          const member = this.host.member(v.scope.id!, reader.id);
          if (!member || member.historyScope === "none" || (member.membershipEpoch ?? 1) !== reader.membership)
            return false;
        }
      }
      return v.parents.every((pid) => {
        const p = this.versions.get(pid);
        if (p) return this.usable(p, visited);
        const inherited = this.parent(pid);
        return Boolean(inherited && this.supportsReader(inherited, pid, v.readers.map((t) => t.id), v.scope));
      });
    } catch (err) {
      this.runtime.recordDiag("registry_supported", err);
      return false;
    }
  }

  registerAdmissionsSweep() {
    eraseOnRevocation(this.host, "curator.admissions", this.admissions, (row) => {
      const v = this.versions.get(row.versionId);
      return !v || Boolean(v.redacted) || !this.curator.replay.hasValidAdmissionBasis(v, this.partner(v), row);
    });
  }

  admissionSnapshot(versionId: string): AdmissionSnapshot | undefined {
    return this.admissions.get(versionId);
  }

  private hasPriorAdopt(v: AssetVersion): boolean {
    const a = this.assets.get(v.assetId);
    return Boolean(a?.decisions.some((d) => d.version === v.id && d.action === "adopt"));
  }

  needsRevalidation(v: AssetVersion): { needed: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const add = (r: string) => { if (!reasons.includes(r)) reasons.push(r); };
    const snap = this.admissions.get(v.id);
    if (v.study && (snap || this.hasPriorAdopt(v))) {
      if (snap) {
        const noise = this.curator.calibration.effectiveJudgeNoise();
        if (noise.realAaBarActive && !snap.realAaBarActiveAtAdopt) add("real_aa_bar_activated");
        if (noise.effective > snap.effectiveNoiseAtAdopt + 1e-6) add("judge_noise_degraded");
        if (this.curator.research.recurrences(v.id).length > 0) add("causal_recurrence");
      }
      const envEq = this.curator.replay.compareAdmissionEnvironment(v, snap);
      if (!envEq.equivalent) for (const r of envEq.reasons) add(r);
    }
    if ((v.mode !== "memory" || (v.study && v.kind === "method")) && this.curator.research.ledger.reevalFlag(v.id))
      add("cross_layer_changed");
    return { needed: reasons.length > 0, reasons };
  }

  private qualification(v: AssetVersion, visited?: Set<string>) {
    if (!this.supported(v, visited)) return { supported: false, qualified: false };
    const status = this.status(v);
    if (v.study && (status === "current" || status === "retired")) {
      const snap = this.admissions.get(v.id);
      if (!this.curator.replay.hasValidAdmissionBasis(v, this.partner(v), snap))
        return { supported: true, qualified: false };
      if (snap?.qualified === true || (!snap && this.hasPriorAdopt(v)))
        return { supported: true, qualified: true };
    }
    return { supported: true, qualified: Boolean(this.qualifiers.get(v.mode)?.(v)) };
  }

  intrinsic(v: AssetVersion, visited?: Set<string>) { return this.qualification(v, visited).qualified; }

  private eligibility(v: AssetVersion, status: Status, visited?: Set<string>) {
    const { supported, qualified } = this.qualification(v, visited);
    const peer = this.partner(v);
    const ready = qualified && (!peer || this.intrinsic(peer, visited));
    const active = status === "current" && ready && (!peer || this.status(peer) === "current") &&
      this.linked(v).every((p) => this.status(p) === "current" && this.intrinsic(p, visited));
    return { status, supported, qualified, peer, ready, active };
  }

  usable(v: AssetVersion, visited?: Set<string>): boolean {
    const status = this.status(v);
    return status === "current" && this.eligibility(v, status, visited).active;
  }

  private conflicts(v: AssetVersion, choices: Iterable<Asset> = this.assets.values()) {
    const topic = conflictTopic(v);
    for (const a of choices) {
      if (a.id === v.assetId || a.mode !== v.mode) continue;
      const prior = this.current(a);
      if (prior && topic === conflictTopic(prior) && prior.scope.kind === v.scope.kind &&
        prior.scope.id === v.scope.id &&
        prior.readers.some((t) => v.readers.some((r) => r.id === t.id) &&
          !this.agentHistory.isDetachedVersion(t.id, prior.id)) && this.reserves(prior)) return true;
    }
    return false;
  }

  private record(tx: UnitOfWork, v: AssetVersion, decision: Omit<Decision, "version">) {
    const a = this.assets.get(v.assetId)!;
    const next = { ...a, revision: a.revision + 1, decisions: [...a.decisions, { ...decision, version: v.id }] };
    if (next.outputReview && next.outputReview.version !== this.selected(next)) delete next.outputReview;
    this.save(tx, next);
  }

  promotedDependents(versionId: string): AssetVersion[] {
    const deps: AssetVersion[] = [];
    for (const a of this.assets.values()) {
      if (a.mode !== "memory") continue;
      const cur = this.current(a);
      if (cur && cur.promotedFrom?.version === versionId) deps.push(cur);
    }
    return deps;
  }

  decide(i: z.output<typeof decideAsset>) {
    const { primary, changes, atomic } = resolveDecision(this, i);
    const deps = primary.mode === "memory" && (i.action === "withdraw" || i.action === "undo")
      ? this.promotedDependents(primary.id)
      : [];
    const effectiveChanges: AssetChange[] = [...changes];
    if (i.cascadePromoted && deps.length) {
      const seenAssets = new Set(effectiveChanges.map((c) => c.target.assetId));
      const cascadeAction = i.action === "withdraw" ? "withdraw" : "retire";
      for (const dep of deps) if (!seenAssets.has(dep.assetId)) {
        seenAssets.add(dep.assetId);
        effectiveChanges.push({ target: dep, action: cascadeAction });
      }
    }
    this.host.store.command(
      this.host.bus,
      (tx) => this.commitChanges(tx, effectiveChanges, i.reason ?? "Owner 1-click undo", atomic),
    );
    const desc = this.describe(primary);
    return deps.length
      ? {
        ...desc,
        promotedDependents: deps.map((d) => ({
          assetId: d.assetId,
          version: d.id,
          topic: d.topic,
          cascaded: Boolean(i.cascadePromoted),
        })),
      }
      : desc;
  }

  commitChanges(tx: UnitOfWork, changes: AssetChange[], reason: string, atomic = false, skipLedger = false) {
    const event = {
      reason,
      ...(atomic && { atomic: true as const }),
      at: new Date().toISOString(),
      ...(changes.length > 1 ? { batch: randomUUID() } : {}),
    };
    const seen = new Set<string>();
    const adoptingWithStudy = new Set<string>();
    for (const { target, action } of changes) {
      if (action === "adopt" && target.study) {
        requireThat(this.supported(target), "support_unavailable");
        requireThat(this.curator.replay.adoptionEligibility(target).eligible, "unqualified_candidate");
        requireThat(Boolean(this.qualifiers.get(target.mode)?.(target)), "unqualified_candidate");
        adoptingWithStudy.add(target.id);
      }
    }
    for (const { target, action } of changes) {
      requireThat(!seen.has(target.assetId), "duplicate_asset", 422);
      seen.add(target.assetId);
      if (adoptingWithStudy.has(target.id) && !this.admissions.has(target.id)) {
        const basis = this.curator.replay.versionTicketBasis(target, this.partner(target));
        const rep = this.curator.replay.summary(target);
        const cal = this.curator.calibration.report({ includeSampleEvidence: false });
        const noise = this.curator.calibration.effectiveJudgeNoise(cal.manifest);
        const envSnapshot = this.curator.replay.currentExperimentEnvironment();
        const authPosture = this.curator.replay.versionAuthorizationPosture(target);
        const snap: AdmissionSnapshot = {
          versionId: target.id, ticketId: basis?.ticketId ?? target.id,
          ...(basis?.ticketIds.length ? { ticketIds: basis.ticketIds } : {}),
          setId: basis?.setId ?? "", ...(basis?.continuationSetIds.length
            ? { continuationSetIds: basis.continuationSetIds }
            : {}),
          protectionSetIds: basis?.protections ?? [], qualified: true, evidenceType: rep?.evidenceType ?? "unverified",
          calibrationManifest: cal.manifest, calibrationScope: cal.scope, envFingerprint: envSnapshot.fingerprint, envSnapshot,
          authPostureFingerprint: authPosture.fingerprint, authPosture, effectiveNoiseAtAdopt: noise.effective,
          realAaCountAtAdopt: noise.realAaCount, realAaBarActiveAtAdopt: noise.realAaBarActive,
          agreementNeededAtAdopt: rep?.agreementNeeded ?? null, costPassed: true, adoptedAt: event.at,
        };
        this.host.store.putRecord(tx, "curator.admissions", target.id, snap);
        put(tx, this.admissions, target.id, snap);
      }
      this.record(tx, target, { ...event, action });
      if (!skipLedger && target.mode === "memory" && (action === "withdraw" || action === "reject")) {
        this.ledger.record(tx, target, action === "withdraw" ? "withdrawn" : "rejected", (id) => this.version(id));
      }
      if (target.study && (action === "reject" || action === "withdraw")) {
        const assessKeys = this.curator.research.assessmentKeysForDraft(target.study);
        if (assessKeys.length) this.curator.research.ledger.reopenForStudyKeys(tx, assessKeys);
      }
      if (target.mode === "individual" || target.mode === "team" ||
        (target.kind === "method" && Boolean(target.study))) {
        this.curator.research.ledger.flagCrossLayerDependents(
          tx,
          target,
          action,
          this.assets,
          (a) => this.current(a),
          (v, actor, scope) => this.canRead(v, actor, scope),
          (roomId, projectId) => this.context.projectBinding(roomId, projectId),
        );
      }
    }
    for (const { target, action } of changes) {
      if (action !== "adopt" && action !== "rollback") continue;
      requireThat(this.supported(target), "support_unavailable");
      requireThat(!this.conflicts(target), "conflicting_asset");
      requireThat(this.usable(target), "unqualified_candidate");
    }
  }

  activate(tx: UnitOfWork, v: AssetVersion, reason: string) {
    this.commitChanges(tx, resolveDecision(this, { ...this.pin(v), action: "adopt", reason }).changes, reason);
  }

  describe(v: AssetVersion, choices?: Iterable<Asset>) {
    const asset = this.assets.get(v.assetId)!;
    const { status, supported, qualified, peer, ready, active } = this.eligibility(v, this.status(v));
    const visible = supported && status !== "withdrawn" && status !== "rejected";
    return {
      ...v,
      requires: visible ? v.requires : undefined,
      ...(v.mode === "memory" ? memoryEvidence(this, v, supported) : {}),
      trainingLabels: visible ? v.trainingLabels : undefined,
      topic: visible ? v.topic : undefined,
      content: visible ? v.content : undefined,
      status, supported, revision: asset.revision,
      ...(this.outputs.recipients(v) ? { workOutputRecipients: this.outputs.recipients(v) } : {}),
      conflict: supported && this.conflicts(v, choices), active,
      ...(this.admissions.has(v.id) ? { admissionSnapshot: this.admissions.get(v.id) } : {}),
      ...(v.study && status === "current" ? { needsRevalidation: this.needsRevalidation(v) } : {}),
      ...(v.mode === "team" ? { transferable: this.transferable(v) } : {}),
      ...(this.linked(v).length ? { atomic: this.linked(v).map((p) => this.pin(p)) } : {}),
      ...(peer ? { companion: this.pin(peer), jointQualified: ready } : {}),
      qualified,
    };
  }

  maintain() {
    if (!this.versions.size) return;
    this.scan ??= this.versions.values();
    let redactedCount = 0;
    const maxRedactionsPerTick = 256;
    while (redactedCount < maxRedactionsPerTick) {
      const item = this.scan.next();
      if (item.done) {
        this.scan = undefined;
        break;
      }
      const v = item.value;
      if (v.redacted) continue;
      const supportLost = v.claims?.length
        ? v.claims.some((c) => c.grants.every((g) => this.context.learningRevoked(g)))
        : v.independentSupport ? !this.liveGrants(v).length : v.grants.some((g) => this.context.learningRevoked(g));
      if (this.status(v) !== "withdrawn" && !supportLost && !v.parents.some((p) => this.parent(p)?.redacted) &&
        !(v.transferFrom && this.version(v.transferFrom)?.redacted) &&
          !(v.expiresAt && Date.parse(v.expiresAt) <= Date.now())) continue;

      const next: AssetVersion = {
        ...v,
        content: "",
        topic: "",
        requires: undefined,
        trainingLabels: undefined,
        claims: undefined,
        redacted: true,
      };
      const a = this.assets.get(v.assetId)!;
      this.host.store.command(this.host.bus, (tx) => {
        if (supportLost && v.mode === "memory" && v.claims?.length && this.status(v) === "current") {
          try {
            proposeSurvivingSplit(this, tx, v);
          } catch (err) {
            this.runtime.recordDiag("surviving_split_failed", err);
          }
        }
        if (v.kind === "skill") {
          this.evaluations.preserve(tx, v, v, a.versions);
          const team = this.partner(v);
          if (team) this.evaluations.preserve(tx, v, team, this.assets.get(team.assetId)!.versions);
        }
        put(tx, this.versions, v.id, next);
        this.save(tx, {
          ...a, revision: a.revision + 1,
          versions: a.versions.map((x) => (x.id === v.id ? next : x)),
          decisions: a.decisions.map((d) => (d.version === v.id ? { ...d, reason: "redacted" } : d)),
        });
      });
      this.host.retrievalIndex().purge(["auto:" + v.id, "lookup:" + v.id, "orig:" + v.id, "owner:" + v.id, v.id]);
      redactedCount++;
    }
    if (redactedCount > 0) {
      this.host.clearSupplyCache();
      this.host.retrievalIndex().syncEpoch(this.host.store.provenance.epoch);
    }
  }

  impact(id: string) {
    const graph = this.host.store.provenance;
    const affected = new Set([id, ...graph.descendants(id)]);
    for (const current of affected) {
      const value = this.version(current);
      const other = value && this.partner(value);
      for (const linked of [...(other ? [other] : []), ...(value ? this.linked(value) : [])]) {
        if (affected.has(linked.id)) continue;
        affected.add(linked.id);
        for (const child of graph.descendants(linked.id)) affected.add(child);
      }
    }
    affected.delete(id);
    return [...affected];
  }

  overview() { return assetOverview(this, this.assets, this.versions); }

  inheritedOriginalRefs(
    v: AssetVersion,
    actor: string,
    scope?: { roomId?: string; projectId?: string },
    grants?: string[],
  ): { ref: string; source: Source }[] {
    if (v.mode !== "memory" || v.promotedFrom || v.scope.kind === "workspace" || v.scope.kind === "session")
      return [];
    const proj = v.scope.kind === "project" ? this.context.activeProject(v.scope.id!) : undefined;
    if (v.scope.kind === "project" && (!proj || (scope?.roomId && !proj.sources.includes(scope.roomId))))
      return [];
    const seen = new Set<string>();
    const out: { ref: string; source: Source }[] = [];
    for (const g of this.liveGrants(v, grants)) {
      let s: Source;
      try {
        s = this.source(g);
      } catch (err) {
        this.runtime.recordDiag("inherited_original_source", err);
        continue;
      }
      if (s.record.kind !== "message" || !s.record.messageId) continue;
      const msg = this.host.sourceMessage(s.record.messageId);
      if (!msg || msg.dispatch || (v.scope.kind === "room" && msg.conversationId !== v.scope.id) ||
        (v.scope.kind === "project" && !proj!.sources.includes(msg.conversationId)))
        continue;
      const ref = this.context.roomReference(actor, msg);
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      out.push({ ref, source: s });
    }
    return out.sort((
      a,
      b,
    ) => a.source.record.time.localeCompare(b.source.record.time) || a.source.origin.localeCompare(b.source.origin));
  }

  private mountedByAgent(v: AssetVersion, actor: string, agentPin?: string | null): boolean {
    if (v.mode === "team") return false;
    const mount = this.agentHistory.candidates(actor, agentPin, v.mode)?.get(v.assetId);
    return Boolean(mount && mount.value.id === v.id && mount.valid());
  }

  private hasUninheritableParents(v: AssetVersion): boolean {
    return v.parents.length > 0 && !v.parents.every((pid) => {
      const p = this.versions.get(pid);
      return Boolean(p && p.mode === "memory" && !p.parents.length && v.scope.kind === "room" &&
        fingerprint(p.support) === fingerprint(v.support) &&
        this.usable(p));
    });
  }

  private inheritsScope(v: AssetVersion, actor: string, scope?: { roomId?: string; projectId?: string }): boolean {
    if (!this.runtime.policy.sessionInheritance || v.mode !== "memory" || v.kind === "usercard" ||
      this.hasUninheritableParents(v))
      return false;
    const session = this.host.bus.sessions.get(actor);
    if (!session || session.archivedAt || !session.communicationEnabled || session.provider === "reader")
      return false;
    if (!v.readers.some((t) => !this.agentHistory.isDetachedVersion(t.id, v.id) && this.host.bus.sessions.get(t.id)?.workspaceId === session.workspaceId))
      return false;
    if (v.partialQuote) {
      if ((v.scope.kind !== "room" && v.scope.kind !== "project") || v.support.length !== 1) return false;
      if (!this.inheritedOriginalRefs(v, actor, scope).some((x) => x.source.origin === v.support[0])) return false;
    }
    const readableMember = (roomId: string) => {
      const m = this.host.member(roomId, actor);
      return Boolean(m && m.historyScope !== "none");
    };
    if (v.scope.kind === "session") return false;
    if (v.scope.kind === "workspace") return true;
    if (v.scope.kind === "room")
      return (!scope?.roomId || scope.roomId === v.scope.id) && readableMember(v.scope.id!);
    if (scope?.projectId && scope.projectId !== v.scope.id) return false;
    const project = this.context.activeProject(v.scope.id!);
    if (!project) return false;
    if (scope?.roomId) return project.sources.includes(scope.roomId) && readableMember(scope.roomId);
    return project.sources.includes(actor) || project.sources.includes("dm_" + actor) ||
      project.sources.some(readableMember);
  }

  canRead(
    v: AssetVersion,
    actor: string,
    scope?: { roomId?: string; projectId?: string; agentPin?: string | null },
  ): boolean {
    if (this.mountedByAgent(v, actor, scope?.agentPin)) return true;
    if (this.agentHistory.isDetachedVersion(actor, v.id)) return false;
    return v.readers.some((r) => r.id === actor) || (this.usable(v) && this.inheritsScope(v, actor, scope));
  }

  inheritedReaders(v: AssetVersion): string[] {
    if (!this.runtime.policy.sessionInheritance || v.redacted || v.mode !== "memory" || v.kind === "usercard" ||
      v.scope.kind === "session" ||
      this.hasUninheritableParents(v))
      return [];
    const direct = new Set(v.readers.map((r) => r.id));
    const result: string[] = [];
    for (const session of this.host.bus.sessions.values()) {
      if (this.agentHistory.isDetachedVersion(session.id, v.id)) continue;
      if (!direct.has(session.id) && this.inheritsScope(v, session.id)) result.push(session.id);
    }
    return result.sort();
  }

  *allVersions(): Generator<AssetVersion> { yield* this.versions.values(); }

  *activeEvolvableVersions(): Generator<AssetVersion> {
    for (const a of this.assets.values()) {
      const v = this.current(a);
      if (!v || !this.usable(v)) continue;
      if ((a.mode === "individual" || a.mode === "team")
        ? this.runtime.enabled(a.mode)
        : (a.mode === "memory" && v.study && v.kind === "method" &&
          (this.runtime.enabled("team") || this.runtime.enabled("individual"))))
        yield v;
    }
  }

  *activeMemories(): Generator<AssetVersion> {
    if (!this.runtime.enabled("memory")) return;
    for (const a of this.assets.values()) {
      if (a.mode !== "memory") continue;
      const v = this.current(a);
      if (v && this.usable(v)) yield v;
    }
  }

  *versionsMatching(filter: { roomId?: string; projectId?: string } = {}): Generator<AssetVersion> {
    if (!this.runtime.enabled("memory")) return;
    if (filter.projectId) {
      const project = this.context.activeProject(filter.projectId);
      if (!project || (filter.roomId && !project.sources.includes(filter.roomId))) return;
    }
    for (const v of this.activeMemories()) {
      if ((filter.roomId || filter.projectId) && v.scope.kind === "session") continue;
      if (filter.roomId && filter.projectId) {
        if ((v.scope.kind === "room" && v.scope.id !== filter.roomId) ||
          (v.scope.kind === "project" && v.scope.id !== filter.projectId))
          continue;
      }
      else if (filter.roomId) {
        if ((v.scope.kind === "room" && v.scope.id !== filter.roomId) || v.scope.kind === "project") continue;
      }
      else if (filter.projectId) {
        if ((v.scope.kind === "project" && v.scope.id !== filter.projectId) || v.scope.kind === "room") continue;
      }
      yield v;
    }
  }

  allows(version: string, actor: string, roomId: string | undefined, sources: readonly string[]) {
    const v = this.version(version);
    if (!v || (v.scope.kind === "room" && roomId && v.scope.id !== roomId)) return false;
    const coveredByPinnedRef = Boolean(this.host.service<Agents>("agents")?.coversOriginal(v, actor, sources));
    // v1.1.1-check: Enforce `canRead()` (which evaluates `mountedByAgent` then `isDetachedVersion` BEFORE `v.readers.some`)
    // while honoring explicit in-flight pinned `agent:` refs (`coversOriginal`) on non-detached generation advances.
    if (!coveredByPinnedRef && !this.canRead(v, actor, roomId ? { roomId } : undefined)) return false;
    return this.usable(v) || (this.status(v) === "retired" && coveredByPinnedRef);
  }
}

function assetOverview(
  r: Registry,
  assets: ReadonlyMap<string, Asset>,
  versionsById: ReadonlyMap<string, AssetVersion>,
): LearningOverviewDto {
  return r.host.withinRead(() => r.curator.replay.withOverviewSnapshot(() => {
    const groups = new Map<string | null, Asset[]>();
    for (const a of assets.values()) {
      const cur = r.current(a);
      if (!cur) continue;
      const topic = conflictTopic(cur);
      const group = groups.get(topic) ?? [];
      group.push(a);
      groups.set(topic, group);
    }
    const versions = [...versionsById.values()].reverse().map((v) => r.describe(v, groups.get(conflictTopic(v)) ?? []));
    const byTopic = memoryTopics(versions.filter((v) => v.active && v.mode === "memory").map((v) => r.version(v.id)!));
    const allProbes = [...r.host.store.records<ProbeRecord>("curator.probes").values()];
    return {
      ...r.runtime.overview(),
      epoch: r.host.store.provenance.epoch,
      versions: versions.map((v) => {
        const raw = r.version(v.id)!;
        const inherited = v.active || v.status === "candidate" ? r.inheritedReaders(raw) : [];
        const replayEvidence = v.study ? r.curator.replay.summary(raw) : undefined;
        const isEvolvable = v.mode !== "memory" || (Boolean(v.study) && v.kind === "method");
        const reeval = (v.active || v.status === "current") && isEvolvable
          ? r.curator.research.ledger.reevalFlag(v.id)
          : undefined;
        const jointWith = r.curator.research.jointPartner(v.id);
        const overlaps = v.mode === "memory" && (v.active || v.status === "candidate") && v.content
          ? peers(raw, byTopic)
          : [];
        return {
          ...v,
          ...(inherited.length ? { inheritedReaders: inherited } : {}),
          ...(replayEvidence ? { replayEvidence } : {}),
          ...(reeval ? { needsReevaluation: reeval } : {}),
          ...(jointWith ? { jointWith } : {}),
          ...(v.active && isEvolvable ? {
            ...(v.study
              ? {
                observations: r.curator.research.recurrences(v.id),
                recurrenceAudit: r.curator.research.recurrenceAudit(v.id),
              }
              : {}),
            reflection: r.curator.reflection.status(raw),
          } : {}),
          ...(overlaps.length ? { overlaps } : {}),
        };
      }),
      supplies: r.host.store.provenance.deliveries().map((row) => {
        const pin = typeof row.authority === "string" && row.authority.split(":")[1];
        const agent = pin && r.agentHistory.attribution(pin);
        return agent ? { ...row, agent } : row;
      }),
      indirect: r.host.store.provenance.indirect(),
      mechanisms: r.curator.research.ledger.listMechanisms(),
      platformIssues: r.curator.research.ledger.listPlatformIssues(),
      diagnostics: [
        ...r.runtime.recentDiagnostics(),
        ...(r.host.service<MemoryMaintainer>("memory")?.autoCapture.recentDiagnostics() ?? []),
        ...r.curator.pipeline.recentDiagnostics(),
      ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40),
      memoryOwnerRetry: r.host.service<MemoryMaintainer>("memory")?.autoCapture.listOwnerRetryKeys() ?? [],
      probeAudit: {
        totalProbes: allProbes.length,
        todayCalls: r.runtime.probeCallsToday(),
        recent: allProbes.slice(-12).map(({ ref, studyKey, node, at, accounting }) => ({
          ref,
          studyKey,
          node,
          at,
          accounting,
        })),
      },
      history: [...assets.values()].map((a) => ({
        assetId: a.id,
        decisions: a.decisions.map(({ at, version, action, batch }) => ({ at, version, action, batch })),
      })),
      sampleEvidence: r.admission.samplePoolReport(),
    };
  }));
}
