import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { id, text, requireThat, type Binding } from "../host.js";
import { versionPin, type Asset, type AssetVersion } from "./asset-contract.js";
import { practiceOf } from "./practice.js";
import type { Registry } from "./registry.js";

type Recipient = Binding & { since: number };
export type OutputReview = { version: string; revision: number; recipients: Recipient[]; reason: string };
const namespace = "practice-output";
const reference = (review: OutputReview) => [namespace, review.version, review.revision].join(":");

// Receiving a Work result is a separate authority. Never use it for a method
// lookup, a chat message, an instruction, or a session's original supply.
export class PracticeOutputs {
  constructor(
    private readonly r: Registry,
    private readonly assets: ReadonlyMap<string, Asset>,
    private readonly replace: (asset: Asset, review?: OutputReview) => void,
  ) {}

  private visible(v: AssetVersion, actor: string, room: string): boolean {
    if (v.scope.kind !== "room" || v.scope.id !== room || !this.r.usable(v)) return false;
    const { host } = this.r;
    if (!host.allowedParents(actor, v.parents, room)) return false;
    // An empty parent list is not a public-source certificate. Require an
    // independently readable original in this room for every direct grant.
    return this.r.liveGrants(v).every(g => {
      const source = this.r.source(g);
      const msg = source.record.messageId && host.sourceMessage(source.record.messageId);
      return source.source === room && source.record.kind === "message" && !!msg &&
        !msg.dispatch && msg.conversationId === room && msg.revision === source.record.revision &&
        !!this.r.context.roomReference(actor, msg);
    });
  }

  private review(v: AssetVersion) {
    const current = this.assets.get(v.assetId)?.outputReview;
    return current?.version === v.id ? current : undefined;
  }

  private matches(v: AssetVersion, actor: string, room: string, recipient: Recipient, revision: number) {
    return recipient.sessionId === actor && recipient.since <= revision && this.r.host.current(room, recipient) &&
      this.visible(v, actor, room);
  }

  private preview(v: AssetVersion) {
    const room = v.scope.id;
    requireThat(v.scope.kind === "room" && room && v.mode === "individual" && v.readers.length === 1 &&
      this.r.status(v) === "current", "practice_output_unavailable", 403);
    const { host } = this.r;
    const review = this.review(v);
    const bindings: Binding[] = [];
    if (practiceOf(v) && this.r.usable(v)) {
      for (const actor of host.bus.sessions.keys()) {
        if (actor === v.readers[0]!.id || !host.member(room, actor)?.permissions.includes("write")) continue;
        if (this.visible(v, actor, room)) bindings.push(host.bind(room, actor));
      }
    }
    bindings.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const current = bindings.flatMap(b => review?.recipients.some(r =>
      r.sessionId === b.sessionId && host.current(room, r)) ? [b.sessionId] : []);
    return { bindings, current, preview: fingerprint([v.id, v.hash, bindings]) };
  }

  recipients(v: AssetVersion) {
    return this.review(v)?.recipients.map(b => b.sessionId);
  }

  origin(version: string, author: string, room: string, recipients: ReadonlySet<string>) {
    const v = this.r.version(version);
    if (!v || v.mode !== "individual" || v.scope.id !== room || !v.readers.some(t => t.id === author))
      return version;
    const review = this.review(v);
    if (!review || [...recipients].every(id => id === "user" || id === author)) return version;
    return reference(review);
  }

  register() {
    const { host } = this.r;
    const owner = (actor: string) => actor === "user";
    host.tool("keelbay_practice_outputs_preview",
      "List the room members who may receive outputs made with this method. Does not grant access.",
      versionPin, true, (_, input) => {
        const { bindings, current, preview } = this.preview(this.r.pinned(input));
        return { eligible: bindings.map(b => b.sessionId), current, preview };
      }, owner);
    host.tool("keelbay_practice_outputs",
      "After reviewing this exact personal method for disclosure, authorize Work outputs only. Recipients cannot read the method. Supply [] to revoke.",
      versionPin.extend({ recipients: z.array(id), preview: id, reason: text }), false, (_, input) => {
        const v = this.r.pinned(input);
        const { bindings, preview, current } = this.preview(v);
        const targets = new Set(input.recipients);
        requireThat(!targets.size || input.preview === preview, "practice_output_changed");
        const selected = bindings.filter(b => targets.has(b.sessionId));
        requireThat(selected.length === targets.size, "practice_output_unavailable", 403);
        const asset = this.assets.get(v.assetId)!;
        const old = this.review(v);
        const revision = asset.revision + 1;
        const recipients = selected.map(binding => {
          const prior = current.includes(binding.sessionId)
            ? old?.recipients.find(r => r.sessionId === binding.sessionId) : undefined;
          return prior ?? { ...binding, since: revision };
        });
        if (fingerprint(old?.recipients ?? []) !== fingerprint(recipients)) {
          this.replace(
            asset,
            recipients.length ? { version: v.id, revision, recipients, reason: input.reason } : undefined,
          );
        }
        return this.r.describe(v);
      }, owner);

    return host.lineage((ref, actor, room) => {
      const [, version, sequence] = ref.split(":");
      const revision = Number(sequence);
      const v = this.r.version(version ?? "");
      const review = v && this.review(v);
      if (!room || !v || !review || v.scope.id !== room || !Number.isSafeInteger(revision) ||
        revision < 1 || revision > review.revision || ref !== [namespace, version, revision].join(":")) return false;
      if (v.readers.some(t => t.id === actor && !this.r.agentHistory.isDetachedVersion(actor, v.id))) return this.r.usable(v);
      return review.recipients.some(b => this.matches(v, actor, room, b, revision));
    }, namespace);
  }

  link(review: OutputReview) { return reference(review); }
}
