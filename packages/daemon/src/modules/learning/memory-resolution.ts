/**
 * Lossless memory maintenance, controlled promotion & atomic take-back (`learning/memory-resolution.ts`).
 *
 * Privacy & atomicity invariants:
 * - Hard-blocks `usercard` and `method` from automated maintenance rewrites.
 * - Runs `preflightMaintenanceReaders` strictly BEFORE `Registry.propose()` inside shared
 *   `proposeAndCommitMaintenanceSuccessor` so rejected merges/rescopes leave 0 orphan candidates.
 * - Strips local filesystem paths (`LOCAL_PATH_PATTERN` including `/tmp/`, `/Volumes/`, `~/`) and
 *   strips cross-room original read rights when promoting sanitized workspace rules.
 */
import type { UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { id, requireThat, text } from "../host.js";
import {
  scopeSchema,
  versionPin,
  type AssetVersion,
  type MemoryClaim,
  type Scope,
  type VersionPin,
} from "./asset-contract.js";
import type { AssetChange } from "./asset-decision.js";
import { originalUser } from "./evidence.js";
import { memoryEvidence, memoryLimit } from "./memory.js";
import type { Registry } from "./registry.js";

export const resolution = z.strictObject({
  jobId: id,
  suggestion: z.int().nonnegative(),
  pins: z.array(versionPin).min(1).max(12),
  reason: text,
  replacement: z.strictObject({
    topic: text.max(100),
    scope: scopeSchema,
    order: z.array(id).min(1).max(12),
    confirmPromote: z.boolean().optional(),
    content: z.string().min(1).max(memoryLimit).optional(),
  }).optional(),
});

export const promoteMemorySchema = z.strictObject({
  pin: versionPin, topic: text.max(100), content: z.string().min(1).max(memoryLimit),
  reason: text, confirmGeneral: z.literal(true), retireSource: z.boolean().optional(),
});

export const maintenanceTakeBackSchema = z.strictObject({
  jobId: id, index: z.int().nonnegative(), reason: text.optional(),
});

type Suggestion = { action: "rescope" | "merge" | "mark_conflict" | "retire" | "promote"; versions: string[] };
export type AppliedMaintenance = {
  action: Suggestion["action"]; targets: string[]; successor?: string; candidate?: string; takenBackAt?: string;
};

const LOCAL_PATH_PATTERN = /(?:\/(?:Users|home|tmp|private\/tmp|var\/folders|opt|Volumes)\/|[A-Za-z]:\\|~\/|file:\/\/)/;

function assertCleanWorkspacePromotion(r: Registry, projectId: string, topic: string, content: string) {
  const combined = `${topic}\n${content}`;
  requireThat(
    !LOCAL_PATH_PATTERN.test(combined) && !combined.includes(projectId),
    "project_local_identifier_detected",
    422,
  );
  const project = r.context.activeProject(projectId);
  requireThat(project, "project_unavailable", 404);
  for (const source of project.sources) if (source.length >= 4 && combined.includes(source))
    requireThat(false, "project_local_identifier_detected", 422);
  const title = project.title.trim();
  if (title.length >= 4) {
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = /^[A-Za-z0-9 _-]+$/.test(title) ? new RegExp(`\\b${escaped}\\b`, "i") : new RegExp(escaped, "i");
    requireThat(!matcher.test(combined), "project_local_identifier_detected", 422);
  }
}

function buildPromotedClaims(r: Registry, sourceVersion: AssetVersion, sanitizedContent: string): MemoryClaim[] {
  const { claims } = collectClaims(r, [sourceVersion]);
  if (!claims.length) {
    const grants = r.liveGrants(sourceVersion);
    return [{ text: sanitizedContent, grants, support: [...new Set(grants.map((g) => r.source(g).origin))].sort() }];
  }
  const lines = sanitizedContent.split(/\r\n|[\n\r\u2028\u2029]/u).map((l) => l.trim()).filter(Boolean);
  if (claims.length > 1 && lines.length === claims.length)
    return claims.map((c, idx) => ({ text: lines[idx]!, grants: c.grants, support: c.support }));
  return [{
    text: sanitizedContent,
    grants: [...new Set(claims.flatMap((c) => c.grants))].sort(),
    support: [...new Set(claims.flatMap((c) => c.support))].sort(),
  }];
}

export function promoteProjectMemory(r: Registry, input: z.output<typeof promoteMemorySchema>) {
  requireThat(r.runtime.enabled("memory"), "capability_disabled");
  const sourceVersion = r.pinned(input.pin);
  requireThat(sourceVersion.kind !== "usercard", "usercard_private_only", 422);
  requireThat(
    sourceVersion.mode === "memory" && sourceVersion.scope.kind === "project" && Boolean(sourceVersion.scope.id) &&
      r.usable(sourceVersion) && sourceVersion.kind !== "method" && !sourceVersion.partialQuote &&
        !sourceVersion.parents.length,
    "promotion_unavailable", 403,
  );
  const projectId = sourceVersion.scope.id!;
  const content = input.content.trim();
  requireThat(content.length > 0 && [...content].length <= memoryLimit, "memory_size", 422);
  const grants = r.liveGrants(sourceVersion);
  requireThat(grants.length > 0, "support_unavailable");
  if (sourceVersion.kind === "decision")
    requireThat(grants.every((g) => originalUser(r, r.source(g))), "user_source_required", 403);
  assertCleanWorkspacePromotion(r, projectId, input.topic, content);
  const lineageSources = memoryEvidence(r, sourceVersion, true).sources;
  const promotedClaims = buildPromotedClaims(r, sourceVersion, content);
  return r.host.store.command(r.host.bus, (tx) => {
    const promoted = r.propose(tx, "memory", {
      grants,
      topic: input.topic,
      scope: { kind: "workspace" },
      expiresAt: sourceVersion.expiresAt,
    }, sourceVersion.kind, content, {
      claims: promotedClaims, lineageSources, promotedFrom: { version: sourceVersion.id, projectId },
    });
    const changes: AssetChange[] = [
      ...(input.retireSource ? [{ target: sourceVersion, action: "retire" as const }] : []),
      { target: promoted, action: "adopt" },
    ];
    r.commitChanges(tx, changes, input.reason);
    return { promoted: r.describe(promoted), retiredSource: Boolean(input.retireSource) };
  });
}

function isNarrowerScope(from: Scope, to: Scope, readers: readonly { id: string }[]) {
  if (fingerprint(from) === fingerprint(to)) return false;
  if (from.kind === "workspace")
    return to.kind === "session" ? readers.length === 1 && to.id === readers[0]!.id : to.kind !== "workspace";
  return from.kind === "room" && readers.length === 1 && to.kind === "session" && to.id === readers[0]!.id;
}

function collectClaims(r: Registry, originals: AssetVersion[]): { claims: MemoryClaim[]; lineageSources: string[] } {
  const byText = new Map<string, { grants: Set<string>; support: Set<string> }>();
  const lineage = new Set<string>();
  for (const orig of originals) {
    for (const origin of memoryEvidence(r, orig, true).sources) lineage.add(origin);
    const items: MemoryClaim[] = orig.claims?.length
      ? orig.claims.map((c) => {
        const live = c.grants.filter((g) => !r.context.learningRevoked(g));
        return { text: c.text, grants: live, support: [...new Set(live.map((g) => r.source(g).origin))].sort() };
      })
      : [{
        text: orig.content,
        grants: r.liveGrants(orig),
        support: [...new Set(r.liveGrants(orig).map((g) => r.source(g).origin))].sort(),
      }];
    for (const item of items) {
      if (!item.grants.length) continue;
      let bucket = byText.get(item.text);
      if (!bucket) byText.set(item.text, (bucket = { grants: new Set(), support: new Set() }));
      for (const g of item.grants) bucket.grants.add(g);
      for (const s of item.support) {
        bucket.support.add(s);
        lineage.add(s);
      }
    }
  }
  return {
    claims: [...byText.entries()].map(([claimText, entry]) => ({
      text: claimText,
      grants: [...entry.grants].sort(),
      support: [...entry.support].sort(),
    })),
    lineageSources: [...lineage].sort(),
  };
}

export function resolveMemory(r: Registry, input: z.output<typeof resolution>, suggestion: Suggestion) {
  const { pins, replacement, reason } = input;
  const { action, versions } = suggestion;
  const equal = (ids: string[]) => fingerprint([...ids].sort()) === fingerprint([...versions].sort());
  requireThat(equal(pins.map((p) => p.version)), "maintenance_targets_changed");
  const selected = pins.map((p) => r.pinned(p));
  const initial = selected[0]!;
  requireThat(
    Boolean(replacement) === (action === "merge" || action === "rescope" || action === "promote"),
    "replacement_required",
    422,
  );

  return r.host.store.command(r.host.bus, (tx) => {
    let successor: AssetVersion | undefined;
    if (replacement) {
      const { order, scope, topic } = replacement;
      requireThat(equal(order), "maintenance_targets_changed");
      const originals = order.map((oid) => selected.find((v) => v.id === oid)!);
      const initialReaders = fingerprint(initial.readers.map((t) => t.id).sort());
      requireThat(
        originals.every((v) => v.kind === initial.kind && v.kind !== "method" && !v.partialQuote && !v.parents.length &&
          v.readers.length > 0 &&
          fingerprint(v.readers.map((t) => t.id).sort()) === initialReaders &&
            fingerprint(v.scope) === fingerprint(initial.scope)),
        "incompatible_memory_scope", 403,
      );
      const promoting = (action === "rescope" || action === "promote") && initial.scope.kind === "project" &&
        scope.kind === "workspace";
      if (promoting) requireThat(initial.kind !== "usercard", "usercard_private_only", 422);
      if (action === "merge") requireThat(fingerprint(scope) === fingerprint(initial.scope), "scope_changed", 403);
      else if (promoting)
        requireThat(originals.length === 1 && replacement.confirmPromote === true, "narrower_scope_required", 422);
      else requireThat(
        action !== "promote" && originals.length === 1 && isNarrowerScope(initial.scope, scope, initial.readers),
        "narrower_scope_required",
        422,
      );

      const { claims, lineageSources } = collectClaims(r, originals);
      requireThat(claims.length > 0, "support_unavailable");
      const content = promoting && replacement.content !== undefined
        ? replacement.content.trim()
        : claims.map((c) => c.text).join("\n");
      if (promoting) assertCleanWorkspacePromotion(r, initial.scope.id!, topic, content);
      requireThat(
        content.length > 0 && [...content].length <= memoryLimit &&
          (initial.kind !== "usercard" || content.split(/\r\n|[\n\r\u2028\u2029]/u).length <= 12),
        "memory_size",
        422,
      );
      const expiresAt = originals.flatMap((v) => (v.expiresAt
        ? [v.expiresAt]
        : [])).sort((
        a,
        b,
      ) => Date.parse(a) - Date.parse(b))[0];
      const grants = [...new Set(claims.flatMap((c) => c.grants))].sort();
      requireThat(grants.length <= 32, "too_many_sources", 422);
      successor = r.propose(tx, "memory", { grants, topic, scope, expiresAt }, initial.kind, content, {
        ...(promoting ? { promotedFrom: { version: initial.id, projectId: initial.scope.id! } } : {}),
        claims: promoting ? buildPromotedClaims(r, initial, content) : claims,
        lineageSources,
        mergedFrom: originals.map((o) => o.id),
      });
      requireThat(
        successor.readers.every((t) => originals.every((orig) => orig.readers.some((o) => o.id === t.id))),
        "incompatible_memory_scope",
        403,
      );
    }
    const changes: AssetChange[] = pins.map((pin) => {
      const target = r.pinned(pin);
      requireThat(target.mode === "memory" && r.usable(target), "memory_unavailable");
      return { target, action: action === "mark_conflict" ? "dispute" : "retire" };
    });
    if (successor) {
      requireThat(
        successor.mode === "memory" && !successor.baseline && r.status(successor) === "candidate",
        "new_memory_required",
        422,
      );
      changes.push({ target: successor, action: "adopt" });
    }
    r.commitChanges(tx, changes, reason);
    return { action, versions, successor: successor && r.describe(successor) };
  });
}

export function proposeSurvivingSplit(r: Registry, tx: UnitOfWork, v: AssetVersion): AssetVersion | undefined {
  if (v.mode !== "memory" || !v.claims?.length || v.redacted || r.status(v) !== "current" ||
    !r.runtime.enabled("memory"))
    return;
  const surviving: MemoryClaim[] = [];
  for (const claim of v.claims) {
    const live = claim.grants.filter((g) => {
      if (r.context.learningRevoked(g)) return false;
      try {
        const s = r.source(g);
        const reader = v.readers.find((t) => t.id === s.actor && t.epoch === s.epoch);
        if (!reader || !v.support.includes(s.origin)) return false;
        if (v.scope.kind === "room") {
          const m = r.host.member(v.scope.id!, reader.id);
          if (!m || m.historyScope === "none" || (m.membershipEpoch ?? 1) !== reader.membership) return false;
        }
        return true;
      } catch (err) {
        r.runtime.recordDiag("surviving_split_source_check", err);
        return false;
      }
    });
    if (live.length)
      surviving.push({
        text: claim.text,
        grants: live.sort(),
        support: [...new Set(live.map((g) => r.source(g).origin))].sort(),
      });
  }
  if (!surviving.length || surviving.length === v.claims.length ||
    (v.expiresAt && Date.parse(v.expiresAt) <= Date.now()))
    return;
  const grants = [...new Set(surviving.flatMap((c) => c.grants))].sort();
  const content = surviving.map((c) => c.text).join("\n");
  if (!content.trim() || [...content].length > memoryLimit) return;
  const records = grants.map((g) => r.source(g));
  const readers = [...new Set(records.map((s) => s.actor))];
  const support = [...new Set(records.map((s) => s.origin))];
  if (!readers.every((reader) => support.every((origin) => records.some((rec) => rec.actor === reader &&
    rec.origin === origin))))
    return;
  return r.propose(tx, "memory", {
    grants,
    topic: v.topic,
    scope: v.scope,
    expiresAt: v.expiresAt,
  }, v.kind, content, {
    claims: surviving, lineageSources: memoryEvidence(
      r,
      v,
      false,
    ).sources, splitFrom: v.id, ...(v.promotedFrom
      ? { promotedFrom: v.promotedFrom }
      : {}),
  });
}

export function takeBackAppliedMaintenance(r: Registry, tx: UnitOfWork, entry: AppliedMaintenance, reason: string) {
  requireThat(!entry.takenBackAt, "already_taken_back", 409);
  const changes: AssetChange[] = [];
  const seenAssets = new Set<string>();
  let removed: string | undefined;
  if (entry.successor) {
    const succ = r.version(entry.successor);
    requireThat(succ && succ.mode === "memory", "unavailable", 404);
    const st = r.status(succ);
    if (st === "current" || st === "candidate") {
      changes.push({ target: succ, action: st === "current" ? "retire" : "reject" });
      seenAssets.add(succ.assetId);
      removed = succ.id;
    }
  }
  else if (entry.candidate) {
    const cand = r.version(entry.candidate);
    if (cand && cand.mode === "memory" && r.status(cand) === "candidate") {
      changes.push({ target: cand, action: "reject" });
      seenAssets.add(cand.assetId);
      removed = cand.id;
    }
  }
  const restored: string[] = [];
  if (entry.action !== "promote") {
    for (const targetId of entry.targets) {
      const target = r.version(targetId);
      requireThat(target && target.mode === "memory", "unavailable", 404);
      const st = r.status(target);
      if (st === "current") continue;
      requireThat(st === "retired" || st === "disputed", "cannot_take_back_status", 409);
      requireThat(!seenAssets.has(target.assetId), "duplicate_asset", 409);
      seenAssets.add(target.assetId);
      changes.push({ target, action: "rollback" });
      restored.push(target.id);
    }
  }
  if (changes.length) r.commitChanges(tx, changes, reason, false, true);
  return { restored, ...(removed ? { removed } : {}), takenBackAt: new Date().toISOString() };
}

function preflightMaintenanceReaders(
  r: Registry,
  grants: readonly string[],
  activeTargets: readonly AssetVersion[],
  targetScope: Scope,
): boolean {
  try {
    const records = [...new Set(grants)].map((g) => r.source(g));
    const readers = [...new Set(records.map((s) => s.actor))].sort();
    const support = [...new Set(records.map((s) => s.origin))].sort();
    if (!readers.length ||
      !readers.every((rd) => support.every((o) => records.some((rec) => rec.actor === rd && rec.origin === o))))
      return false;
    if (!readers.every((rd) => activeTargets.every((orig) => orig.readers.some((o) => o.id === rd)))) return false;
    if (targetScope.kind === "session") return readers.length === 1 && targetScope.id === readers[0];
    if (targetScope.kind === "room")
      return Boolean(targetScope.id) &&
        readers.every((rd) => {
          const m = r.host.member(targetScope.id!, rd);
          return Boolean(m && m.historyScope !== "none");
        });
    return true;
  } catch { return false; }
}

function proposeAndCommitMaintenanceSuccessor(
  r: Registry, tx: UnitOfWork, action: "merge" | "rescope", reason: string,
  activeTargets: AssetVersion[], initial: AssetVersion, targetScope: Scope, expiresAt?: string,
): AppliedMaintenance | undefined {
  const { claims, lineageSources } = collectClaims(r, activeTargets);
  if (!claims.length) return undefined;
  const content = claims.map((c) => c.text).join("\n");
  const grants = [...new Set(claims.flatMap((c) => c.grants))].sort();
  if (!content.trim() || [...content].length > memoryLimit || !grants.length || grants.length > 32)
    return undefined;
  if (!preflightMaintenanceReaders(r, grants, activeTargets, targetScope)) return undefined;
  try {
    const successor = r.propose(
      tx,
      "memory",
      { grants, topic: initial.topic, scope: targetScope, expiresAt },
      initial.kind,
      content,
      { claims, lineageSources, mergedFrom: activeTargets.map((t) => t.id), admission: "auto" },
    );
    if (r.status(successor) !== "candidate") return undefined;
    if (successor.admission !== "auto" || successor.confirmationReason)
      return { action, targets: activeTargets.map((t) => t.id), candidate: successor.id };
    r.commitChanges(
      tx,
      [
        ...activeTargets.map((target) => ({ target, action: "retire" as const })),
        { target: successor, action: "adopt" as const },
      ],
      `Auto maintenance ${action}: ${reason}`,
    );
    return { action, targets: activeTargets.map((t) => t.id), successor: successor.id };
  } catch (err) {
    r.runtime.recordDiag(`auto_maint_${action}`, err);
    return undefined;
  }
}

export function applyLosslessMaintenance(
  r: Registry, tx: UnitOfWork,
  item: { action: Suggestion["action"]; reason: string; targetScope?: Scope },
  targets: AssetVersion[],
): AppliedMaintenance | undefined {
  if (!targets.length) return undefined;
  const activeTargets = targets.filter((t) => t.mode === "memory" && r.status(t) === "current" && r.usable(t));
  if (activeTargets.length !== targets.length ||
    activeTargets.some((t) => t.kind === "usercard" || t.kind === "method"))
    return undefined;

  if (item.action === "retire" || item.action === "mark_conflict") {
    r.commitChanges(
      tx,
      activeTargets.map((target) => ({ target, action: item.action === "retire" ? "retire" : "dispute" })),
      `Auto maintenance${item.action === "mark_conflict" ? " conflict" : ""}: ${item.reason}`,
    );
    return { action: item.action, targets: activeTargets.map((t) => t.id) };
  }
  const initial = activeTargets[0]!;
  if (item.action === "promote") {
    if (activeTargets.length !== 1 || initial.scope.kind !== "project" || !initial.scope.id || initial.partialQuote ||
      initial.parents.length)
      return undefined;
    try {
      assertCleanWorkspacePromotion(r, initial.scope.id, initial.topic, initial.content);
      const grants = r.liveGrants(initial);
      if (!grants.length) return undefined;
      const cand = r.propose(tx, "memory", {
        grants,
        topic: initial.topic,
        scope: { kind: "workspace" },
        expiresAt: initial.expiresAt,
      }, initial.kind, initial.content, {
        claims: buildPromotedClaims(
          r,
          initial,
          initial.content,
        ), lineageSources: memoryEvidence(
          r,
          initial,
          true,
        ).sources,
        promotedFrom: { version: initial.id, projectId: initial.scope.id }, confirmationReason: "workspace_scope",
      });
      return { action: "promote", targets: [initial.id], candidate: cand.id };
    } catch (err) {
      r.runtime.recordDiag("auto_maint_promote", err);
      return undefined;
    }
  }
  if (item.action === "merge") {
    if (activeTargets.length < 2 || new Set(activeTargets.map((t) => t.id)).size < 2) return undefined;
    const readerSig = fingerprint(initial.readers.map((t) => t.id).sort());
    const scopeSig = fingerprint(initial.scope);
    if (!activeTargets.every((v) => v.kind === initial.kind && !v.partialQuote && !v.parents.length &&
      v.readers.length > 0 &&
      fingerprint(v.readers.map((t) => t.id).sort()) === readerSig &&
      fingerprint(v.scope) === scopeSig))
      return undefined;
    const expiresAt = activeTargets.flatMap((v) => (v.expiresAt
      ? [v.expiresAt]
      : [])).sort((
      a,
      b,
    ) => Date.parse(a) - Date.parse(b))[0];
    return proposeAndCommitMaintenanceSuccessor(
      r,
      tx,
      "merge",
      item.reason,
      activeTargets,
      initial,
      initial.scope,
      expiresAt,
    );
  }
  if (item.action === "rescope") {
    if (activeTargets.length !== 1 || !item.targetScope || initial.partialQuote || initial.parents.length ||
      !isNarrowerScope(initial.scope, item.targetScope, initial.readers))
      return undefined;
    return proposeAndCommitMaintenanceSuccessor(
      r,
      tx,
      "rescope",
      item.reason,
      [initial],
      initial,
      item.targetScope,
      initial.expiresAt,
    );
  }
  return undefined;
}
