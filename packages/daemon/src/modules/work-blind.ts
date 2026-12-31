import { put, type UnitOfWork } from "@keelbay/core";
import type { NativeRoute } from "@keelbay/adapters";
import { z } from "zod";
import { adjudicationDigest, createAdjudicationSession } from "./adjudication.js";
import { fingerprint } from "./catalog.js";
import { id, key, requireThat, type Host } from "./host.js";
import type { Step, Work } from "./model.js";
import { originalUser } from "./learning/evidence.js";
import type { Request } from "./learning/model-roles.js";
import type { Registry } from "./learning/registry.js";
import { eraseOnRevocation } from "./learning/sweep.js";

export type OpenedBlindDraft = {
  digest: string;
  at: string;
  text: string;
  route: NativeRoute;
  jobId: string;
};

/**
 * Work-owned port contract and implementation for sealed blind first-answer drafts (`work.blind`).
 * Kept in the Work domain (`modules/work-blind.ts`) instead of `modules/learning/`.
 */
export interface BlindDraftPort {
  open(
    w: Pick<Work, "roomId" | "owner" | "project" | "objective"> & { workId?: string },
    step: Pick<Step, "blindDraftId" | "assignee" | "id">,
  ): OpenedBlindDraft | undefined;
  bind(tx: UnitOfWork, w: Work, step: Step): void;
}

export function blindDraftPort(host: Host): BlindDraftPort | undefined {
  return host.service("blind-drafts");
}

type Seal = {
  grant: string;
  text: string;
  digest: string;
  at: string;
  authority: string;
  work?: { id: string; step: string };
};

export class BlindDrafts implements BlindDraftPort {
  private readonly seals: Map<string, Seal>;
  constructor(private readonly registry: Registry) {
    this.seals = registry.host.store.records("work.blind");
  }

  private source(grant: string) {
    const r = this.registry, host = r.host;
    const s = r.source(grant);
    const session = host.bus.sessions.get(s.actor);
    requireThat(
      originalUser(r, s) &&
        host.bus.conversations.get(s.source)?.kind === "room" &&
        session?.nativeIdentity &&
        host.member(s.source, s.actor),
      "blind_original_required",
      403,
    );
    const current = s.projectId && r.context.activeProject(s.projectId);
    const project = current && current.sources.includes(s.source) ? { id: current.id, revision: current.revision } : undefined;
    requireThat(!s.projectId || project, "project_binding_changed");
    const authority = fingerprint([
      s.id, s.origin, s.record.text, s.source, s.actor, s.epoch, project,
      session.provider, session.nativeIdentity, host.agentPin(s.actor), host.member(s.source, s.actor)?.membershipEpoch,
    ]);
    return { s, project, authority };
  }

  open(
    w: Pick<Work, "roomId" | "owner" | "project" | "objective"> & { workId?: string },
    step: Pick<Step, "blindDraftId" | "assignee" | "id">,
  ) {
    const job = step.blindDraftId && this.registry.runtime.job(step.blindDraftId);
    if (
      !job || job.state !== "finished" || job.model?.role !== "blind_draft" || !job.model.receipt ||
      !this.registry.runtime.enabled(job.mode) || w.owner !== "user"
    ) return;
    const seal = this.seals.get(job.model.key);
    if (
      !seal || seal.digest !== job.model.receipt.outputHash || fingerprint(seal.text) !== seal.digest ||
      (seal.work && (seal.work.id !== w.workId || seal.work.step !== step.id))
    ) return;
    try {
      const { s, project, authority } = this.source(job.refs[0]!);
      if (
        authority !== seal.authority || s.source !== w.roomId || s.actor !== step.assignee.sessionId ||
        s.epoch !== step.assignee.epoch || s.record.text !== w.objective ||
        project?.id !== w.project?.id || project?.revision !== w.project?.revision
      ) return;
      return { digest: seal.digest, at: seal.at, text: seal.text, route: job.model.route, jobId: job.id };
    } catch { return; }
  }

  bind(tx: UnitOfWork, w: Work, step: Step) {
    const job = this.registry.runtime.job(step.blindDraftId!);
    requireThat(job?.model && this.open(w, step), "blind_isolation_unproven", 422);
    const k = job.model.key, seal = this.seals.get(k)!;
    if (!seal.work) this.save(tx, k, { ...seal, work: { id: w.workId, step: step.id } });
  }

  private save(tx: UnitOfWork, k: string, seal: Seal) {
    this.registry.host.store.putRecord(tx, "work.blind", k, seal);
    put(tx, this.seals, k, seal);
  }

