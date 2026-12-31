import { put, type UnitOfWork } from "@keelbay/core";
import { fingerprint } from "../catalog.js";
import type { Host } from "../host.js";
import { tokenizeText } from "../retrieval.js";
import type { Asset, AssetVersion } from "./asset-contract.js";
import { normalizeLedgerText } from "./memory-ledger.js";
import type { Registry } from "./registry.js";
import { eraseOnRevocation } from "./sweep.js";
import { policyOf } from "./team-policy.js";

const MECHANISM_MIN_ROOTS = 3;
export const JOINT = 4;
export const ENTRY_FAILS = 3;
export const ENTRY_HOLD_EFFECTIVE = 3;
const BASE_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 48 * 60 * 60 * 1000;

export type EntryStat = {
  id: string;
  assetId: string;
  versionId?: string;
  ruleId: string;
  effective: number;
  ignored: number;
  usedPoorly: number;
  updatedAt: string;
};

export type ActiveStudyRound = {
  setId: string;
  studyKey: string;
  roundFingerprint: string;
  trainKeys: string[];
  joint: boolean;
  baseline?: string;
  unseenRoots: string[];
  startedAt: string;
};

export type CompletedStudyRound = {
  setId: string;
  studyKey: string;
  roundFingerprint: string;
  outcome: "abstain" | "terminal_failed" | "exhausted" | "dead_candidate";
  unseenRoots: string[];
  at: string;
};

export type MechanismEntry = {
  id: string;
  layer: "individual" | "team";
  actor: string;
  scopeKey: string;
  scopeKind?: "room" | "project" | "session" | "workspace";
  scopeId?: string;
  memberIds?: string[];
  reviewer?: string;
  cause: "practice" | "team";
  canonical: string;
  aliases: string[];
  findings?: string[];
  components: { hard: number; align: number; eff: number; proc: number };
  roots: string[];
  assessmentKeys: string[];
  frozenPartition?: { trainSourceKeys: string[]; heldOutUnseenKeys: string[]; frozenAt: string };
  activeRound?: ActiveStudyRound;
  lastProposedRound?: ActiveStudyRound;
  completedRounds?: CompletedStudyRound[];
  waitingEvidence?: {
    neededUnseen: number;
    availableUnseen: number;
    effectiveNoise: number;
    realAaCount: number;
    updatedAt: string
  };
  status: "pooling" | "ready" | "waiting_for_evidence" | "studying" | "resting" | "resolved";
  urgent?: boolean;
  emptyStreak: number;
  restingUntil?: number;
  updatedAt: string;
};

export type PlatformIssue = {
  id: string;
  cause: "platform" | "permissions";
  finding: string;
  assessmentKey: string;
  workId?: string;
  at: string;
  resolvedAt?: string;
  note?: string;
};

export type ReevalFlag = {
  targetVersion: string;
  targetMode: "individual" | "team";
  triggerVersion: string;
  triggerMode: "individual" | "team";
  triggerAction: string;
  reason: string;
  at: string;
};

const mechStop = new Set("the a an in on for to of with by at is are was were when while if that this it does did not no without".split(" "));

function stemLatin(w: string): string {
  if (w.length <= 4) return w;
  if (w.endsWith("ies") && w.length > 5) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length > 6) return w.slice(0, -3);
  if ((w.endsWith("ed") || w.endsWith("es")) && w.length > 5) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function mechanismTokens(phrase: string): Set<string> {
  const out = new Set<string>();
  const cleaned = normalizeLedgerText(phrase).replace(/[./-]+/g, " ");
  for (const tok of tokenizeText(cleaned, { hanMode: "bigram_or_single", minLatinLen: 3, splitCode: false })) {
    if (/^\p{Script=Han}/u.test(tok)) out.add(tok);
    else if (tok.length >= 3 && !mechStop.has(tok)) out.add(stemLatin(tok));
  }
  return out;
}

