import { isUtf8 } from "node:buffer";
import type { MemoryMaintainer } from "./learning/memory-maintainer.js";
import { createHash } from "node:crypto";
import { excerpt, originalDigest } from "./source-text.js";
import { hasNativeText, nativeKey } from "@keelbay/core/node";
import { active, type Work } from "./model.js";
import type { WorkService } from "./work.js";
import type { ReaderConnection } from "../identity.js";
import type { Message } from "@keelbay/core";
import { expose, historical, type Entry } from "./history-page.js";
import { requireThat, type TurnOrigin } from "./host.js";
import { canSearchAttachmentContent } from "./context-tools.js";
import { Catalog, fingerprint, type Scope, type Selection } from "./catalog.js";
import {
  materialNotice,
  messageText,
  reference,
  decode,
  type Purpose,
  fileParts,
  messageKey,
  messageId,
} from "./history-contract.js";

export class HistoryReader extends Catalog {
  protected indexed(scope: Scope) {
    if (scope.roomId || this.host.bus.conversations.has(scope.source)) return;
    return this.jobs.get(scope.source);
  }

  protected *records(
    actor: string,
    scope: Scope,
    query = "",
    lookup?: string,
    purpose: Purpose = "read",
    turn?: TurnOrigin,
    reader?: ReaderConnection,
    opts?: { metadataOnly?: boolean },
  ): Generator<Entry, void> {
    const { bus, store } = this.host;
    const source = scope.source;
    const internal = purpose === "learn";
    // An owner preview must evaluate the same restrictions that the
    // selected reader will encounter. Owner-only browsing needs no lineage.
    const trace = actor !== "user" || purpose === "preview";
    const selected = scope.keys && new Set(scope.keys);
    // Exact handoff coverage visits every allowed row. A reference is
    // only needed for entries actually returned, not for skipped rows.
    if (lookup && selected && !selected.has(lookup)) return;
    if (bus.conversations.has(source)) {
      // Explicit worknote:* references resolve owner-authored work acceptance notes & retry/correction
      // reasons without ever polluting room chat messages.
      const workNoteKeys = lookup
        ? lookup.startsWith("worknote:")
          ? [lookup]
          : []
        : selected
          ? [...selected].filter((k) => k.startsWith("worknote:"))
          : [];
      const workSvc = !internal ? this.host.service<WorkService>("work") : undefined;
      for (const wk of workNoteKeys) {
        const [, noteKind, workId, itemId] = wk.split(":");
        if (!workId || !itemId) continue;
        const w = store.records<Work>("work").get(workId);
        if (!w || w.roomId !== source || w.control === "cancelled") continue;
        if (actor !== "user" && !internal && (!workSvc || !workSvc.canReadWork(actor, w))) {
          continue;
        }
        if (noteKind === "accept") {
          const workParents = [
            ...new Set(w.steps.flatMap((s) => s.instructionOrigins ?? [])),
          ];
          if (trace && !internal && !this.host.allowedParents(actor, workParents, source)) continue;
          const acc = this.host
            .acceptanceHistory(workId)
            .find((a) => a.id === itemId && a.actor === "user" && a.status === "active" && !!a.note.trim());
          if (!acc) continue;
          yield {
            key: wk,
            parents: workParents,
            get ref() {
              return reference(scope, wk);
            },
            kind: "message",
            role: "input",
            source,
            time: acc.at,
            text: acc.note,
          };
        } else if (noteKind === "redo") {
          const att = w.attempts.find((a) => a.id === itemId && !!a.redo?.reason?.trim());
          if (
            !att?.redo ||
            (actor !== "user" && !internal && (!workSvc || !workSvc.canReadAttempt(actor, w, att))) ||
            !w.log.some(
              (l) =>
                l.actor === "user" &&
                (l.action === "dispatch" || l.action === "reassign") &&
                l.reason === att.redo!.reason,
            )
          ) {
            continue;
          }
          // Owner redo reasons are directly user-authored (`l.actor === "user"`), so they carry `parents: []`
          // rather than inheriting Coordinator step `instructionOrigins` (Work provenance is separately checked by work-learning.ts).
          yield {
            key: wk,
            parents: [],
            get ref() {
              return reference(scope, wk);
            },
            kind: "message",
            role: "input",
            source,
            time: att.createdAt,
            text: att.redo.reason,
          };
        }
      }
      if (lookup?.startsWith("worknote:")) return;
      // dag-ui / v1.1.1-check: Exact lookup for Work-bound UTF-8 Artifacts indexed in `attachmentName`/`attachmentText`.
      // Enforces identical live gates to `keelbay_work_open` plus `canSearchAttachmentContent` on raw byte reads.
      if (lookup?.startsWith("workfile:")) {
        if (purpose === "preview" || scope.grantId) return;
        if (!reader && workSvc) {
          const [, wfWorkId, wfAttemptId, ...wfRefParts] = lookup.split(":");
          const wfRef = wfRefParts.join(":");
          if (wfWorkId && wfAttemptId && wfRef) {
            const w = store.records<Work>("work").get(wfWorkId);
            const a = w?.attempts.find((att) => att.id === wfAttemptId);
            const inProject = !scope.projectId || !w?.project || w.project.id === scope.projectId;
            if (w && a && w.roomId === source && inProject) {
              const inputItem = a.inputs.find((item) => item.ref === wfRef && Boolean(item.artifactId));
              const outputItem = !inputItem
                ? a.items?.find((item) => item.ref === wfRef && Boolean(item.artifactId))
                : undefined;
              const item = inputItem ?? outputItem;
              const file = item?.artifactId ? bus.artifacts.get(item.artifactId) : undefined;
              const parents = trace ? (item?.resources ?? []) : [];
              if (item && file && workSvc.canOpenWorkFile(actor, w, a, item)) {
                const allowBytes = !opts?.metadataOnly && canSearchAttachmentContent(this.host, actor, turn, reader);
                if (!opts?.metadataOnly && !allowBytes) {
                  requireThat(false, "purpose_denied", 403);
                }
                let bodyText = "";
                if (this.host.artifactBytes) {
                  let buf: Buffer;
                  try {
                    buf = this.host.artifactBytes(file);
                  } catch {
                    // Tampered/missing artifact fails closed identically to `keelbay_work_open` (`v1.1.1-check`).
                    return;
                  }
                  if (allowBytes && buf.byteLength > 0 && !buf.includes(0) && isUtf8(buf)) {
                    bodyText = buf.toString("utf8");
                  }
                }
                yield {
                  key: lookup,
                  parents,
                  get ref() {
                    return reference(scope, lookup);
                  },
                  kind: "message",
                  role: inputItem ? "input" : "output",
                  source,
                  time: a.submittedAt ?? a.createdAt,
                  text: bodyText,
                  original: file,
                  attachmentOffset: 0,
                  attachment: {
                    name: item.file?.name ?? file.originalName,
                    version: file.version,
                    byteSize: file.byteSize,
                  },
                };
              }
            }
          }
        }
        return;
      }
      const directRoom =
        (purpose === "files" || purpose === "read") && !scope.grantId && bus.conversations.get(source)?.kind === "room";
      const seenFileArtifacts = purpose === "files" ? new Set<string>() : undefined;
      // Fixed selections already name exact publications. Opening one
      // never requires scanning a room's unrelated history.
      const original = (key: string) => this.host.sourceMessage(messageId(key));
      const messages = lookup
        ? [original(lookup)]
        : selected
          ? Array.from(selected, original)
              .filter((m): m is Message => !!m)
              .sort((a, b) => b.seq - a.seq)
          : purpose === "files"
            ? bus.latestWithFiles(source)
            : bus.latestMessages(source, query);
      for (const m of messages) {
        if (!m || m.conversationId !== source) continue;
        const k = messageKey(m);
        if ((lookup && lookup !== k) || (selected && !selected.has(k))) continue;
        // supply-check: Exclude internal Work dispatch packets from search/select surfaces
        // (explicit exact-key `keelbay_read` lookup remains unaffected).
        if (m.dispatch && !lookup) continue;
        if (!scope.grantId && !this.host.canReadMessage(actor, m)) continue;
        const parents = trace ? this.host.messageOrigins(m) : [];
        if (scope.grantId && !internal && !this.host.allowedParents(actor, parents, m.conversationId)) continue;
        const body = messageText(m);
        if (!body) continue;
        const link = m.acceptanceRef;
        const decision = link && (this.host.service<WorkService>("work")?.acceptance.decision(link) ?? "unavailable");
        if (internal && decision && decision !== "active") continue;
        if (purpose === "files") {
          if (!directRoom || m.dispatch) continue;
          let offset = 0;
          for (const file of bus.messageAttachments(m)) {
            const attachmentOffset = offset++;
            if (file) seenFileArtifacts?.add(file.id);
            yield {
              key: k,
              parents,
              get ref() {
                return reference(scope, k);
              },
              kind: "message",
              role: m.senderId === "user" ? "input" : "output",
              source,
              messageId: m.id,
              revision: m.revision,
              time: m.createdAt,
              text: "",
              ...(decision ? { relatedAcceptance: decision } : {}),
              attachmentOffset,
              original: file,
              attachment: file && { name: file.originalName, version: file.version, byteSize: file.byteSize },
            };
          }
          continue;
        }
        // Text is mandatory here. Avoid materializing empty file lists on ordinary posts.
        const attachmentCount = directRoom && !m.dispatch && m.parts.length > 1 && fileParts(m).length;
        yield {
          ...(attachmentCount ? { attachmentCount } : {}),
          ...(decision ? { relatedAcceptance: decision } : {}),
          ...(bus.incompleteNativeReply(m) ? { sourceClipped: true as const } : {}),
          key: k,
          parents,
          get ref() {
            return reference(scope, k);
          },
          kind: "message",
          role: m.senderId === "user" ? "input" : "output",
          source,
          messageId: m.id,
          revision: m.revision,
          time: m.createdAt,
          text: body,
        };
      }
      // dag-ui / v1.1.1-check: Also include authorized Work-bound UTF-8 Artifacts (both bound Work inputs and current
      // deliverables uploaded via keelbay_artifact_put) in room `attachmentName`/`attachmentText` search,
      // gated identically to `keelbay_work_open` (no superseded/paused/tampered leaks or cross-project leaks).
      if (purpose === "files" && directRoom && !lookup && !selected && !reader && workSvc) {
        const roomWorks = [...store.records<Work>("work").values()]
          .filter(
            (w) =>
              w.roomId === source &&
              w.control !== "cancelled" &&
              (!scope.projectId || !w.project || w.project.id === scope.projectId),
          )
          .sort((a, b) => (b.log[0]?.at ?? "").localeCompare(a.log[0]?.at ?? "") || b.workId.localeCompare(a.workId));
        for (const w of roomWorks) {
          for (const step of w.steps) {
            const cur = active(w, step);
            if (!cur) continue;
            const candidates: Array<{ item: (typeof cur.inputs)[number]; isOutput: boolean }> = [
              ...(cur.items ?? []).map((item) => ({ item, isOutput: true })),
              ...cur.inputs.map((item) => ({ item, isOutput: false })),
            ];
            for (const { item, isOutput } of candidates) {
              if (!item.artifactId || seenFileArtifacts?.has(item.artifactId)) continue;
              if (!workSvc.canOpenWorkFile(actor, w, cur, item)) continue;
              const parents = trace ? (item.resources ?? []) : [];
              const file = bus.artifacts.get(item.artifactId);
              if (!file) continue;
              seenFileArtifacts?.add(file.id);
              const wfKey = `workfile:${w.workId}:${cur.id}:${item.ref}`;
              yield {
                key: wfKey,
                parents,
                get ref() {
                  return reference(scope, wfKey);
                },
                kind: "message",
                role: isOutput ? "output" : "input",
                source,
                time: cur.submittedAt ?? cur.createdAt,
                text: "",
                original: file,
                attachmentOffset: 0,
                attachment: {
                  name: item.file?.name ?? file.originalName,
                  version: file.version,
                  byteSize: file.byteSize,
                },
              };
            }
          }
        }
      }
      return;
    }
    const job = this.indexed(scope);
    if (job) {
      if (job.state === "unavailable") return;
      for (const row of store.history.candidates(source, query, lookup, scope.keys)) {
        const parents = trace && row.kind === "output" ? this.host.origins(source, job.epoch, row.time) : [];
        if (!internal && !this.host.allowedParents(actor, parents)) continue;
        yield {
          parents,
          key: row.key,
          get ref() {
            return reference(scope, row.key);
          },
          time: row.time,
          text: row.text,
          source,
          role: row.kind,
          phase: row.phase ?? undefined,
          kind: "native",
        };
      }
      return;
    }
    const checkpoint = bus.nativeCheckpoints.get(source);
    const epoch = bus.sessions.get(source)?.bindingEpoch ?? 1;
    for (let i = bus.nativeEvents.length - 1; i >= 0; i--) {
      const e = bus.nativeEvents[i]!;
      if (
        e.sessionId !== source ||
        !hasNativeText(e) ||
        (e.bindingEpoch ?? 1) !== epoch ||
        (checkpoint?.version && checkpoint.version !== e.sourceVersion)
      )
        continue;
      const parents = trace && e.kind === "output" ? this.host.origins(source, epoch, e.nativeTime) : [];
      if (!internal && !this.host.allowedParents(actor, parents)) continue;
      const k = nativeKey(e.nativeEventId, e.kind, e.nativeTime, e.text);
      if ((lookup && lookup !== k) || (selected && !selected.has(k))) continue;
      yield {
        key: k,
        parents,
        get ref() {
          return reference(scope, k);
        },
        kind: "native",
        role: e.kind,
        ...(e.clipped ? { sourceClipped: true as const } : {}),
        phase: e.phase,
        source,
        time: e.nativeTime,
        text: e.text,
      };
    }
  }

