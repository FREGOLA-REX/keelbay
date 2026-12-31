import { randomUUID } from "node:crypto";
import { fingerprint } from "../catalog.js";
import { requireThat } from "../host.js";
import type { Asset, AssetVersion, MemoryClaim, MethodRequires, Proposal } from "./asset-contract.js";
import type { Mode } from "./background.js";
import type { Registry } from "./registry.js";

export type ProposalOptions = {
  share?: AssetVersion;
  study?: string;
  reversal?: AssetVersion["reversal"];
  requires?: MethodRequires;
  partialQuote?: true;
  claims?: MemoryClaim[];
  lineageSources?: string[];
  mergedFrom?: string[];
  splitFrom?: string;
  promotedFrom?: { version: string; projectId: string };
  admission?: "auto" | "owner_approved";
  confirmationReason?: string;
  /** Internal escape hatch strictly for explicit owner override or lossless take_back; never set by automated paths. */
  skipRevivalCheck?: boolean;
  reviewCheck?: AssetVersion;
  transfer?: AssetVersion;
  localMatches?: number;
  trainingLabels?: AssetVersion["trainingLabels"];
};

function normalize(
  r: Registry,
  input: Proposal,
  mode: Mode,
  kind: AssetVersion["kind"],
  share?: AssetVersion,
  promotedFrom?: { version: string; projectId: string },
  pendingWorkspaceConfirmation?: boolean,
  optionsStudy?: boolean,
) {
  const records = [...new Set(input.grants)].map((g) => r.source(g));
  const readers = [...new Set(records.map((s) => s.actor))].sort();
  const support = [...new Set(records.map((s) => s.origin))].sort();
  const scope = input.scope;
  // A summary with several parents is visible only to the intersection.
  requireThat(
    readers.length &&
      readers.every((reader) =>
        support.every((origin) => records.some((r) => r.actor === reader && r.origin === origin)),
      ),
    "incomplete_share",
    403,
  );
  requireThat(!input.expiresAt || Date.parse(input.expiresAt) > Date.now(), "expired", 422);
  requireThat(scope.kind === "workspace" ? !scope.id : !!scope.id, "invalid_scope", 422);
  if (scope.kind === "session") requireThat(readers.length === 1 && scope.id === readers[0], "invalid_scope", 422);
  const projectId = records[0]?.projectId;
  const teamProject =
    mode === "team" && scope.kind === "room" && projectId ? r.context.projectBinding(scope.id!, projectId) : undefined;
  if (teamProject)
    requireThat(
      records.every((r) => r.projectId === teamProject.id),
      "project_boundary",
      403,
    );
  else if (scope.kind === "project")
    requireThat(
      records.every((r) => r.projectId === scope.id),
      "invalid_scope",
      422,
    );
  else if (promotedFrom)
    requireThat(
      mode === "memory" &&
        scope.kind === "workspace" &&
        records.every((r) => r.projectId === promotedFrom.projectId),
      "project_boundary",
      403,
    );
  else if (pendingWorkspaceConfirmation && mode === "memory" && scope.kind === "workspace")
    requireThat(records.length > 0, "project_boundary", 403);
  else if (mode === "memory" && scope.kind === "workspace" && optionsStudy)
    requireThat(records.length > 0, "project_boundary", 403);
  else if (mode === "memory" && kind === "usercard" && scope.kind === "session")
    requireThat(records.length > 0 && readers.length === 1, "project_boundary", 403);
  else
    requireThat(
      records.every((r) => !r.projectId),
      "project_boundary",
      403,
    );
  const targets = readers.map((id) => {
    const member = scope.kind === "room" ? r.host.member(scope.id!, id) : undefined;
    if (scope.kind === "room") requireThat(member && member.historyScope !== "none", "not_active_member", 403);
    return {
      id,
      epoch: records.find((r) => r.actor === id)!.epoch,
      membership: member ? (member.membershipEpoch ?? 1) : undefined,
    };
  });
  const parents = [...new Set([...(input.parents ?? []), ...records.flatMap((r) => r.parents)])].sort();
  if (share) {
    requireThat(
      r.usable(share) &&
        share.mode === "memory" &&
        share.scope.kind === "session" &&
        !share.parents.length &&
        !parents.length &&
        scope.kind === "room" &&
        !input.assetId &&
        readers.length > 1 &&
        share.readers.every((old) => readers.includes(old.id)) &&
        fingerprint(share.support) === fingerprint(support),
      "invalid_share_boundary",
      403,
    );
  }
  for (const id of parents) {
    const p = r.parent(id);
    requireThat(
      p &&
        r.supportsReader(p, id, readers, scope) &&
        (p.scope.kind === "workspace" ||
          (p.scope.kind === scope.kind && (p.scope.id === scope.id || (p.id !== id && scope.kind === "session")))),
      "parent_unavailable",
      403,
    );
  }
  if (share) parents.push(share.id);
  return { readers: targets, parents, support, ...(teamProject ? { teamProject } : {}) };
}