export function mechanismsCompatible(a: string, b: string): boolean {
  const na = normalizeLedgerText(a);
  const nb = normalizeLedgerText(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = mechanismTokens(na);
  const tb = mechanismTokens(nb);
  if (!ta.size || !tb.size) return false;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return (union > 0 && inter / union >= 0.45) || (inter >= 2 && inter / Math.min(ta.size, tb.size) >= 0.65);
}

export const mergeableMechanism = (e: MechanismEntry) =>
  e.status === "pooling" || e.status === "ready" || e.status === "waiting_for_evidence" || e.status === "resting";

export const mechanismBucket = (e: MechanismEntry) => [e.layer, e.actor, e.scopeKey, e.cause].join("|");

const isMeasurable = (c: MechanismEntry["components"]) => c.hard > 0 || c.align > 0 || c.proc > 0;
const readyOrPooling = (m: MechanismEntry, extraReady = false): MechanismEntry["status"] =>
  isMeasurable(m.components) && (m.urgent || m.roots.length >= MECHANISM_MIN_ROOTS || extraReady) ? "ready" : "pooling";

function appendCompletedRound(
  prior: readonly CompletedStudyRound[] | undefined,
  round: ActiveStudyRound | undefined,
  outcome: CompletedStudyRound["outcome"],
  at: string,
): CompletedStudyRound[] | undefined {
  const list = prior ?? [];
  if (!round) return list.length ? [...list] : undefined;
  return [
    ...list.filter((r) => r.studyKey !== round.studyKey),
    {
      setId: round.setId,
      studyKey: round.studyKey,
      roundFingerprint: round.roundFingerprint,
      outcome,
      unseenRoots: [...round.unseenRoots],
      at,
    },
  ].slice(-32);
}

/** Durable RAQS §4.3 Mechanism Ledger, Platform/Permissions Issues log, and cross-layer re-evaluation tracker. */
export class MechanismLedger {
  private readonly entries: Map<string, MechanismEntry>;
  private readonly issues: Map<string, PlatformIssue>;
  private readonly reevals: Map<string, ReevalFlag>;
  private readonly tidyMarks: Map<string, string>;
  private readonly jointDay: Map<string, string>;
  private readonly entryStats: Map<string, EntryStat>;

  constructor(private readonly host: Host) {
    this.entries = host.store.records("curator.mechanisms");
    this.issues = host.store.records("curator.platform_issues");
    this.reevals = host.store.records("curator.reeval");
    this.tidyMarks = host.store.records("curator.tidy_marks");
    this.jointDay = host.store.records("curator.joint_day");
    this.entryStats = host.store.records("curator.entry_stats");
  }

  private putRow<T>(tx: UnitOfWork, table: string, map: Map<string, T>, key: string, value: T) {
    this.host.store.putRecord(tx, table, key, value);
    put(tx, map, key, value);
  }

  private saveMechanism(tx: UnitOfWork, entry: MechanismEntry) {
    this.putRow(tx, "curator.mechanisms", this.entries, entry.id, entry);
  }

  recordEntryOutcome(
    tx: UnitOfWork,
    assetId: string,
    ruleIds: readonly string[],
    outcome: "effective" | "ignored" | "used_poorly",
    versionId?: string,
  ) {
    const now = new Date().toISOString();
    for (const ruleId of new Set(ruleIds)) {
      const id = versionId
        ? fingerprint(["entry_stat/v2", assetId, versionId, ruleId])
        : fingerprint(["entry_stat/v1", assetId, ruleId]);
      const cur = this.entryStats.get(id) ?? {
        id, assetId, ...(versionId
          ? { versionId }
          : {}), ruleId, effective: 0, ignored: 0, usedPoorly: 0, updatedAt: now,
      };
      this.putRow(tx, "curator.entry_stats", this.entryStats, id, {
        ...cur,
        ...(versionId ? { versionId } : {}),
        effective: cur.effective + (outcome === "effective" ? 1 : 0),
        ignored: cur.ignored + (outcome === "ignored" ? 1 : 0),
        usedPoorly: cur.usedPoorly + (outcome === "used_poorly" ? 1 : 0),
        updatedAt: now,
      });
    }
  }

  entryStatsForAsset(assetId: string, versionId?: string): EntryStat[] {
    return [...this.entryStats.values()].filter(
      (st) => st.assetId === assetId && (versionId === undefined || st.versionId === versionId),
    );
  }

  entryGuidanceForAsset(assetId: string, versionId?: string) {
    const pruneOrRewrite: { ruleId: string; ignored: number; usedPoorly: number }[] = [];
    const holding: { ruleId: string; effective: number }[] = [];
    for (const st of this.entryStatsForAsset(assetId, versionId)) {
      if (st.ignored + st.usedPoorly >= ENTRY_FAILS && st.effective === 0) {
        pruneOrRewrite.push({ ruleId: st.ruleId, ignored: st.ignored, usedPoorly: st.usedPoorly });
      }
      else if (st.effective >= ENTRY_HOLD_EFFECTIVE) {
        holding.push({ ruleId: st.ruleId, effective: st.effective });
      }
    }
    return { pruneOrRewrite, holding };
  }

  resolvePlatformIssue(tx: UnitOfWork, issueId: string, note?: string): PlatformIssue | undefined {
    const cur = this.issues.get(issueId);
    if (!cur) return undefined;
    const next: PlatformIssue = { ...cur, resolvedAt: new Date().toISOString(), ...(note ? { note } : {}) };
    this.putRow(tx, "curator.platform_issues", this.issues, issueId, next);
    return next;
  }

  recordAssessment(
    tx: UnitOfWork,
    input: {
      assessmentKey: string;
      root: string;
      layer: "individual" | "team";
      actor: string;
      scopeKey: string;
      scopeKind?: "room" | "project" | "session" | "workspace";
      scopeId?: string;
      memberIds?: string[];
      reviewer?: string;
      cause: "practice" | "team" | "memory" | "platform" | "permissions" | "uncertain" | "none";
      mechanism: string;
      finding: string;
      hard: number;
      align: number;
      eff: number;
      proc: number;
      opensAtOnce: boolean;
      taskSpecific?: boolean;
      workId?: string;
      supersedesKeys?: string[];
    },
  ): MechanismEntry | undefined {
    if (input.taskSpecific || input.cause === "none" || input.cause === "uncertain") return undefined;
    if (input.cause === "platform" || input.cause === "permissions") {
      const id = fingerprint(["platform_issue/v1", input.cause, normalizeLedgerText(input.finding).slice(0, 120)]);
      if (!this.issues.has(id)) {
        this.putRow(tx, "curator.platform_issues", this.issues, id, {
          id, cause: input.cause, finding: input.finding, assessmentKey: input.assessmentKey,
          ...(input.workId ? { workId: input.workId } : {}), at: new Date().toISOString(),
        });
      }
      return undefined;
    }
    if (input.cause !== "practice" && input.cause !== "team") return undefined;

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const matched = [...this.entries.values()].find(
      (row) =>
        row.layer === input.layer && row.actor === input.actor && row.scopeKey === input.scopeKey &&
        row.cause === input.cause && row.status !== "resolved" &&
        (row.roots.includes(input.root) || mechanismsCompatible(row.canonical, input.mechanism) ||
          row.aliases.some((alias) => mechanismsCompatible(alias, input.mechanism))),
    );

    if (matched) {
      const isNewRoot = !matched.roots.includes(input.root);
      const roots = isNewRoot ? [...matched.roots, input.root] : matched.roots;
      const sup = input.supersedesKeys?.length ? new Set(input.supersedesKeys) : undefined;
      const baseKeys = sup ? matched.assessmentKeys.filter((k) => !sup.has(k)) : matched.assessmentKeys;
      const assessmentKeys = baseKeys.includes(input.assessmentKey) ? baseKeys : [...baseKeys, input.assessmentKey];
      const fp = matched.frozenPartition;
      const frozenPartition =
        fp && isNewRoot && !fp.trainSourceKeys.includes(input.assessmentKey)
          ? {
            ...fp,
            heldOutUnseenKeys: fp.heldOutUnseenKeys.includes(input.assessmentKey)
              ? fp.heldOutUnseenKeys
              : [...fp.heldOutUnseenKeys, input.assessmentKey],
          }
          : fp;
      const shortFinding = input.finding.trim().slice(0, 320);
      const prevFindings = matched.findings ?? [];
      const findings = shortFinding && !prevFindings.includes(shortFinding)
        ? [...prevFindings, shortFinding].slice(-4)
        : prevFindings;
      const components = {
        hard: Math.max(matched.components.hard, input.hard),
        align: Math.max(matched.components.align, input.align),
        eff: Math.max(matched.components.eff, input.eff),
        proc: Math.max(matched.components.proc, input.proc),
      };
      const urgent = Boolean(matched.urgent || input.opensAtOnce);
      const cooling = matched.status === "resting" && (matched.restingUntil ?? 0) > now;
      let status = matched.status;
      if (isMeasurable(components) && status !== "studying") {
        if ((status === "waiting_for_evidence" && isNewRoot) || urgent ||
          (!cooling && roots.length >= MECHANISM_MIN_ROOTS && status !== "waiting_for_evidence"))
          status = "ready";
        else if (status === "resting" && !cooling) status = "pooling";
      }
      const next: MechanismEntry = {
        ...matched,
        ...(input.scopeKind && !matched.scopeKind ? { scopeKind: input.scopeKind } : {}),
        ...(input.scopeId && !matched.scopeId ? { scopeId: input.scopeId } : {}),
        ...(input.memberIds?.length && !matched.memberIds ? { memberIds: [...input.memberIds] } : {}),
        ...(input.reviewer && !matched.reviewer ? { reviewer: input.reviewer } : {}),
        aliases: matched.aliases.includes(input.mechanism)
          ? matched.aliases
          : [...matched.aliases, input.mechanism].slice(0, 16),
        ...(findings.length ? { findings } : {}),
        components, roots, assessmentKeys,
        ...(frozenPartition ? { frozenPartition } : {}),
        ...(status === "ready" && matched.status === "waiting_for_evidence" ? { waitingEvidence: undefined } : {}),
        status, urgent, updatedAt: nowIso,
      };
      this.saveMechanism(tx, next);
      return next;
    }

    const pureEff = input.hard === 0 && input.align === 0 && input.proc === 0 && input.eff > 0;
    const entry: MechanismEntry = {
      id: fingerprint([
        "mech/v1",
        input.layer,
        input.actor,
        input.scopeKey,
        input.cause,
        normalizeLedgerText(input.mechanism),
      ]),
      layer: input.layer, actor: input.actor, scopeKey: input.scopeKey,
      ...(input.scopeKind ? { scopeKind: input.scopeKind } : {}),
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.memberIds?.length ? { memberIds: [...input.memberIds] } : {}),
      ...(input.reviewer ? { reviewer: input.reviewer } : {}),
      cause: input.cause, canonical: input.mechanism, aliases: [input.mechanism],
      ...(input.finding.trim() ? { findings: [input.finding.trim().slice(0, 320)] } : {}),
      components: { hard: input.hard, align: input.align, eff: input.eff, proc: input.proc },
      roots: [input.root], assessmentKeys: [input.assessmentKey],
      status: !pureEff && input.opensAtOnce ? "ready" : "pooling",
      urgent: input.opensAtOnce, emptyStreak: 0, updatedAt: nowIso,
    };
    this.saveMechanism(tx, entry);
    return entry;
  }

  markStudying(tx: UnitOfWork, mechanismId: string, activeRound?: ActiveStudyRound) {
    const row = this.entries.get(mechanismId);
    // W14-DEFECT-05: Never transition a resolved mechanism directly back to studying (use `reopenForStudyKeys`),
    // and unconditionally clear any prior `activeRound` before assigning an explicit new round.
    if (!row || row.status === "resolved") return;
    const updated: MechanismEntry = {
      ...row, status: "studying", waitingEvidence: undefined, updatedAt: new Date().toISOString(),
    };
    delete updated.activeRound;
    delete updated.lastProposedRound;
    if (activeRound) updated.activeRound = activeRound;
    this.saveMechanism(tx, updated);
  }

  finishRound(
    tx: UnitOfWork,
    mechanismId: string,
    outcome: CompletedStudyRound["outcome"],
    nextStatus?: MechanismEntry["status"],
  ) {
    const row = this.entries.get(mechanismId);
    // W14-DEFECT-05: Require in-transaction `studying` status & active round; constrain `nextStatus` to legal post-round states.
    if (!row || row.status !== "studying" || !row.activeRound) return;
    const allowedPostRound = new Set<MechanismEntry["status"]>(["pooling", "ready", "resting", "waiting_for_evidence"]);
    const resolvedStatus = nextStatus && allowedPostRound.has(nextStatus) ? nextStatus : readyOrPooling(row);
    const nowIso = new Date().toISOString();
    const completedRounds = appendCompletedRound(row.completedRounds, row.activeRound, outcome, nowIso);
    const updated: MechanismEntry = {
      ...row, status: resolvedStatus,
      ...(completedRounds ? { completedRounds } : {}), updatedAt: nowIso,
    };
    delete updated.activeRound;
    this.saveMechanism(tx, updated);
  }

  clearActiveRound(tx: UnitOfWork, mechanismId: string) {
    const row = this.entries.get(mechanismId);
    // W14-DEFECT-05 sibling guard (matching `releaseStudying`): never resurrect non-studying / resolved rows.
    if (!row || row.status !== "studying") return;
    const updated: MechanismEntry = { ...row, status: readyOrPooling(row), updatedAt: new Date().toISOString() };
    delete updated.activeRound;
    this.saveMechanism(tx, updated);
  }

  freezePartition(tx: UnitOfWork, mechanismId: string, trainSourceKeys: string[], heldOutUnseenKeys: string[]) {
    const row = this.entries.get(mechanismId);
    if (!row) return;
    this.saveMechanism(tx, {
      ...row,
      frozenPartition: {
        trainSourceKeys: [...trainSourceKeys],
        heldOutUnseenKeys: [...heldOutUnseenKeys],
        frozenAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    });
  }

  markWaitingForEvidence(
    tx: UnitOfWork,
    mechanismId: string,
    info: { neededUnseen: number; availableUnseen: number; effectiveNoise: number; realAaCount: number },
  ) {
    const row = this.entries.get(mechanismId);
    if (!row || row.status === "resolved" || row.status === "studying") return;
    const nowIso = new Date().toISOString();
    this.saveMechanism(
      tx,
      { ...row, status: "waiting_for_evidence", waitingEvidence: { ...info, updatedAt: nowIso }, updatedAt: nowIso },
    );
  }

  waitingMechanisms(): MechanismEntry[] {
    return [...this.entries.values()].filter((m) => m.status === "waiting_for_evidence");
  }

  releaseStudying(tx: UnitOfWork, mechanismId: string) {
    const row = this.entries.get(mechanismId);
    if (!row || row.status !== "studying") return;
    const updated: MechanismEntry = { ...row, status: readyOrPooling(row), updatedAt: new Date().toISOString() };
    delete updated.activeRound;
    this.saveMechanism(tx, updated);
  }

  markEmptyStudy(tx: UnitOfWork, assessmentKeys: readonly string[], outcome: "abstain" | "exhausted" = "abstain") {
    const keySet = new Set(assessmentKeys);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    for (const row of this.entries.values()) {
      if (!row.assessmentKeys.some((k) => keySet.has(k))) continue;
      const streak = row.emptyStreak + 1;
      const delay = Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, streak - 1));
      const completedRounds = appendCompletedRound(
        row.completedRounds,
        row.activeRound ?? row.lastProposedRound,
        outcome,
        nowIso,
      );
      const updated: MechanismEntry = {
        ...row, status: "resting", urgent: false, emptyStreak: streak, restingUntil: now + delay,
        ...(completedRounds ? { completedRounds } : {}), updatedAt: nowIso,
      };
      delete updated.activeRound;
      delete updated.lastProposedRound;
      this.saveMechanism(tx, updated);
    }
  }

  markProposed(tx: UnitOfWork, assessmentKeys: readonly string[]) {
    const keySet = new Set(assessmentKeys);
    const nowIso = new Date().toISOString();
    for (const row of this.entries.values()) {
      if (!row.assessmentKeys.some((k) => keySet.has(k))) continue;
      const updated: MechanismEntry = {
        ...row, status: "resolved", urgent: false, emptyStreak: 0, restingUntil: undefined,
        ...(row.activeRound ? { lastProposedRound: row.activeRound } : {}), updatedAt: nowIso,
      };
      delete updated.activeRound;
      this.saveMechanism(tx, updated);
    }
  }

  reopenForStudyKeys(tx: UnitOfWork, assessmentKeys: readonly string[]) {
    const keySet = new Set(assessmentKeys);
    const nowIso = new Date().toISOString();
    for (const row of this.entries.values()) {
      if (row.status !== "resolved" || !row.assessmentKeys.some((k) => keySet.has(k))) continue;
      const updated: MechanismEntry = {
        ...row, status: readyOrPooling(row, (row.frozenPartition?.heldOutUnseenKeys.length ?? 0) > 0),
        restingUntil: undefined, updatedAt: nowIso,
      };
      delete updated.activeRound;
      delete updated.lastProposedRound;
      this.saveMechanism(tx, updated);
    }
  }

  markUrgent(tx: UnitOfWork, assessmentKey: string) {
    const nowIso = new Date().toISOString();
    for (const row of this.entries.values()) {
      if (!row.assessmentKeys.includes(assessmentKey) || !isMeasurable(row.components) || row.status === "resolved" ||
        row.status === "studying")
        continue;
      this.saveMechanism(tx, { ...row, urgent: true, status: "ready", updatedAt: nowIso });
    }
  }

  sameMechanism(assessmentKeys: readonly string[]): boolean {
    return assessmentKeys.length >= 2 &&
      [...this.entries.values()].some((m) => assessmentKeys.every((k) => m.assessmentKeys.includes(k)));
  }

  poolingGroupsForTidy(): { groupKey: string; signature: string; entries: MechanismEntry[]; waitingOnly: boolean }[] {
    const groups = new Map<string, MechanismEntry[]>();
    for (const m of this.entries.values()) {
      if (!mergeableMechanism(m)) continue;
      const key = mechanismBucket(m);
      (groups.get(key) ?? (groups.set(key, []), groups.get(key)!)).push(m);
    }
    const out: { groupKey: string; signature: string; entries: MechanismEntry[]; waitingOnly: boolean }[] = [];
    for (const [groupKey, list] of groups) {
      if (list.length < 2) continue;
      const waitingOnly = !list.some((e) => e.status === "pooling");
      if (waitingOnly &&
        (list.some((e) => e.status === "ready") || list.filter((e) => e.status === "waiting_for_evidence").length < 2))
        continue;
      list.sort((a, b) => a.id.localeCompare(b.id));
      const signature = fingerprint(list.map((e) => [e.id, e.canonical, e.status, e.roots.length]));
      if (this.tidyMarks.get(groupKey) === signature) continue;
      out.push({ groupKey, signature, entries: list, waitingOnly });
    }
    return out;
  }

  markTidyChecked(tx: UnitOfWork, groupKey: string, signature: string) {
    this.putRow(tx, "curator.tidy_marks", this.tidyMarks, groupKey, signature);
  }

  mergeMechanisms(tx: UnitOfWork, canonicalId: string, aliasIds: readonly string[]): MechanismEntry | undefined {
    let target = this.entries.get(canonicalId);
    if (!target || !mergeableMechanism(target)) return undefined;
    const validAliases = aliasIds
      .filter((aid) => aid !== canonicalId)
      .map((aid) => this.entries.get(aid))
      .filter((o): o is MechanismEntry => Boolean(
        o && mergeableMechanism(o) && o.layer === target!.layer && o.actor === target!.actor &&
          o.scopeKey === target!.scopeKey &&
          o.cause === target!.cause,
      ));
    if (!validAliases.length) return target;
    if (target.status === "pooling" && !target.frozenPartition) {
      const anchored = validAliases.find((o) => o.frozenPartition || o.status !== "pooling");
      if (anchored) {
        validAliases.splice(validAliases.indexOf(anchored), 1, target);
        target = anchored;
      }
    }
    const roots = new Set(target.roots);
    const prevRootCount = roots.size;
    const assessmentKeys = new Set(target.assessmentKeys);
    const aliases = new Set(target.aliases);
    const findings = new Set(target.findings ?? []);
    const completedRounds = [...(target.completedRounds ?? [])];
    const frozenPartition = target.frozenPartition
      ? {
        ...target.frozenPartition,
        trainSourceKeys: [...target.frozenPartition.trainSourceKeys],
        heldOutUnseenKeys: [...target.frozenPartition.heldOutUnseenKeys],
      }
      : undefined;
    let { hard, align, eff, proc } = target.components;
    let urgent = !!target.urgent;
    for (const other of validAliases) {
      for (const r of other.roots) roots.add(r);
      for (const k of other.assessmentKeys) {
        assessmentKeys.add(k);
        if (frozenPartition && !frozenPartition.trainSourceKeys.includes(k) &&
          !frozenPartition.heldOutUnseenKeys.includes(k)) {
          frozenPartition.heldOutUnseenKeys.push(k);
        }
      }
      for (const al of other.aliases) aliases.add(al);
      for (const f of other.findings ?? []) findings.add(f);
      for (const cr of other.completedRounds ?? []) if (!completedRounds.some((x) => x.studyKey === cr.studyKey))
        completedRounds.push(cr);
      hard = Math.max(hard, other.components.hard);
      align = Math.max(align, other.components.align);
      eff = Math.max(eff, other.components.eff);
      proc = Math.max(proc, other.components.proc);
      if (other.urgent) urgent = true;
      this.host.store.removeRecord(tx, "curator.mechanisms", other.id);
      tx.rollback(() => this.entries.set(other.id, other));
      this.entries.delete(other.id);
    }
    const nextRoots = [...roots];
    const addedNewRoot = nextRoots.length > prevRootCount;
    const cooling = target.status === "resting" && (target.restingUntil ?? 0) > Date.now();
    let nextStatus = target.status;
    if (isMeasurable({ hard, align, eff, proc })) {
      if (
        (target.status === "waiting_for_evidence" && addedNewRoot) ||
        (target.status === "resting" && (addedNewRoot || !cooling) &&
          (urgent || nextRoots.length >= MECHANISM_MIN_ROOTS)) ||
        (target.status === "pooling" && (urgent || nextRoots.length >= MECHANISM_MIN_ROOTS))
      ) nextStatus = "ready";
    }
    const next: MechanismEntry = {
      ...target,
      aliases: [...aliases].slice(0, 16),
      ...(findings.size ? { findings: [...findings].slice(-4) } : {}),
      roots: nextRoots, assessmentKeys: [...assessmentKeys],
      ...(frozenPartition ? { frozenPartition } : {}),
      ...(completedRounds.length ? { completedRounds: completedRounds.slice(-32) } : {}),
      ...(nextStatus === "ready" && target.status === "waiting_for_evidence" ? { waitingEvidence: undefined } : {}),
      ...(nextStatus === "ready" && target.status === "resting" ? { restingUntil: undefined } : {}),
      components: { hard, align, eff, proc }, urgent, status: nextStatus, updatedAt: new Date().toISOString(),
    };
    this.saveMechanism(tx, next);
    return next;
  }

  jointStudyCandidates(now = Date.now()): MechanismEntry[] | undefined {
    const today = new Date(now).toISOString().slice(0, 10);
    const byBucket = new Map<string, MechanismEntry[]>();
    for (const m of this.entries.values()) {
      if (!isMeasurable(m.components) || m.status !== "pooling" || m.roots.length >= MECHANISM_MIN_ROOTS ||
        this.jointDay.get(m.actor) === today)
        continue;
      const key = mechanismBucket(m);
      (byBucket.get(key) ?? (byBucket.set(key, []), byBucket.get(key)!)).push(m);
    }
    let best: MechanismEntry[] | undefined;
    for (const list of byBucket.values()) {
      if (list.length < 2) continue;
      const chosen = list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, JOINT);
      if (!best || chosen.length > best.length) best = chosen;
    }
    return best;
  }

  markJointUsed(tx: UnitOfWork, actor: string, now = Date.now()) {
    this.putRow(tx, "curator.joint_day", this.jointDay, actor, new Date(now).toISOString().slice(0, 10));
  }

  readyMechanisms(now = Date.now()): MechanismEntry[] {
    return [...this.entries.values()]
      .filter((m) => isMeasurable(m.components) && m.status !== "resolved" && m.status !== "studying" &&
        (m.urgent ||
          ((m.status !== "resting" || (m.restingUntil ?? 0) <= now) &&
            (m.status === "ready" || m.roots.length >= MECHANISM_MIN_ROOTS))))
      .sort((
        a,
        b,
      ) => Number(!!b.urgent) - Number(!!a.urgent) || b.components.hard - a.components.hard ||
        b.roots.length - a.roots.length);
  }

  flagCrossLayerDependents(
    tx: UnitOfWork,
    changed: AssetVersion,
    action: string,
    assets: ReadonlyMap<string, Asset>,
    currentOf: (a: Asset) => AssetVersion | undefined,
    canRead: (v: AssetVersion, actor: string, scope?: { roomId?: string; projectId?: string }) => boolean,
    projectBinding?: (roomId: string, projectId: string) => unknown,
  ) {
    const isStudiedMethod = changed.mode === "memory" && changed.kind === "method" && !!changed.study;
    if ((changed.mode !== "individual" && changed.mode !== "team" && !isStudiedMethod) ||
      !["adopt", "rollback", "retire", "withdraw"].includes(action))
      return;
    const isIndTrigger = changed.mode === "individual" || isStudiedMethod;
    if (isIndTrigger && changed.scope.kind === "session") return;
    const now = new Date().toISOString();
    const inSameScope = (ind: AssetVersion, teamRoomId?: string): boolean => {
      if (ind.scope.kind === "workspace") return true;
      if (ind.scope.kind === "session" || !teamRoomId) return false;
      if (ind.scope.kind === "room") return ind.scope.id === teamRoomId;
      return ind.scope.kind === "project" && Boolean(projectBinding?.(teamRoomId, ind.scope.id!));
    };
    const targetMode: "individual" | "team" = isIndTrigger ? "team" : "individual";
    const triggerMode: "individual" | "team" = isIndTrigger ? "individual" : "team";
    for (const a of assets.values()) {
      if (a.mode !== targetMode) continue;
      const targetVer = currentOf(a);
      if (!targetVer || targetVer.redacted) continue;
      const teamVer = isIndTrigger ? targetVer : changed;
      const indVer = isIndTrigger ? changed : targetVer;
      const roomId = teamVer.scope.kind === "room" ? teamVer.scope.id : undefined;
      if (!inSameScope(indVer, roomId)) continue;
      const affected = (isIndTrigger && isStudiedMethod) ||
        policyOf(teamVer).members.some((m) => indVer.readers.some((r) => r.id === m) ||
          canRead(indVer, m, roomId ? { roomId } : undefined));
      if (!affected) continue;
      this.putRow(tx, "curator.reeval", this.reevals, targetVer.id, {
        targetVersion: targetVer.id, targetMode, triggerVersion: changed.id, triggerMode, triggerAction: action,
        reason: isIndTrigger
          ? `Member ${changed.kind} "${changed.topic}" changed (${action})`
          : `Team policy "${changed.topic}" changed (${action})`,
        at: now,
      });
    }
  }

  clearReeval(tx: UnitOfWork, versionId: string) {
    const prev = this.reevals.get(versionId);
    if (!prev) return;
    this.host.store.removeRecord(tx, "curator.reeval", versionId);
    tx.rollback(() => this.reevals.set(versionId, prev));
    this.reevals.delete(versionId);
  }

  reevalFlag(versionId: string): ReevalFlag | undefined { return this.reevals.get(versionId); }
  listMechanisms(): MechanismEntry[] { return [...this.entries.values()]; }
  listPlatformIssues(): PlatformIssue[] { return [...this.issues.values()]; }
  listReevals(): ReevalFlag[] { return [...this.reevals.values()]; }

  register(r: Registry) {
    const sessionRevoked = (sid: string) => {
      const s = this.host.bus.sessions.get(sid);
      return !s || !!s.archivedAt || !s.communicationEnabled;
    };
    const scopeRevoked = (entry: MechanismEntry): boolean => {
      if (!entry.scopeKind && entry.layer === "team" && !entry.memberIds?.length && /^[a-f0-9]{64}$/.test(entry.actor))
        return false;
      const people = entry.layer === "team" && entry.memberIds?.length
        ? [...new Set([...entry.memberIds, ...(entry.reviewer ? [entry.reviewer] : [])])]
        : [entry.actor];
      if (people.some(sessionRevoked)) return true;
      const roomId = entry.scopeKind === "room"
        ? entry.scopeId
        : !entry.scopeKind && entry.scopeKey.startsWith("room:") ? entry.scopeKey.slice(5) : undefined;
      const projectId = entry.scopeKind === "project"
        ? entry.scopeId
        : !entry.scopeKind && entry.scopeKey.startsWith("project:") ? entry.scopeKey.slice(8) : undefined;
      if (roomId &&
        people.some((pid) => {
          const m = this.host.member(roomId, pid);
          return !m || m.historyScope === "none";
        }))
        return true;
      if (projectId && !r.context.activeProject(projectId)) return true;
      return false;
    };
    eraseOnRevocation(this.host, "curator.mechanisms", this.entries, (e) =>
      scopeRevoked(e) ||
        (e.assessmentKeys.length > 0 && e.assessmentKeys.every((k) => r.curator.research.isAssessmentRevoked(k))));
    eraseOnRevocation(
      this.host,
      "curator.platform_issues",
      this.issues,
      (i) => r.curator.research.isAssessmentRevoked(i.assessmentKey),
    );
    eraseOnRevocation(this.host, "curator.reeval", this.reevals, (f) => {
      const tv = r.version(f.targetVersion);
      const sv = r.version(f.triggerVersion);
      return !tv || !!tv.redacted || !sv || !!sv.redacted;
    });
    eraseOnRevocation(this.host, "curator.entry_stats", this.entryStats, (st) => {
      const asset = r.host.store.records<Asset>("learning.assets").get(st.assetId);
      if (!asset) return true;
      if (st.versionId) {
        const ver = asset.versions.find((v) => v.id === st.versionId);
        return !ver || Boolean(ver.redacted) || r.status(ver) === "withdrawn" || r.status(ver) === "rejected";
      }
      return !asset.versions.some((v) => !v.redacted && r.status(v) !== "withdrawn");
    });
  }
}