  /** Learning dereferences the exact consent, not the broadest scope the
   * same reader could have used for a normal search. */
  learningSource(id: string, messagesOnly = false) {
    const g = this.approvedLearningSource(id);
    if (messagesOnly) requireThat(this.host.bus.conversations.has(g.source), "independent_owner_case_required", 422);
    const actor = g.recipient.sessionId;
    const route = this.scopes(actor, { handoffId: id })[0];
    requireThat(route, "learning_source_unavailable", 404);
    const iterator = this.records(actor, route, "", g.keys![0], "learn");
    const record = iterator.next().value;
    iterator.return();
    requireThat(record && !record.sourceClipped, "learning_source_unavailable", 404);
    return {
      id,
      source: g.source,
      actor,
      epoch: g.recipient.epoch,
      projectId: g.projectId,
      parents: record.parents,
      record,
      origin: fingerprint([g.source, g.sourceBinding, record.key]),
    };
  }

  // Owner-selected learning material can be reviewed for another reader
  // via the normal handoff path. Never forward the original grant handle.
  ownerReference(grant: string) {
    const { source, record } = this.learningSource(grant);
    const scope = this.scopes("user", { source })[0];
    requireThat(scope, "source_unavailable", 404);
    return reference(scope, record.key);
  }

  handoffReceipts(id: string) {
    const { sessionId, epoch } = this.grantRecipient(id);
    return this.host.store.reads.handoff(id, sessionId, epoch);
  }
  /** A direct room reference is a locator. Issuing it does not record
   * a read. The normal reader checks membership, version and visibility. */
  roomReference(actor: string, message: Message) {
    const route = this.memberRoute(actor, message.conversationId);
    if (route && this.host.canReadMessage(actor, message)) return reference(this.boundScope(actor, route), messageKey(message));
  }

