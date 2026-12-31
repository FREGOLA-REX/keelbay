import { issuedOutput } from "./work-outputs.js";
import type { WorkAcceptance } from "./work-acceptance.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { put, WORK_ROOM_PAGE_SIZE as ROOM_PAGE_SIZE } from "@keelbay/core";
import { type Binding, type Host, id, key, requireThat, room } from "./host.js";
import { active, revisionFor, sharedInputGuide, type Evidence, type ReleasedSource, type Step, type Work } from "./model.js";
import { digest, hashOf, type Publications } from "./publications.js";
import { validateCheck } from "./verifier.js";

const scope = "work.releases";
export { ROOM_PAGE_SIZE };
const selection = room.extend({
  workId: id,
  acceptanceId: id,
  ref: id,
  readers: z.array(id).min(1).max(64),
  supportPrevious: z.boolean().default(false),
});
const publish = selection.extend({ preview: id, idempotencyKey: key });
type Selection = z.infer<typeof selection>;
type Release = Omit<Selection, "readers"> & {
  releaseId: string;
  readers: Binding[];
  workRevision: number;
  hash: string;
  createdAt: string;
  withdrawnAt?: string;
  request: string;
  fingerprint: string;
};
type SharedVersion = {
  workRevision: number;
  status: "current" | "supported" | "unavailable";
  requireCurrent: boolean;
};
function releasedObjective(w: Work, r: Release) {
  return revisionFor(w, r.workRevision)?.objective;
}
const owner = (actor: string) => actor === "user";

// Use the catalog's existing per-page check for an owner inspecting a file
// before dispatch. These coordinates do not belong to the worker's input.
function reviewSource(r: Release, attemptId: string) {
  return { workId: r.workId, attemptId, ref: r.ref, releaseId: r.releaseId };
}

export const shared = (s: Step) => (s.sources ?? []).filter((v): v is ReleasedSource => "releaseId" in v);

// A release grants a specific audience reuse of one accepted output. It
// never owns bytes, status, steps, an acceptance or a second task queue.
export class WorkReleases {
  private readonly grants: Map<string, Release>;
  private readonly resolving = new Set<string>();

  /**
   * Single authoritative actor-filtered release lookup shared by `TraceGraphService` and `AuditProjectionService`.
   * - Owner (`"user"`) sees all active and withdrawn releases for `workId`.
   * - Any non-owner actor (including delegated work owners) ONLY sees active (non-withdrawn) releases
   *   for which they are an explicit live reader satisfying `this.allows(releaseId, actor, r.roomId)`
   *   (exact `bindingEpoch`/`membershipEpoch`, `communicationEnabled`, live acceptance/hash, and `allowedParents`).
   */
  forWorkVisibleTo(
    workId: string,
    actor: string,
  ): ReadonlyArray<Pick<Release, "releaseId" | "workId" | "roomId" | "workRevision" | "ref" | "createdAt" | "withdrawnAt">> {
    const out: Pick<Release, "releaseId" | "workId" | "roomId" | "workRevision" | "ref" | "createdAt" | "withdrawnAt">[] = [];
    const isOwner = owner(actor);
    for (const r of this.grants.values()) {
      if (r.workId !== workId) continue;
      if (!isOwner) {
        if (r.withdrawnAt) continue;
        if (!this.allows(r.releaseId, actor, r.roomId)) continue;
      }
      out.push({
        releaseId: r.releaseId,
        workId: r.workId,
        roomId: r.roomId,
        workRevision: r.workRevision,
        ref: r.ref,
        createdAt: r.createdAt,
        withdrawnAt: r.withdrawnAt,
      });
    }
    return out;
  }

  constructor(
    private readonly host: Host,
    private readonly works: ReadonlyMap<string, Work>,
    private readonly publications: Publications,
    private readonly decisions: Pick<WorkAcceptance, "forRelease">,
    private readonly affected: (references: ReadonlySet<string>) => { workId: string; stepId: string }[],
  ) {
    this.grants = host.store.records(scope);
  }