  register() {
    const { host, runtime } = this.registry;
    const unregisterPort = host.provideNamed("blind-drafts", this);
    eraseOnRevocation(host, "work.blind", this.seals, (seal) => this.registry.context.learningRevoked(seal.grant));
    const unregister = runtime.registerModel("blind_draft", ({ refs, root, key }) => {
      const { s, authority } = this.source(refs[0]!);
      requireThat(root === s.origin, "source_changed");
      return {
        authority,
        materials: [s.record.text],
        prompt: [
          "Give your independent initial answer to the enclosed task. State the evidence, uncertainties and stopping conditions.",
          "You cannot see other submissions. Do not request history, use tools, or act on external systems. Return only your draft.",
          JSON.stringify({ task: s.record.text }),
        ].join("\n"),
        accept: (text, tx) => {
          requireThat(text.trim() && Buffer.byteLength(text) <= 16384, "invalid_draft", 422);
          this.save(tx, key, { grant: s.id, authority, digest: fingerprint(text), text, at: new Date().toISOString() });
        },
      };
    });
    const selection = z.strictObject({ grantId: id, idempotencyKey: key });
    const request = (i: z.output<typeof selection>): Request => ({
      mode: "team", role: "blind_draft", root: this.source(i.grantId).s.origin,
      refs: [i.grantId], key: i.idempotencyKey,
    });
    const owner = (actor: string) => actor === "user";
    host.tool("keelbay_blind_preview", "Inspect the exact original and destination before sealing a first answer. Exclude recommendations or other answers.",
      selection, true, (_, i) => {
        const { s, project } = this.source(i.grantId);
        return { ...runtime.preview(request(i)), reviewer: s.actor, objective: s.record.text, project, tools: [] };
      }, owner);
    host.tool("keelbay_blind_seal", "Authorize one isolated draft for the selected reviewer. Use the finished job id as blindDraftId on a new Plan.",
      selection.extend({ preview: z.string().length(64) }), false, (_, i) =>
        host.store.command(host.bus, (tx) => runtime.schedule(tx, request(i), i.preview)), owner);
    host.tool("keelbay_blind_evidence", "Check an isolated first answer and its host receipt.",
      z.strictObject({ jobId: id }), true, (_, i) => {
        const job = runtime.job(i.jobId);
        requireThat(job?.model?.role === "blind_draft" && job.state === "finished" && runtime.enabled(job.mode), "unavailable", 404);
        const seal = this.seals.get(job.model.key);
        requireThat(
          seal && this.source(job.refs[0]!).authority === seal.authority && fingerprint(seal.text) === job.model.receipt?.outputHash,
          "source_changed",
        );
        return { ...seal, receipt: job.model.receipt };
      }, owner);
    host.tool(
      "keelbay_blind_adjudicate",
      "Verify a multi-candidate blind adjudication packet: disagreement coverage across all candidates, digest-verified original read receipts, and structured ranking verdict.",
      z.strictObject({
        candidates: z.array(id).min(2).max(16),
        originals: z.array(z.strictObject({ id, text: z.string().max(65536), digest: z.string().max(128).optional() })).min(1).max(32),
        requiredOriginals: z.array(id).max(32).optional(),
        disagreements: z.array(z.strictObject({ question: z.string().min(1).max(500), entries: z.array(id).min(1), sources: z.array(id) })).min(1),
        reads: z.array(z.strictObject({ originalId: id, contentDigest: z.string().min(1).max(128) })),
        verdict: z.strictObject({
          winner: id,
          ranking: z.array(z.strictObject({ entry: id, rank: z.int().positive(), supported: z.string().max(1000), problems: z.string().max(1000) })).min(1),
          reasons: z.string().min(1).max(2000),
        }),
      }),
      true,
      (_, i) => {
        // W23-DEFECT-01: Verify caller-supplied originals[].digest against authoritative adjudicationDigest(o.text).
        const verifiedOriginals = i.originals.map((o) => {
          const computed = adjudicationDigest(o.text);
          requireThat(!o.digest || o.digest === computed, "digest_mismatch", 422);
          return { id: o.id, text: o.text, digest: computed };
        });
        const session = createAdjudicationSession({
          candidates: i.candidates,
          originals: verifiedOriginals,
          requiredOriginals: i.requiredOriginals,
        });
        const dRes = session.recordDisagreements(i.disagreements);
        requireThat(dRes.ok, dRes.ok ? "" : dRes.error, 422);
        for (const r of i.reads) {
          const rRes = session.recordRead(r.originalId, r.contentDigest);
          requireThat(rRes.ok, rRes.ok ? "" : rRes.error, 422);
        }
        const vRes = session.submitRanking(i.verdict);
        requireThat(vRes.ok, vRes.ok ? "" : vRes.error, 422);
        return {
          ...vRes.record,
          originalDigests: Object.fromEntries(verifiedOriginals.map((o) => [o.id, o.digest])),
        };
      },
      owner,
    );
    return () => {
      unregisterPort();
      unregister();
    };
  }
}