  read(
    actor: string,
    ref: string,
    roomId?: string,
    reader?: ReaderConnection,
    turn?: TurnOrigin,
    opts?: { metadataOnly?: boolean },
  ) {
    const grant = ref.split(".")[1];
    const scopes = this.scopes(actor, { roomId, handoffId: grant || undefined }, reader);
    return this.resolve(actor, ref, scopes, reader ? "paired" : "read", turn, reader, opts);
  }

  // Expose a reader-bound lookup key only. A model may quote its source
  // verbatim in a deliverable. The grant itself stays in the private ledger.
  workOriginal(record: Entry, attempt: string, version: string) {
    const ref = record.ref;
    return { handle: "quote:" + fingerprint([attempt, version, ref]), ref, ...originalDigest(record.text) };
  }

  suppliedOriginal(actor: string, ref: string, origin?: TurnOrigin, reader?: ReaderConnection) {
    if (!ref.startsWith("quote:")) return;
    // A read-only pairing must never produce a worker's required evidence.
    requireThat(!reader, "unavailable", 404);
    const host = this.host;
    const epoch = host.bus.sessions.get(actor)?.bindingEpoch ?? 1;
    const supplied = host.store.provenance.originalFor(actor, epoch, ref);
    const work = host.service<WorkService>("work");
    requireThat(work && supplied, "unavailable", 404);
    if (origin) requireThat(origin.assignment === supplied.attemptId, "turn_assignment_required", 403);
    const scope = work.resourceScope(actor, supplied.workId, supplied.attemptId);
    requireThat(
      host.allowedParents(actor, [supplied.authority], scope.roomId) &&
        host.canSupplyResource({ ...scope, actor, query: "" }, supplied.authority),
      "resource_withdrawn",
      403,
    );
    return supplied;
  }

