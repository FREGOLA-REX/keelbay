import { skillAttribution } from "./host-contract.js";
import { requireThat, type Host } from "./host.js";
import type { Attempt, Evidence, Work } from "./model.js";
import { hashOf, type Publications } from "./publications.js";

const PAGE_SIZE = 200;

/** Read-only projection for authorized work owners. Actual byte coverage,
 * declared consumption and verifier findings are independent facts. */
export class WorkEvidence {
  constructor(private readonly host: Host, private readonly publications: Publications) {}

  view(work: Work, actor: string, options: { after?: number; assigneeAttemptId?: string }) {
    const selected = options.assigneeAttemptId;
    const attempt = work.attempts.find(a => a.id === selected);
    requireThat(selected === undefined || attempt, "unavailable", 404);
    const reader = attempt && {
      attemptId: attempt.id, actor: attempt.assignee.sessionId, epoch: attempt.assignee.epoch,
    };
    const reads = this.host.store.reads.forWork(work.workId, options.after, PAGE_SIZE + 1, reader);
    const more = reads.length > PAGE_SIZE;
    if (more) reads.pop();
    return {
      reads,
      nextAfter: more ? reads.at(-1)!.seq : null,
      attempts: work.attempts.map(a => this.attemptHistory(a, actor)),
    };
  }

  sourcePages(work: Work, attemptId: string, version: string, after = 0) {
    const attempt = work.attempts.find(a => a.id === attemptId);
    requireThat(attempt, "unavailable", 404);
    const { sessionId, epoch } = attempt.assignee;
    const entries = this.host.store.provenance.originals(sessionId, epoch, attemptId).filter(row => row.version === version);
    const original = entries[0]?.original;
    requireThat(entries.length === 1 && original, "unavailable", 404);
    const { hash, total, ref } = original;
    const reads = this.host.store.reads.suppliedPages(attemptId, sessionId, epoch, ref, hash, total, after, PAGE_SIZE + 1);
    const more = reads.length > PAGE_SIZE;
    if (more) reads.pop();
    return { attemptId, version, hash, total, reads, nextAfter: more ? reads.at(-1)!.seq : null };
  }

  private attemptHistory(a: Attempt, actor: string) {
    // Use the historical binding. Replacing a session must not transfer credit
    // for earlier reads or lose the former assignee's record.
    const { sessionId, epoch } = a.assignee;
    const viaRows = this.host.store.provenance.mountedByVia(sessionId, epoch, a.id);
    const viasByVersion = new Map<string, Set<string>>();
    for (const row of viaRows) {
      const set = viasByVersion.get(row.version) ?? new Set<string>();
      set.add(row.via);
      viasByVersion.set(row.version, set);
    }
    const supplied = [...viasByVersion.keys()].sort();
    const originals = this.host.originalCoverage(sessionId, epoch, a.id, supplied);
    const declaredSet = new Set(a.consumption?.resources ?? []);
    const origCoverage = new Map(originals.map(o => [o.version, o.coverage]));
    const checks = actor === "user" ? this.formatChecks(a) : [];
    const checkByVersion = new Map(checks.map((c) => [c.version, c]));
    const attribution = [...new Set([...supplied, ...declaredSet])].map((version) => {
      const cov = origCoverage.get(version);
      const vias = viasByVersion.get(version);
      const wasRecommended = Boolean(vias && (vias.has("work_get") || vias.has("work_open")));
      const wasSupplied = Boolean(vias && vias.size > 0);
      const chk = checkByVersion.get(version);
      const hasPass = Boolean(chk?.outputs.some((o) => o.verdict === "pass"));
      const hasFlag = Boolean(chk?.outputs.some((o) => o.verdict === "flag"));
      const followEvidence: "check_pass" | "check_flag" | "unverified" = hasFlag
        ? "check_flag"
        : hasPass
          ? "check_pass"
          : "unverified";
      return {
        version,
        ...skillAttribution({
          recommended: wasRecommended,
          supplied: wasSupplied,
          readComplete: cov ? cov === "complete" : wasSupplied,
          declared: declaredSet.has(version),
          followed: hasPass && !hasFlag,
        }),
        followEvidence,
        channels: vias ? [...vias].sort() : [],
      };
    });
    return {
      id: a.id,
      inputs: a.inputs.map(i => i.ref),
      inputCoverage: a.inputs.map(i => ({
        ref: i.ref,
        coverage: this.publications.coverage(sessionId, epoch, a.id, i),
      })),
      ...(actor === "user" ? { checks } : {}),
      ...(actor === "user" && a.agentPin ? { agent: this.host.agentAttribution(a.agentPin) } : {}),
      supplied,
      ...(originals.length ? { originals } : {}),
      ...(attribution.length ? { attribution } : {}),
      consumption: a.consumption,
      requestedChanges: a.changeRequests?.map(request => request.ref),
      ...(a.items && a.reviewGap ? { reviewIncomplete: true } : {}),
      ...(a.review?.overrideChanges ? { overriddenBy: a.review.actor, overriddenByEpoch: a.review.actorEpoch } : {}),
    };
  }

  // Match the actual bound and submitted bytes, never a file caption or a nearby draft.
  // Matching a hash is independent of declaring use or accepting the work.
  formatChecks(a: Attempt) {
    const calls = this.host.store.provenance.checks(a.assignee.sessionId, a.assignee.epoch, a.id);
    type Verdict = "pass" | "flag";
    const byVersion = new Map<string, { calls: number; unknown: number; hashes: Map<string, Verdict> }>();
    for (const row of calls) {
      const group = byVersion.get(row.version) ?? { calls: 0, unknown: 0, hashes: new Map<string, Verdict>() };
      group.calls += row.calls;
      if (row.hash && (row.verdict === "pass" || row.verdict === "flag")) {
        if (group.hashes.get(row.hash) !== "flag") group.hashes.set(row.hash, row.verdict);
      } else group.unknown += row.calls;
      byVersion.set(row.version, group);
    }
    return [...byVersion].map(([version, group]) => {
      const match = (items: Evidence[]) =>
        items.flatMap((item) => {
          const verdict = group.hashes.get(hashOf(item));
          return verdict ? [{ ref: item.ref, verdict }] : [];
        });
      return {
        version,
        calls: group.calls,
        unknown: group.unknown,
        inputs: match(a.inputs),
        outputs: match(a.items ?? []),
      };
    });
  }
}