  private original(w: Work, acceptanceId: string, ref: string, supportPrevious: boolean) {
    const selected = this.host.withinRead(() => this.decisions.forRelease(w, acceptanceId, supportPrevious));
    if (!selected) return;
    const { version, acceptance, current } = selected;
    const attempt = version.steps.map((s) => active(version, s)).find((a) => a?.items?.some((i) => i.ref === ref));
    const item = attempt?.items?.find((i) => i.ref === ref);
    if (!attempt || !item || !acceptance.attemptIds.includes(attempt.id) || !this.publications.available(item)) return;
    return { item, attempt, current, workRevision: version.revision };
  }

  private resolve(r: Release) {
    const w = this.works.get(r.workId);
    if (!w || r.withdrawnAt || this.resolving.has(r.releaseId)) return;
    // Each immutable grant is checked once per synchronous traversal, even
    // for diamond-shaped dependency graphs. Never retain the resolved body.
    if (
      !this.host.withinRead(() =>
        this.host.checkOnce(r, () => {
          this.resolving.add(r.releaseId);
          try {
            const source = this.original(w, r.acceptanceId, r.ref, r.supportPrevious);
            return !!source && hashOf(source.item) === r.hash;
          } finally {
            this.resolving.delete(r.releaseId);
          }
        }),
      )
    )
      return;
    const source = issuedOutput(w, r.ref);
    if (source) return { ...source, current: w.revision === r.workRevision };
  }

  private reader(r: Release, actor: string, roomId: string | undefined) {
    if (roomId !== r.roomId) return false;
    if (owner(actor)) return true;
    const binding = r.readers.find((b) => b.sessionId === actor);
    return (
      !!binding && this.host.current(r.roomId, binding) && !!this.host.bus.sessions.get(actor)?.communicationEnabled
    );
  }

  private allows(releaseId: string, actor: string, roomId?: string) {
    const r = this.grants.get(releaseId);
    if (!r || !this.reader(r, actor, roomId)) return false;
    const binding = r.readers.find((b) => b.sessionId === actor);
    return (
      !!binding &&
      this.host.checkOnce(binding, () => {
        const resolved = this.resolve(r);
        return !!resolved && this.host.allowedParents(actor, resolved.item.resources ?? [], roomId);
      })
    );
  }

  private prepare(input: Selection) {
    const { workId, acceptanceId, ref, roomId, supportPrevious } = input;
    const w = this.works.get(workId);
    const source = w && this.original(w, acceptanceId, ref, false);
    requireThat(source, "accepted_output_unavailable", 409);
    const readers = input.readers
      .map((actor) => this.host.bind(roomId, actor))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    requireThat(new Set(readers.map((b) => b.sessionId)).size === readers.length, "duplicate_reader", 422);
    for (const reader of readers)
      requireThat(
        this.host.bus.sessions.get(reader.sessionId)?.communicationEnabled &&
          this.host.allowedParents(reader.sessionId, source.item.resources ?? [], roomId),
        "release_audience_denied",
        403,
      );
    const record = {
      workId,
      workRevision: source.workRevision,
      acceptanceId,
      ref,
      roomId,
      readers,
      supportPrevious,
      hash: hashOf(source.item),
    };
    // An old confirmation must not reinstate access after a withdrawal.
    const existing = [...this.grants.values()]
      .filter((r) => r.workId === workId && r.ref === ref && r.roomId === roomId)
      .map((r) => [r.releaseId, r.withdrawnAt ?? ""])
      .sort();
    return { record, preview: digest([record, existing]), source };
  }