  private resolve(
    actor: string,
    ref: string,
    scopes: Scope[],
    purpose: "read" | "paired" | "preview",
    turn?: TurnOrigin,
    reader?: ReaderConnection,
    opts?: { metadataOnly?: boolean },
  ) {
    const k = decode(ref.split(".")[0]!);
    // Only the owner can look up the room before verifying a reference.
    // Native keys are opaque hashes. Never infer identity from a filename.
    const conversation =
      actor === "user" && k.includes("@") ? this.host.sourceMessage(messageId(k))?.conversationId : undefined;
    for (const scope of scopes) {
      if (conversation && scope.source !== conversation) continue;
      if (reference(scope, k) !== ref) continue;
      for (const record of this.records(actor, scope, "", k, purpose, turn, reader, opts)) return record;
    }
    throw new Error("unavailable or superseded reference");
  }

  protected coverage(scope: Scope) {
    if (scope.keys) return { source: scope.source, state: "selection" };
    if (this.host.bus.conversations.has(scope.source)) return { source: scope.source, state: "messages" };
    const job = this.indexed(scope);
    if (!job) return { source: scope.source, state: "recent_only" };
    const { source, state, first, last, count, gaps, updatedAt } = job;
    return { source, state, first, last, count, gaps, updatedAt };
  }