// ── Subtraction RSI (4-arm rule ablation) & Unified Full-Cost F/s ROI (ported from RAQS) ──

export type AblationArmMetrics = { tasks: number; hardPassRate: number; qualityScore: number; costPerTask: number };
export type FourArmAblationInput = {
  ruleA: { id: string; label: string; maintenanceCost: number };
  ruleB: { id: string; label: string; maintenanceCost: number };
  arms: { all: AblationArmMetrics; a_only: AblationArmMetrics; b_only: AblationArmMetrics; none: AblationArmMetrics };
  hardFloor?: number;
  qualityDropTol?: number;
  minTasksPerArm?: number;
};
export type FourArmVerdict =
  | "synergistic_keep_both" | "redundant_drop_a" | "redundant_drop_b" | "both_inert_safe_drop_both"
  | "a_harmful_drop_a" | "a_inert_drop_a" | "b_harmful_drop_b" | "b_inert_drop_b" | "inconclusive_keep";
export type FourArmAblationResult = {
  pair: [string, string];
  verdict: FourArmVerdict;
  recommendedAction: "keep_both" | "drop_a_only" | "drop_b_only" | "drop_both";
  bundleDeletionBlocked: boolean;
  interactionType: "synergy" | "redundant_substitutes" | "inert" | "interference" | "inconclusive";
  singleRemovalDeceptionDetected: boolean;
  costDeltaVsAll: number;
  explanation: string;
};
export type RsiInterventionTier = "no_assist" | "bounded_short_note" | "restricted_executable_verifier" | "formal_rsi";
export type FullCostBreakdown = {
  researchCost: number; calibrationCost: number; maintenanceCost: number;
  replayCostPerRun: number; runtimeCostPerRun: number; humanReviewCostPerRun: number; rsiTaxPerRun: number;
};
export type RsiTierMeasurement = {
  tier: RsiInterventionTier; tasksEvaluated: number; qualifiedPassRate: number; costs: FullCostBreakdown; maintenanceComplexity?: number;
};
export type RsiTierRoiRow = {
  tier: RsiInterventionTier; qualifiedPassRate: number; meetsQualityFloor: boolean;
  fixedCostF: number; variableCostPerRun: number; effectiveCostPerQualifiedDelivery: number | null;
  netSavingsPerQualifiedDeliveryS: number | null; breakevenDeliveries: number | null;
  breakevenStatus: "baseline" | "positive_breakeven" | "no_positive_breakeven" | "fails_quality_floor";
  costBreakdown: FullCostBreakdown;
};
export type RsiRoiComparisonReport = {
  qualityFloor: number; plannedDeliveriesHorizon: number; baselineTier: "no_assist";
  rows: RsiTierRoiRow[]; recommendedTier: RsiInterventionTier; fallbackTriggered: boolean; recommendationReason: string;
};

