import { issuedOutput } from "./work-outputs.js";
import { validateCheck } from "./verifier.js";
import { shared, type WorkReleases } from "./work-releases.js";
import { workMessageText, type AcceptanceRef, type AcceptanceState } from "@keelbay/core";
import { type Host, requireThat } from "./host.js";
import type { Evidence, MessageSource, Step, Work } from "./model.js";
import { digest, hashOf, originalSize, type Publications } from "./publications.js";

type Destination = Pick<Work, "roomId" | "owner"> & Partial<Pick<Work, "workId">>;
type Assignment = Pick<Step, "assignee" | "sources">;

/** Assemble the exact originals selected for a step. Work owns readiness
 * and the attempt. The release catalog and Host own their respective grants. */
export class WorkInputs {
  constructor(
    private readonly host: Host,
    private readonly publications: Publications,
    private readonly releases: WorkReleases,
    private readonly decision: (ref: AcceptanceRef) => AcceptanceState,
  ) {}

  // A chat post and each selected attachment are separate inputs. Authorization
  // follows the exact post, never another share of the same blob or filename.
  private message(w: Destination, s: Assignment, source: MessageSource): Evidence | undefined {
    const { messageId, revision, artifactId } = source;
    const message = this.host.sourceMessage(messageId);
    if (!message || message.conversationId !== w.roomId || message.revision !== revision) return;
    if (
      message.dispatch ||
      (message.acceptanceRef &&
        (message.acceptanceRef.workId === w.workId || this.decision(message.acceptanceRef) !== "active")) ||
      !this.host.canReadMessage(s.assignee.sessionId, message) ||
      !this.host.canReadMessage(w.owner, message)
    )
      return;
    const resources = this.host.messageOrigins(message);
    const origins = resources.length ? { resources } : {};
    if (!artifactId) {
      const text = workMessageText(message);
      if (!text) return;
      return { ref: "message:" + messageId + "@" + revision, name: "message", text, ...origins };
    }

    const file = this.host.bus.messageArtifact(message, artifactId);
    const original = file && this.publications.fileEvidence(file);
    if (!original) return;
    return {
      ref: "attachment:" + digest([w.workId, messageId, revision, artifactId, file.version]),
      name: "attachment",
      text: "",
      kind: "file",
      attachment: { messageId, revision },
      ...original,
      ...origins,
    };
  }

  staleMessage(w: Work, step: Step) {
    return step.sources?.some((src) => "messageId" in src && !this.message(w, step, src));
  }

  validate(w: Work, step: Step) {
    this.releases.validate(w, step);
    const refs = new Set<string>();
    // W24-DEFECT-03: Validate ALL messageId sources (both attachments and plain-text messages).
    for (const src of step.sources ?? []) {
      if (!("messageId" in src)) continue;
      const input = this.message(w, step, src);
      requireThat(input, src.artifactId ? "attachment_unavailable" : "missing_input", 404);
      requireThat(!refs.has(input.ref), "duplicate_input", 422);
      refs.add(input.ref);
    }
  }

  // Resolve the same sources as an assignment for every intended reader.
  // A preview has no work or attempt: never export provisional input refs,
  // read bytes from the vault, record consumption or grant access.
  preview(roomId: string, members: string[], sources: NonNullable<Step["sources"]>) {
    // W24-OBS-P3-02: Guard empty members cleanly instead of dereferencing rows[0]!.
    requireThat(members.length > 0, "members_required", 422);
    for (const source of sources) if ("releaseId" in source) validateCheck(source.check);
    const target = { roomId, owner: "user" };
    const rows = members.map(member => {
      const assignee = this.host.bind(roomId, member);
      const inputs = this.assemble(target, { assignee, sources }, []);
      requireThat(inputs, "input_unavailable", 404);
      return inputs;
    });
    const items = rows[0]!;
    requireThat(new Set(items.map(item => item.ref)).size === items.length, "duplicate_input", 422);
    return items.map(item => ({
      name: item.file?.name ?? item.name, bytes: originalSize(item), hash: hashOf(item),
      ...(item.file ? { fileVersion: item.file.version } : {}),
    }));
  }

  assemble(w: Destination, s: Assignment, bound: Evidence[]) {
    const sources: Evidence[] = [];
    for (const source of s.sources ?? []) {
      if ("releaseId" in source) {
        const grant = this.releases.input(w, s, source);
        if (!grant || grant.needsRecheck) return;
        sources.push(grant.item);
        continue;
      }
      const item = this.message(w, s, source);
      if (!item) return;
      sources.push(item);
    }
    return [...sources, ...bound];
  }

  /** Published results use the producing attempt for owner reads, including when
   * the same publication is displayed in a consumer's input list. */
  requireOwnerRead(w: Work, actor: string, ref: string) {
    if (ref.startsWith("release:")) {
      for (const step of w.steps) {
        const source = shared(step).find((i) => i.releaseId === ref);
        const bound = source && this.releases.input(w, step, source);
        // W24-DEFECT-09: Fail closed when a release grant requires recheck (consistent with assemble/validate).
        if (bound && !bound.needsRecheck) return this.publications.requireRead(actor, bound.producer, [bound.original]);
      }
    }
    const source = issuedOutput(w, ref);
    requireThat(source, "publication_unavailable", 410);
    this.publications.requireRead(actor, source.attempt.id, [source.item]);
  }

  requireApprovalReads(w: Work, inputs: Evidence[]) {
    for (const input of inputs) {
      if (input.attachment) requireThat(this.publications.reviewed(w, input), "original_not_read: " + input.ref, 422);
      else if (input.file) this.requireOwnerRead(w, "user", input.ref);
    }
  }
}