  private publish(input: z.infer<typeof publish>) {
    const request = digest(["publish", input.idempotencyKey]),
      fingerprint = digest(input);
    const previous = [...this.grants.values()].find((r) => r.request === request);
    if (previous) {
      requireThat(previous.fingerprint === fingerprint, "idempotency_conflict");
      return { releaseId: previous.releaseId, replayed: true, withdrawn: !!previous.withdrawnAt };
    }
    const { source } = this.prepare(input);
    this.publications.verifyInputs([source.item]);
    this.publications.requireRead("user", source.attempt.id, [source.item]);
    const { store, bus } = this.host;
    return store.command(bus, (tx) => {
      const { record, preview } = this.prepare(input);
      requireThat(preview === input.preview, "preview_changed");
      requireThat(
        ![...this.grants.values()].some(
          (r) =>
            !r.withdrawnAt &&
            r.roomId === record.roomId &&
            r.ref === record.ref &&
            r.acceptanceId === record.acceptanceId &&
            r.supportPrevious === record.supportPrevious &&
            digest(r.readers) === digest(record.readers),
        ),
        "already_shared",
      );
      const r: Release = {
        ...record,
        releaseId: "release:" + randomUUID(),
        request,
        fingerprint,
        createdAt: new Date().toISOString(),
      };
      store.putRecord(tx, scope, r.releaseId, r);
      put(tx, this.grants, r.releaseId, r);
      bus.moduleChanged("work", r.workId, r.roomId);
      return { releaseId: r.releaseId, replayed: false };
    });
  }

  has(id: string) {
    return this.grants.has(id);
  }
  private withdraw(releaseId: string) {
    const r = this.grants.get(releaseId);
    requireThat(r, "unavailable", 404);
    if (!r.withdrawnAt) {
      const { store, bus } = this.host;
      store.command(bus, (tx) => {
        const next = { ...r, withdrawnAt: new Date().toISOString() };
        store.putRecord(tx, scope, releaseId, next);
        put(tx, this.grants, releaseId, next);
        bus.moduleChanged("work", r.workId, r.roomId);
      });
    }
    return { releaseId, affected: this.affected(new Set([releaseId])) };
  }

  // The audience check precedes disclosure of even the item's name. Avoid
  // forwarding producer manifests, other input references or review notes.
  input(w: Pick<Work, "owner" | "roomId">, s: Pick<Step, "assignee">, source: ReleasedSource) {
    const r = this.grants.get(source.releaseId);
    if (!r || !this.reader(r, w.owner, w.roomId) || !this.reader(r, s.assignee.sessionId, w.roomId)) return;
    const evidence = this.resolve(r);
    if (!evidence) return;
    const { manifest, ...item } = evidence.item;
    const resources = [...new Set([...(item.resources ?? []), r.releaseId])].sort();
    for (const actor of [w.owner, s.assignee.sessionId])
      if (!this.host.allowedParents(actor, item.resources ?? [], w.roomId)) return;
    return {
      item: { ...item, ref: r.releaseId, resources },
      needsRecheck: !evidence.current && source.requireCurrent !== false,
      current: evidence.current,
      producer: evidence.attempt.id,
      original: evidence.item,
    };
  }

  // Inspect the whole set. A withdrawn grant blocks the step even when
  // another original is still available for historical checks.
  inspect(w: Work, s: Step) {
    const links = shared(s);
    if (!links.length) return null;
    const versions = new Map<string, { version: SharedVersion; source?: ReturnType<typeof reviewSource> }>();
    let blocked: "stale" | "needs_recheck" | undefined;
    for (const link of links) {
      const input = this.input(w, s, link);
      if (!input) blocked = "stale";
      else if (input.needsRecheck) blocked ??= "needs_recheck";
      const grant = this.grants.get(link.releaseId);
      if (grant) versions.set(link.releaseId, {
        version: {
          workRevision: grant.workRevision,
          status: !input ? "unavailable" : input.current ? "current" : "supported",
          requireCurrent: link.requireCurrent !== false,
        },
        source: input?.item.file && !input.needsRecheck ? reviewSource(grant, input.producer) : undefined,
      });
    }
    // Version labels belong to this read, never to the frozen input,
    // execution digest, consumption receipt or downstream publication.
    const describe = (item: Evidence) => {
      const sharedVersion = versions.get(item.ref)?.version;
      return sharedVersion ? { ...item, sharedVersion } : item;
    };
    return {
      blocked,
      // The aggregate step may remain stale across two withdrawals.
      // Only the progress digest uses this ordered status list.
      states: [...versions.values()].map(v => v.version.status),
      describe,
      forApproval(item: Evidence) {
        const source = versions.get(item.ref)?.source;
        return source ? { ...describe(item), reviewSource: source } : describe(item);
      },
    };
  }