function assertNum(name: string, val: number, min: number, max = Infinity) {
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw new RangeError(`${name} out of range [${min}, ${max}]: ${String(val)}`);
  }
}

export function evaluateFourArmAblation(input: FourArmAblationInput): FourArmAblationResult {
  const hardFloor = input.hardFloor ?? 0.95;
  const tol = input.qualityDropTol ?? 0.02;
  const minTasks = input.minTasksPerArm ?? 10;
  assertNum("hardFloor", hardFloor, 0, 1);
  assertNum("qualityDropTol", tol, 0, 1);
  assertNum("ruleA.maintenanceCost", input.ruleA.maintenanceCost, 0);
  assertNum("ruleB.maintenanceCost", input.ruleB.maintenanceCost, 0);
  const { all, a_only, b_only, none } = input.arms;
  for (const [k, arm] of Object.entries(input.arms)) {
    assertNum(`${k}.tasks`, arm.tasks, 0);
    assertNum(`${k}.hardPassRate`, arm.hardPassRate, 0, 1);
    assertNum(`${k}.qualityScore`, arm.qualityScore, 0, 1);
    assertNum(`${k}.costPerTask`, arm.costPerTask, 0);
  }
  const pair: [string, string] = [input.ruleA.id, input.ruleB.id];
  const mk = (verdict: FourArmVerdict, recommendedAction: FourArmAblationResult["recommendedAction"], bundleDeletionBlocked: boolean,
    interactionType: FourArmAblationResult["interactionType"], singleRemovalDeceptionDetected: boolean, costDeltaVsAll: number, explanation: string): FourArmAblationResult =>
    ({
      pair,
      verdict,
      recommendedAction,
      bundleDeletionBlocked,
      interactionType,
      singleRemovalDeceptionDetected,
      costDeltaVsAll,
      explanation,
    });

  if (Math.min(all.tasks, a_only.tasks, b_only.tasks, none.tasks) < minTasks) {
    return mk(
      "inconclusive_keep",
      "keep_both",
      true,
      "inconclusive",
      false,
      0,
      `Insufficient tasks (< ${minTasks}); fail-safe keep both.`,
    );
  }
  const ok = (a: AblationArmMetrics) => a.hardPassRate >= Math.min(hardFloor, all.hardPassRate - 1e-6) &&
    a.qualityScore >= all.qualityScore - tol;
  const aOk = ok(a_only);
  const bOk = ok(b_only);
  const nOk = ok(none);
  if (aOk && bOk && !nOk) {
    const cA = a_only.costPerTask + input.ruleA.maintenanceCost;
    const cB = b_only.costPerTask + input.ruleB.maintenanceCost;
    const dropA = cB < cA || (cB === cA && b_only.qualityScore > a_only.qualityScore);
    return mk(dropA
      ? "redundant_drop_a"
      : "redundant_drop_b", dropA
      ? "drop_a_only"
      : "drop_b_only", true, "redundant_substitutes", true,
      (dropA
        ? b_only.costPerTask
        : a_only.costPerTask) - all.costPerTask, `Redundant twin detected; blocked bundle deletion, drop only ${dropA
        ? pair[0]
        : pair[1]}.`);
  }
  if (nOk && none.costPerTask <= all.costPerTask + 1e-9) {
    return mk(
      "both_inert_safe_drop_both",
      "drop_both",
      false,
      "inert",
      false,
      none.costPerTask - all.costPerTask,
      "Both rules inert; safe to subtract both.",
    );
  }
  if (bOk && !aOk) {
    const harm = b_only.qualityScore > all.qualityScore + tol || b_only.hardPassRate > all.hardPassRate + 1e-6;
    return mk(
      harm ? "a_harmful_drop_a" : "a_inert_drop_a",
      "drop_a_only",
      true,
      harm ? "interference" : "inert",
      false,
      b_only.costPerTask - all.costPerTask,
      `Drop ${pair[0]} and retain ${pair[1]}.`,
    );
  }
  if (aOk && !bOk) {
    const harm = a_only.qualityScore > all.qualityScore + tol || a_only.hardPassRate > all.hardPassRate + 1e-6;
    return mk(
      harm ? "b_harmful_drop_b" : "b_inert_drop_b",
      "drop_b_only",
      true,
      harm ? "interference" : "inert",
      false,
      a_only.costPerTask - all.costPerTask,
      `Drop ${pair[1]} and retain ${pair[0]}.`,
    );
  }
  return mk("synergistic_keep_both", "keep_both", true, "synergy", false, 0, "Synergistic pair; keep both rules.");
}