  preview(input: Selection, offset = 0) {
    // References are authenticated owner locators. Only they may infer a
    // set of sources. Range and ongoing grants must name a single source.
    // Scope evaluation is synchronous. Share this command's owner view,
    // but rebuild it on each preview page, publication and export.
    const backfill = input.backfill && this.host.service<MemoryMaintainer>("memory")?.backfillRoute();
    requireThat(
      !input.backfill ||
        (backfill && input.allowLearning && !input.oneTime && !input.includeFuture && input.refs?.length === 1),
      "invalid_backfill_consent",
      422,
    );
    const ownerScopes = this.scopes("user", input.refs ? {} : { source: input.source });
    const selected = input.refs?.map((r) => this.resolve("user", r, ownerScopes, "preview"));
    const ids = new Set(selected?.map((e) => e.source) ?? (input.source ? [input.source] : []));
    const binding = this.describe(input, [...ids]);
    const grouped = new Map(binding.sources.map((part) => [part.source, new Set<string>()]));
    const sample = [];
    let count = 0;
    const reviewed = createHash("sha256");
    let clipped = 0;
    let excluded = 0,
      past = 0;
    const from = Date.parse(input.from ?? ""),
      until = Date.parse(input.until ?? "");
    const scopes = ownerScopes.filter((s) => ids.has(s.source));
    requireThat(scopes.length === ids.size, "unavailable", 404);
    const records = selected ?? this.records("user", scopes[0]!, "", undefined, "preview");
    for (const e of records) {
      const time = Date.parse(e.time);
      if (input.from && !(time >= from && time < until)) continue;
      if (e.messageId && this.host.sourceMessage(e.messageId)?.dispatch) {
        requireThat(!input.refs, "private_source_not_shareable", 403);
        continue;
      }
      if (!this.host.allowedParents(input.recipient, e.parents, e.kind === "message" ? e.source : undefined)) {
        requireThat(!input.refs, "recipient_restricted", 403);
        excluded++;
        continue;
      }
      if (historical(e)) past++;
      if (e.sourceClipped) clipped++;
      const keys = grouped.get(e.source)!;
      requireThat(!keys.has(e.key), "duplicate_reference", 422);
      keys.add(e.key);
      count++;
      // Bind the exact ordered disclosure across *all* pages. A source
      // key can stay valid when decoding, clipping or acceptance changes.
      const row = { ...expose(e), text: excerpt(e.text, 500), truncated: e.text.length > 500 };
      reviewed.update(JSON.stringify(row));
      if (count > offset && sample.length < 8) sample.push(row);
      requireThat(count <= 10000, "narrow_the_selection", 422);
    }
    requireThat(count || input.includeFuture, excluded ? "recipient_restricted" : "empty_selection", excluded ? 403 : 422);
    requireThat(!input.allowLearning || !past, "historical_learning_source", 422);
    requireThat(!input.allowLearning || !clipped, "incomplete_learning_source", 422);
    const sources = binding.sources.map((part) => ({ ...part, keys: [...grouped.get(part.source)!] }));
    return {
      recipient: binding.recipient,
      sources: input.includeFuture ? binding.sources : sources,
      view: {
        sample,
        count,
        excluded,
        historical: past,
        ...(clipped ? { clipped } : {}),
        nextOffset: offset + sample.length < count ? offset + sample.length : null,
        preview: fingerprint([
          binding.recipient,
          input,
          sources,
          reviewed.digest("hex"),
          excluded,
          this.disclosureVersion(input, ids),
          ...(backfill ? [backfill] : []),
        ]),
        coverage:
          scopes.length === 1
            ? this.coverage(scopes[0]!)
            : { state: "selection", sources: scopes.map((s) => this.coverage(s)) },
        notice: materialNotice,
        ...(backfill ? { backfill } : {}),
        includesAttachments: false,
        wakesSource: false,
      },
    };
  }
  reviewed(input: Selection, preview: string, offset = 0) {
    const current = this.preview(input, offset);
    requireThat(current.view.preview === preview, "preview_changed");
    return current;
  }
  grant(input: Selection, preview: string, command: string) {
    return this.publish(
      input,
      preview,
      command,
      () => this.reviewed(input, preview),
      input.backfill ? (tx, id) => this.host.service<MemoryMaintainer>("memory")!.capture(tx, id) : undefined,
    );
  }
}