  validate(w: Work, s: Step) {
    const links = shared(s);
    requireThat(new Set(links.map((t) => t.releaseId)).size === links.length, "duplicate_input", 422);
    for (const link of links) {
      validateCheck(link.check);
      const input = this.input(w, s, link);
      requireThat(input && !input.needsRecheck, "release_unavailable", 404);
      // Results inherit their complete parent set at settlement. Reject
      // cycles both directly and across any number of downstream works.
      requireThat(!input.item.resources.some((p) => this.grants.get(p)?.workId === w.workId), "release_cycle", 422);
    }
  }

  private ordered(include: (release: Release) => boolean) {
    return [...this.grants.values()]
      .filter(include)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.releaseId.localeCompare(a.releaseId));
  }

  // All result views use the same live status, including reader rebindings
  // and loss of an upstream dependency. No status is stored in the catalog.
  private describe(r: Release) {
    const resolved = this.resolve(r);
    const availableReaders = resolved
      ? r.readers.filter((b) => this.allows(r.releaseId, b.sessionId, r.roomId)).map((b) => b.sessionId)
      : [];
    const status = r.withdrawnAt
      ? "withdrawn"
      : !resolved || !availableReaders.length
        ? "unavailable"
        : resolved.current
          ? "current"
          : "supported";
    return { resolved, availableReaders, status };
  }

  // A card can outlive the original grant. Revalidate the exact output on
  // every page of a catalog read, even though the user owns the source work.
  requirePublished(releaseId: string, workId: string, attemptId: string, ref: string) {
    const r = this.grants.get(releaseId);
    requireThat(r && r.workId === workId && r.ref === ref, "release_unavailable", 404);
    const { resolved, availableReaders } = this.describe(r);
    requireThat(resolved?.attempt.id === attemptId && availableReaders.length, "release_unavailable", 404);
  }

  // The owner can still see the identity of a withdrawn grant. Only
  // a live, usable grant can supply a search candidate or an open link.
  catalogEntry(releaseId: string, filter?: (values: (string | undefined)[]) => boolean) {
    const r = this.grants.get(releaseId);
    const w = r && this.works.get(r.workId);
    if (!r || !w) return;
    const objective = releasedObjective(w, r);
    const item = issuedOutput(w, r.ref)?.item;
    const name = item?.file?.name ?? item?.name ?? r.ref.split("/").at(-1);
    if (filter && !filter([objective, name, item?.name,
      this.host.bus.conversations.get(w.roomId)?.title, this.host.bus.conversations.get(r.roomId)?.title])) return;
    const { resolved, availableReaders, status } = this.describe(r);
    return {
      original: availableReaders.length ? resolved?.item : undefined,
      itemName: item?.name,
      card: {
        releaseId: r.releaseId,
        workId: r.workId,
        workRevision: r.workRevision,
        sourceRoomId: w.roomId,
        roomId: r.roomId,
        createdAt: r.createdAt,
        objective,
        name,
        kind: item?.kind ?? "text",
        fileBytes: item?.file?.byteSize,
        status,
        readerCount: r.readers.length,
        availableReaders,
        ...(availableReaders.length && resolved ? { ...reviewSource(r, resolved.attempt.id), hash: r.hash } : {}),
      },
    };
  }

  // Legacy metadata pages deliberately allow a withdrawn grant as the
  // continuation anchor. Its old position confers no right to its body.
  *catalog(
    rooms?: Set<string>,
    beforeReleaseId?: string,
    filter?: (values: (string | undefined)[]) => boolean,
    scope?: { roomId?: string; workId?: string },
  ) {
    const list = this.ordered((r) => {
      const srcRoom = this.works.get(r.workId)?.roomId ?? "";
      if (rooms && !rooms.has(r.roomId) && !rooms.has(srcRoom)) return false;
      if (scope?.roomId && r.roomId !== scope.roomId && srcRoom !== scope.roomId) return false;
      if (scope?.workId && r.workId !== scope.workId) return false;
      return true;
    });
    const anchor = beforeReleaseId ? list.findIndex(r => r.releaseId === beforeReleaseId) : -1;
    requireThat(!beforeReleaseId || anchor !== -1, "unavailable", 404);
    for (let n = anchor + 1; n < list.length; n++) {
      const row = this.catalogEntry(list[n]!.releaseId, filter);
      if (row) yield row;
    }
  }

  register() {
    const host = this.host;
    host.tool(
      "keelbay_work_publish_preview",
      "Check one adopted output and the current recipient bindings before sharing it. No work or permission is created.",
      selection,
      true,
      (_, i) => {
        const { preview, record } = this.prepare(i);
        return { preview, ...record };
      },
      owner,
    );
    host.tool(
      "keelbay_work_publish",
      "Authorize named members in one target room to reuse exactly the reviewed result. Never widens its upstream permissions.",
      publish,
      false,
      (_, i) => this.publish(i),
      owner,
    );
    host.tool(
      "keelbay_work_withdraw",
      "Stop future access to this release and show affected work. Previously read copies cannot be recalled.",
      z.strictObject({ releaseId: id }),
      false,
      (_, i) => this.withdraw(i.releaseId),
      owner,
    );
    const page = room.extend({ beforeReleaseId: id.optional() });
    const listing = page.extend({ workId: id.optional() });
    host.tool(
      "keelbay_work_releases",
      `Metadata only for authorized results in this room. A releaseId is for binding, never a keelbay_read ref. Read originals only inside the assigned work. Match availableReaders (@aliases) with keelbay_room for every direct and downstream reader. For work_start.inputs or plan step sources: ${sharedInputGuide} workRevision is local to the source work. If names and versions are ambiguous, ask the owner to distinguish or narrow the shares before dispatch. Only if all ${ROOM_PAGE_SIZE} slots are full, continue with the last releaseId as beforeReleaseId.`,
      listing.partial(),
      true,
      (actor, { roomId, workId, beforeReleaseId }) => {
        requireThat(owner(actor) ? !!roomId !== !!workId : !!roomId && !workId, "room_required", 403);
        // A grant in another room only makes the tool discoverable.
        requireThat(owner(actor) || (roomId && host.grant(roomId, actor)?.delegate), "delegation_not_granted", 403);
        const rows = [];
        requireThat(!workId || !beforeReleaseId, "invalid_cursor", 422);
        const candidates = this.ordered((r) => (workId ? r.workId === workId : r.roomId === roomId));
        let waiting = !!beforeReleaseId;
        for (const r of candidates) {
          if (!owner(actor) && !this.allows(r.releaseId, actor, roomId)) continue;
          const { resolved, availableReaders, status } = this.describe(r);
          if (!workId && !resolved) continue;
          if (waiting) {
            if (beforeReleaseId === r.releaseId) waiting = false;
            continue;
          }
          rows.push({
            // Resolve live room handles for the assignee field. Never send native
            // session IDs to a delegate via the shared-result directory.
            availableReaders: owner(actor)
              ? availableReaders
              : availableReaders.map((id) => "@" + host.bus.sessions.get(id)!.alias).sort(),
            releaseId: r.releaseId,
            // Copyable arguments, not a capability. A fresh check in
            // validate() still applies to every reader and source.
            ...(!workId && resolved && availableReaders.length ? {
              binding: { releaseId: r.releaseId, requireCurrent: resolved.current } satisfies ReleasedSource,
            } : {}),
            workRevision: r.workRevision,
            hash: r.hash,
            createdAt: r.createdAt,
            name: resolved?.item.name,
            ...(owner(actor) && !workId && resolved && availableReaders.length ? {
              objective: releasedObjective(this.works.get(r.workId)!, r),
              fileName: resolved.item.file?.name,
            } : {}),
            kind: resolved?.item.kind,
            supportPrevious: r.supportPrevious,
            status,
            ...(workId
              ? {
                  roomId: r.roomId,
                  ref: r.ref,
                  readers: r.readers.map((b) => b.sessionId),
                  affected: this.affected(new Set([r.releaseId])),
                }
              : {}),
          });
          if (!workId && rows.length === ROOM_PAGE_SIZE) break;
        }
        requireThat(!waiting, "unavailable", 404);
        return rows;
      },
      (actor) => host.canDelegate(actor),
      () => page,
    );
    return host.lineage((version, actor, roomId) => this.allows(version, actor, roomId), "release");
  }
}