const DEFAULT_TIER_COMPLEXITY: Record<RsiInterventionTier, number> = {
  no_assist: 0, bounded_short_note: 1, restricted_executable_verifier: 2, formal_rsi: 3,
};

export function compareRsiInterventionRoi(params: {
  measurements: readonly RsiTierMeasurement[];
  qualityFloor: number;
  plannedDeliveriesHorizon?: number;
}): RsiRoiComparisonReport {
  const horizon = params.plannedDeliveriesHorizon ?? 100;
  assertNum("qualityFloor", params.qualityFloor, 0, 1);
  assertNum("plannedDeliveriesHorizon", horizon, Number.MIN_VALUE);
  const baseline = params.measurements.find((m) => m.tier === "no_assist");
  if (!baseline) throw new Error("compareRsiInterventionRoi requires a 'no_assist' baseline measurement");
  for (const m of params.measurements) {
    assertNum(`${m.tier}.tasksEvaluated`, m.tasksEvaluated, 0);
    assertNum(`${m.tier}.qualifiedPassRate`, m.qualifiedPassRate, 0, 1);
    for (const [k, val] of Object.entries(m.costs)) assertNum(`${m.tier}.costs.${k}`, val, 0);
  }
  const fixedOf = (c: FullCostBreakdown) => c.researchCost + c.calibrationCost + c.maintenanceCost;
  const varOf = (c: FullCostBreakdown) => c.replayCostPerRun + c.runtimeCostPerRun + c.humanReviewCostPerRun + c.rsiTaxPerRun;
  const effOf = (m: RsiTierMeasurement) => (m.qualifiedPassRate > 0 ? varOf(m.costs) / m.qualifiedPassRate : null);
  const baseEff = effOf(baseline);
  const round = (x: number, d = 6) => Number(x.toFixed(d));

  const rows: RsiTierRoiRow[] = params.measurements.map((m) => {
    const F = fixedOf(m.costs);
    const v = varOf(m.costs);
    const eff = effOf(m);
    const meetsQualityFloor = m.qualifiedPassRate >= params.qualityFloor - 1e-9;
    const base = { tier: m.tier, qualifiedPassRate: m.qualifiedPassRate, meetsQualityFloor, fixedCostF: round(F), variableCostPerRun: round(v),
      effectiveCostPerQualifiedDelivery: eff === null ? null : round(eff), costBreakdown: m.costs };
    if (m.tier === "no_assist") {
      return {
        ...base,
        netSavingsPerQualifiedDeliveryS: 0,
        breakevenDeliveries: 0,
        breakevenStatus: meetsQualityFloor ? "baseline" : "fails_quality_floor",
      };
    }
    const s = baseEff !== null && eff !== null ? baseEff - eff : null;
    if (!meetsQualityFloor)
      return {
        ...base,
        netSavingsPerQualifiedDeliveryS: s === null ? null : round(s),
        breakevenDeliveries: null,
        breakevenStatus: "fails_quality_floor",
      };
    if (baseEff === null && eff !== null)
      return {
        ...base,
        netSavingsPerQualifiedDeliveryS: null,
        breakevenDeliveries: F <= 0 ? 0 : 1,
        breakevenStatus: "positive_breakeven",
      };
    if (s === null || s <= 0)
      return {
        ...base,
        netSavingsPerQualifiedDeliveryS: s === null ? null : round(s),
        breakevenDeliveries: null,
        breakevenStatus: "no_positive_breakeven",
      };
    return {
      ...base,
      netSavingsPerQualifiedDeliveryS: round(s),
      breakevenDeliveries: round(F <= 0 ? 0 : F / s, 4),
      breakevenStatus: "positive_breakeven",
    };
  });

  const qualifying = rows.filter((r) => r.meetsQualityFloor && r.effectiveCostPerQualifiedDelivery !== null);
  const complexity = (t: RsiInterventionTier) => params.measurements.find((m) => m.tier === t)?.maintenanceComplexity ?? DEFAULT_TIER_COMPLEXITY[t];
  if (!qualifying.length) {
    return {
      qualityFloor: params.qualityFloor,
      plannedDeliveriesHorizon: horizon,
      baselineTier: "no_assist",
      rows,
      recommendedTier: "no_assist",
      fallbackTriggered: true,
      recommendationReason: "No intervention met the quality floor; falling back to no_assist.",
    };
  }
  const positive = qualifying.filter((r) => r.tier !== "no_assist" && r.breakevenStatus === "positive_breakeven" &&
    r.breakevenDeliveries !== null &&
    r.breakevenDeliveries <= horizon);
  const totalCost = (r: RsiTierRoiRow) => r.fixedCostF + horizon * (r.effectiveCostPerQualifiedDelivery ?? Infinity);
  const fallbackTriggered = positive.length === 0;
  const pool = fallbackTriggered
    ? qualifying
    : qualifying.filter((r) => r.tier === "no_assist" || positive.includes(r));
  const chosen = [...pool].sort((a, b) => fallbackTriggered
    ? complexity(a.tier) - complexity(b.tier) || totalCost(a) - totalCost(b)
    : (Math.abs(totalCost(a) - totalCost(b)) > 1e-6
      ? totalCost(a) - totalCost(b)
      : complexity(a.tier) - complexity(b.tier)))[0]!;
  return {
    qualityFloor: params.qualityFloor, plannedDeliveriesHorizon: horizon, baselineTier: "no_assist", rows,
    recommendedTier: chosen.tier, fallbackTriggered,
    recommendationReason: fallbackTriggered
      ? `No intervention achieved positive breakeven within ${horizon} deliveries; preferring lowest-maintenance '${chosen.tier}'.`
      : `Selected '${chosen.tier}' with lowest full horizon cost (${totalCost(chosen).toFixed(2)}).`,
  };
}
