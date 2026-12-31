import { isStepOutput } from "@keelbay/core";
import { isUtf8 } from "node:buffer";
import { type Host, requireThat } from "./host.js";
import { revisionFor, type Work, type Evidence } from "./model.js";
import { hashOf, sha, type Publications } from "./publications.js";
import type { WorkEvidence } from "./work-evidence.js";
import { projectCurrent } from "./work-boundary.js";

// Work remains the only writer of inputs, attempts, revisions and review.
// Re-open these at reservation, dispatch and settlement. No receipt is
// manufactured for an assignee by inspecting an attempt for learning.
export function learningTrace(host: Host, w: Work, attemptId: string, evidence: WorkEvidence, files: Publications,
  historical?: (id: string, actor: string, roomId: string) => boolean) {
  requireThat(w.control !== "cancelled" && projectCurrent(host, w.roomId, w.project), "work_unavailable");
  const organization: {steps:number;upstreamOutputs:number;review:string}[] = [];
  const segments: { phase: string; text: string; version: string }[] = [];
  const segmentAttemptIds: (string | undefined)[] = [];
  const add = (phase: string, text: string, version = sha(text), attId?: string) => {
    segments.push({ phase, text, version });
    segmentAttemptIds.push(attId);
  };
  const subject = w.attempts.find(a => a.id === attemptId);
  requireThat(subject?.items && subject.submittedAt && !subject.pendingResult, "submitted_result_required", 422);
  const actor = subject.assignee.sessionId;
  const session = host.bus.sessions.get(actor);
  requireThat(session?.communicationEnabled && session.nativeIdentity && host.current(w.roomId, subject.assignee),
    "binding_changed", 403);
  const chain = [subject];
  for (let row = subject; row.redo;) {
    const prior = w.attempts.find(a => a.id === row.redo!.retryOf);
    requireThat(prior && prior.items && !chain.includes(prior) && prior.assignee.sessionId === actor &&
      host.current(w.roomId, prior.assignee), "redo_unavailable", 403);
    chain.unshift(prior);
    row = prior;
  }
  const resources = new Set<string>();
  const declared = new Set<string>();
  const targetSupplied = new Set<string>();
  const targetDeclared = new Set<string>();
  // A retiring method can be audited against its own approved successor.
  // Never use that narrow historical permission for a new delivery.
  const allowed = (parents: string[]) => host.allowedParents(actor,
    parents.filter(id => !historical?.(id, actor, w.roomId)), w.roomId);
  const read = (i: Evidence) => {
    requireThat(files.available(i) && allowed(i.resources ?? []),
      "source_unavailable", 403);
    for (const parent of i.resources ?? []) {
      // `history:<attemptId>` is a live provenance fence (verified by `allowed()` above),
      // never an AssetVersion or learning supply (work-history.ts invariant).
      if (!parent.startsWith("history:")) resources.add(parent);
    }
    const bytes = files.bytes(i);
    requireThat(isUtf8(bytes) && sha(bytes) === hashOf(i), "invalid_learning_original", 422);
    return bytes.toString();
  };
  const frozen = [];
  type Input = {task:string;files:{ref:string;text:string}[]};
  const sources: Input[] = [], initial: Input[] = [];
  const teamAccess: Record<string, number[]>[] = [];
  // supply-check: Deduplicate identical `(ref, contentHash)` inputs across rework attempts
  // so multi-round rework chains never inline the same multi-KiB input file repeatedly.
  const seenInputByHash = new Map<string, string>();
  for (const [index, attempt] of chain.entries()) {
    const revision = revisionFor(w, attempt.revision);
    const step = revision?.steps.find(s => s.id === attempt.stepId);
    requireThat(revision && step && revision.project?.id === w.project?.id &&
      revision.project?.revision === w.project?.revision && allowed(step.instructionOrigins ?? []),
      "instruction_unavailable", 403);
    organization.push({steps:revision.steps.length,upstreamOutputs:attempt.inputs.filter(isStepOutput).length,
      review:step.reviewMode ?? "unspecified"});
    const prefix = "attempt-" + (index + 1) + "/";
    add(prefix + "objective", revision.objective, undefined, attempt.id);
    add(prefix + "instructions", JSON.stringify({ title: step.title, criteria: step.criteria, produces: step.produces }), undefined, attempt.id);
    const originals = attempt.inputs.map((item, i) => {
      const text = read(item);
      const ref = item.file?.name ?? item.name;
      const hash = hashOf(item);
      const inputKind = isStepOutput(item) ? "input/handoff/" : "input/external/";
      const phase = prefix + inputKind + (i + 1) + "/" + ref;
      const dedupKey = `${ref}::${hash}`;
      const priorPhase = seenInputByHash.get(dedupKey);
      if (priorPhase && text.length > 512) {
        add(phase, `[Unchanged duplicate of ${priorPhase} · sha256:${hash.slice(0, 12)} · ${text.length} chars]`, hash, attempt.id);
      } else {
        seenInputByHash.set(dedupKey, phase);
        add(phase, text, hash, attempt.id);
      }
      return { ref, text };
    });
    sources.push({ task: revision.objective, files: originals });
    // Replay file indices refer to the revision's plan, not the spelling of
    // step IDs or the order in which workers finished. Bind each seat to the
    // exact same byte projection that creates the replay originals.
    const ownExternal = originals.filter((_, i) => !isStepOutput(attempt.inputs[i]!));
    const contributors = index === chain.length - 1
      ? revision.steps.flatMap(s => {
          const a = s.id === attempt.stepId ? attempt : w.attempts.find(a => a.id === s.current);
          if (!a?.items || !a.submittedAt || a.pendingResult || a.revision !== revision.revision ||
              a.stepId !== s.id || !host.current(w.roomId, a.assignee)) return [];
          return [a];
        })
      : [attempt];
    if (!contributors.some(a => a.assignee.sessionId !== actor)) {
      initial.push({ task: revision.objective, files: ownExternal });
      teamAccess.push({ [actor]: ownExternal.map((_, i) => i) });
    } else {
      const inputs: Input["files"] = [];
      const byContent = new Map<string, number>();
      const usedRefs = new Set<string>();
      const seats = new Map<string, Set<number>>();
      for (const att of contributors) {
        const member = att.assignee.sessionId;
        const indices = seats.get(member) ?? new Set<number>();
        seats.set(member, indices);
        for (const [i, item] of att.inputs.entries()) {
          if (isStepOutput(item) || !files.available(item)) continue;
          const parents = (item.resources ?? []).filter(id => !historical?.(id, member, w.roomId));
          if (!host.allowedParents(member, parents, w.roomId)) continue;
          const name = item.file?.name ?? item.name;
          const hash = hashOf(item);
          const bytes = files.bytes(item);
          if (!isUtf8(bytes) || sha(bytes) !== hash) continue;
          const key = JSON.stringify([name, hash]);
          let fileIndex = byContent.get(key);
          if (fileIndex === undefined) {
            let ref = name;
            if (usedRefs.has(ref)) ref = `${att.stepId}/${name}`;
            for (let suffix = i + 1; usedRefs.has(ref); suffix++) ref = `${att.stepId}/${suffix}/${name}`;
            usedRefs.add(ref);
            fileIndex = inputs.push({ ref, text: bytes.toString() }) - 1;
            byContent.set(key, fileIndex);
          }
          indices.add(fileIndex);
        }
      }
      initial.push({ task: revision.objective, files: inputs });
      teamAccess.push(Object.fromEntries([...seats].map(([seat, indices]) => [seat, [...indices].sort((a, b) => a - b)])));
    }
    const currentInitialFiles = initial.at(-1)!.files;
    const currentTeamAccess = teamAccess.at(-1)!;
    const contributorFrozen = contributors
      .filter((att) => att.id !== attempt.id)
      .map((att) => [
        att.id,
        att.revision,
        att.stepRevision,
        att.contractVersion,
        att.agentPin,
        att.submittedAt,
        att.assignee,
      ]);
    const initialFileDigests = currentInitialFiles.map((f) => [f.ref, sha(f.text)]);
    const audit = evidence.view(w, "user", { assigneeAttemptId: attempt.id });
    const receipt = audit.attempts.find(a => a.id === attempt.id)!;
    requireThat(!audit.nextAfter, "trace_requires_partition", 422);
    for (const id of [...receipt.supplied, ...(step.instructionOrigins ?? [])]) {
      if (!id.startsWith("history:")) resources.add(id);
    }
    for (const id of receipt.consumption?.resources ?? [])
      if (!id.startsWith("history:") && receipt.supplied.includes(id)) declared.add(id);
    if (attempt === subject) {
      for (const id of receipt.supplied) {
        if (!id.startsWith("history:")) targetSupplied.add(id);
      }
      for (const id of receipt.consumption?.resources ?? []) {
        if (targetSupplied.has(id)) targetDeclared.add(id);
      }
    }
    add(prefix + "receipts", JSON.stringify({
      inputCoverage: receipt.inputCoverage, originals: receipt.originals,
      attribution: receipt.attribution,
      declared: receipt.consumption?.resources, supplied: receipt.supplied,
      checks: receipt.checks, pages: audit.reads.map(({ via, hash, start, end, total }) => ({ via, hash, start, end, total })),
    }), undefined, attempt.id);
    for (const item of attempt.items!) add(prefix + "output/" + item.name, read(item), hashOf(item), attempt.id);
    if (attempt.review) add(prefix + "review", JSON.stringify({ verdict: attempt.review.verdict, reason: attempt.review.reason }), undefined, attempt.id);
    if (attempt.redo) add(prefix + "correction", attempt.redo.reason, undefined, attempt.id);
    frozen.push([attempt.id, attempt.revision, attempt.stepRevision, attempt.contractVersion, attempt.agentPin,
      attempt.submittedAt, attempt.assignee, contributorFrozen, initialFileDigests, currentTeamAccess]);
  }
  requireThat(allowed([...resources]), "learning_authority_changed", 403);
  return {
    actor, roomId: w.roomId, project: w.project, organization, segments, segmentAttemptIds, sources, initial, teamAccess,
    resources: [...resources], declared, targetSupplied: [...targetSupplied], targetDeclared,
    authority: [w.workId, w.roomId, w.project, session.nativeIdentity, session.provider, frozen],
  };
}