/** Pure admission over the live catalog. Registry commits all version, pair
 * and lineage edges together after admission, including when called by a job. */
export function prepareProposal(
  r: Registry,
  assets: ReadonlyMap<string, Asset>,
  versions: ReadonlyMap<string, AssetVersion>,
  mode: Mode,
  input: Proposal,
  kind: AssetVersion["kind"],
  content: string,
  options: ProposalOptions,
): { version: AssetVersion; target?: Asset } {
  const { share, reviewCheck } = options;
  requireThat(r.runtime.enabled(mode), "capability_disabled");
  const previous = input.assetId ? assets.get(input.assetId) : undefined;
  if (input.assetId)
    requireThat(previous && previous.mode === mode && previous.revision === input.expectedRevision, "stale_revision");
  const a = previous ?? { id: randomUUID(), mode, revision: 0, versions: [], decisions: [] };
  const pendingWorkspaceConfirmation =
    mode === "memory" &&
    input.scope.kind === "workspace" &&
    (options.confirmationReason === "workspace_scope" || options.confirmationReason === "ambiguous_revival") &&
    options.admission !== "auto";
  const ancestry = normalize(
    r,
    input,
    mode,
    kind,
    share,
    options.promotedFrom,
    pendingWorkspaceConfirmation,
    Boolean(options.study && kind === "method"),
  );

  // Single authoritative anti-revival gate across ALL memory write paths (backfill, manual, promote, resolve, extract).
  let effectiveAdmission = options.admission;
  let effectiveConfirmationReason = options.confirmationReason;
  if (mode === "memory" && !options.skipRevivalCheck && !options.splitFrom) {
    const revival = r.ledger.classify({
      origins: ancestry.support,
      text: content,
      topic: input.topic,
      scope: input.scope,
    });
    requireThat(revival.status !== "match", "memory_revival_blocked", 409);
    if (revival.status === "ambiguous") {
      effectiveAdmission = undefined;
      effectiveConfirmationReason = effectiveConfirmationReason ?? "ambiguous_revival";
    }
  }
  const previousVersion = previous && r.revisionBase(previous.id);
  const transferFrom = options.transfer?.id ?? previousVersion?.transferFrom;
  if (transferFrom)
    requireThat(
      mode === "team" && r.transferable(r.version(transferFrom), undefined, previous?.id),
      "transfer_unavailable",
    );
  // A roster depends on the active individual versions of its members.
  // Reject the inverse dependency, including indirect paths via Memory.
  if (mode === "individual") {
    const pending = new Set(ancestry.parents);
    for (const id of pending) {
      const parent = r.parent(id)!;
      requireThat(parent.mode !== "team" && !r.partner(parent), "cyclic_team_dependency", 422);
      for (const prior of parent.parents) pending.add(prior);
    }
  }
  requireThat(kind !== "playbook" || ancestry.readers.length === 1, "one_playbook_reader", 422);
  if (previous) {
    const last = previous.versions[previous.versions.length - 1]!;
    requireThat(last.kind === kind, "asset_kind_changed", 422);
    requireThat(
      fingerprint(last.scope) === fingerprint(input.scope) &&
        last.readers.length === ancestry.readers.length &&
        last.readers.every((t) => ancestry.readers.some((r) => r.id === t.id)),
      "separate_share_required",
      403,
    );
    requireThat(
      !last.parents.some((parent) => r.parent(parent)?.scope.kind === "session" && input.scope.kind !== "session"),
      "separate_share_required",
      403,
    );
  }
  if (reviewCheck) {
    requireThat(
      mode === "team" &&
        reviewCheck.mode === "individual" &&
        r.status(reviewCheck) === "candidate" &&
        r.supported(reviewCheck, undefined, options.study ? { pendingStudy: options.study } : undefined) &&
        r.selectedVersion(reviewCheck)?.id === reviewCheck.baseline,
      "joint_candidate_required",
      422,
    );
    requireThat(
      input.scope.kind === "room" &&
        reviewCheck.scope.kind === "room" &&
        reviewCheck.scope.id === input.scope.id &&
        reviewCheck.readers.some((t) => t.id === ancestry.readers[0]?.id) &&
        (reviewCheck.kind === "playbook" ||
          reviewCheck.topic.toLowerCase() === input.topic.toLowerCase() ||
          Boolean(options.study && reviewCheck.study === options.study)),
      "joint_reader_or_scope_mismatch",
      403,
    );
  }
  const requirements = options.requires ?? share?.requires;
  const independent =
    mode === "memory" &&
    kind !== "method" &&
    !options.claims?.length &&
    !ancestry.parents.length &&
    ancestry.readers.length === 1 &&
    ancestry.support.length > 1 &&
    input.grants.every((g) => {
      const source = r.source(g);
      return source.record.role === "input" && source.record.text.includes(content) && !source.parents.length;
    });
  const claims = options.claims?.length
    ? options.claims.map((c) => ({
        text: c.text,
        grants: [...new Set(c.grants)].sort(),
        support: [...new Set(c.support)].sort(),
      }))
    : undefined;
  if (claims) {
    const allowed = new Set(input.grants);
    requireThat(
      mode === "memory" &&
        claims.every((c) => c.text.trim() && c.grants.length > 0 && c.grants.every((g) => allowed.has(g))),
      "invalid_memory_claims",
      422,
    );
  }
  const lineageSources = options.lineageSources?.length
    ? [...new Set([...options.lineageSources, ...ancestry.support])].sort()
    : undefined;
  const mergedFrom = options.mergedFrom?.length
    ? [...new Set(options.mergedFrom)].sort()
    : undefined;
  const body = {
    ...ancestry,
    ...(options.reversal && { reversal: options.reversal }),
    ...(options.study && { study: options.study }),
    ...(requirements ? { requires: requirements } : {}),
    ...(independent ? { independentSupport: true as const } : {}),
    ...(claims ? { claims } : {}),
    ...(lineageSources ? { lineageSources } : {}),
    ...(mergedFrom ? { mergedFrom } : {}),
    ...(options.splitFrom ? { splitFrom: options.splitFrom } : {}),
    ...(options.promotedFrom ? { promotedFrom: options.promotedFrom } : {}),
    ...(effectiveAdmission ? { admission: effectiveAdmission } : {}),
    ...(effectiveConfirmationReason ? { confirmationReason: effectiveConfirmationReason } : {}),
    ...(options.partialQuote || share?.partialQuote ? { partialQuote: true as const } : {}),
    ...(reviewCheck ? { reviewCheck: reviewCheck.id } : {}),
    ...(transferFrom ? { transferFrom } : {}),
    ...(options.transfer ? { localMatches: options.localMatches } : {}),
    assetId: a.id,
    topic: input.topic,
    scope: input.scope,
    mode,
    kind,
    content,
    grants: [...new Set(input.grants)].sort(),
    ...(options.trainingLabels && Object.keys(options.trainingLabels).length
      ? {
          trainingLabels: Object.fromEntries(
            Object.entries(options.trainingLabels).sort(([a], [b]) => a.localeCompare(b)),
          ),
        }
      : {}),
    baseline: r.current(a)?.id,
    expiresAt: input.expiresAt,
  };
  requireThat(!body.parents.some((p) => r.parent(p)?.assetId === a.id), "dependent_on_previous_version", 422);
  const hash = fingerprint(body);
  const matching =
    !previous &&
    [...versions.values()].find(
      (v) =>
        v.mode === mode &&
        v.study === options.study &&
        v.splitFrom === options.splitFrom &&
        fingerprint(v.promotedFrom ?? null) === fingerprint(options.promotedFrom ?? null) &&
        v.reviewCheck === reviewCheck?.id &&
        v.transferFrom === transferFrom &&
        v.localMatches === body.localMatches &&
        v.teamProject?.revision === ancestry.teamProject?.revision &&
        fingerprint(v.requires ?? {}) === fingerprint(requirements ?? {}) &&
        fingerprint(v.claims ?? []) === fingerprint(claims ?? []) &&
        fingerprint(v.lineageSources ?? []) === fingerprint(lineageSources ?? []) &&
        fingerprint(v.mergedFrom ?? []) === fingerprint(mergedFrom ?? []) &&
        v.content === content &&
        v.partialQuote === body.partialQuote &&
        v.kind === kind &&
        v.topic === input.topic &&
        fingerprint(v.grants) === fingerprint(body.grants) &&
        fingerprint(v.trainingLabels ?? {}) === fingerprint(body.trainingLabels ?? {}) &&
        fingerprint(v.scope) === fingerprint(input.scope) &&
        fingerprint(v.parents) === fingerprint(body.parents) &&
        input.expiresAt === v.expiresAt &&
        ["candidate", "current"].includes(r.status(v)),
    );
  if (matching) return { version: matching };
  const existing = a.versions.find((v) => v.hash === hash && r.status(v) === "candidate");
  if (existing) return { version: existing };
  const v: AssetVersion = { ...body, hash, id: randomUUID(), createdAt: new Date().toISOString() };
  if (reviewCheck) {
    requireThat(!r.partner(reviewCheck), "already_paired");
    const priorTeam = previous && r.current(previous);
    const priorCheck = r.selectedVersion(reviewCheck);
    requireThat(
      (!priorTeam?.reviewCheck || priorTeam.reviewCheck === priorCheck?.id) &&
        (!priorCheck || !r.partner(priorCheck) || r.partner(priorCheck)?.id === priorTeam?.id),
      "joint_baseline_changed",
    );
  }
  return { version: v, target: a };
}
