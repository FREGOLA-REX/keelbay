import type { UnitOfWork } from "@keelbay/core";
import { fingerprint } from "./catalog.js";
import type { Context } from "./context.js";
import { type Host, requireThat } from "./host.js";
import { active, type Revision, type Rules, type Step, stepOf, type Work } from "./model.js";
import { blindDraftPort } from "./work-blind.js";
import { outputName } from "./work-outputs.js";

/** The project is chosen by the owner. A room link alone is never a choice. */
export function projectCurrent(host: Host, room: string, project: Revision["project"]) {
  if (!project) return true;
  const current = host.service<Context>("context")?.activeProject(project.id);
  return current?.revision === project.revision && current.sources.includes(room);
}

function identity(host: Host, work: Work, step: Step) {
  const session = host.bus.sessions.get(step.assignee.sessionId);
  if (!session?.nativeIdentity || !host.current(work.roomId, step.assignee)) return;
  const attempt = active(work, step);
  const pin = host.agentPin(session.id);
  if (attempt && (attempt.agentPin ?? null) !== (pin ?? null)) return;
  const agent = pin ? host.agentAttribution(pin)?.agentId : undefined;
  if (pin && !agent) return;
  return {
    session: session.id,
    native: fingerprint([session.provider, session.nativeIdentity]),
    agent,
  };
}

/** Never certify an existing interactive session as blind. Only a host that
 * can attest a fresh context and a sealed first draft can supply that proof. */
export function reviewBlock(host: Host, work: Work, rules?: Rules) {
  for (const step of work.steps) {
    if (step.blindDraftId && step.reviewMode !== "blind") return "unexpected_blind_draft";
    if (!step.reviewMode || step.reviewMode === "self") continue;
    const authors = rules?.inputs(work, step);
    const selector = rules?.selectsOriginal?.(work,step);
    if ((!step.requireInputReview && !selector) || !authors?.length) return "review_inputs_required";
    const reviewer = identity(host, work, step);
    if (!reviewer) return "review_identity_unavailable";
    for (const edge of authors) {
      const author = identity(host, work, stepOf(work, edge.stepId));
      if (!author || author.session === reviewer.session || author.native === reviewer.native ||
          (author.agent && author.agent === reviewer.agent)) return "independent_reviewer_required";
    }
    if (step.reviewMode === "blind" && !blindDraftPort(host)?.open(work, step))
      return "blind_isolation_unproven";
  }
}

export function requireBoundary(host: Host, work: Work, rules?: Rules) {
  requireThat(projectCurrent(host, work.roomId, work.project), "project_binding_changed", 409);
  const reason = reviewBlock(host, work, rules);
  if (reason) requireThat(false, reason, 422);
}

function reviewRank(mode?: Step["reviewMode"]): number {
  return mode === "blind" ? 2 : mode === "independent" ? 1 : 0;
}

function rulesFor(host: Host, work?: Work): Rules | undefined {
  if (!work?.rule) return undefined;
  const rules = host.service<Rules>(work.rule.module);
  return rules?.versions.includes(work.rule.version) ? rules : undefined;
}

function outputKey(stepId: string, item: string): string {
  return JSON.stringify([stepId, item]);
}

function reviewedOutputs(work: Work, rules: Rules | undefined, minRank: number): Set<string> {
  const covered = new Set<string>();
  for (const step of work.steps) {
    if (reviewRank(step.reviewMode) < minRank) continue;
    for (const edge of rules?.inputs(work, step) ?? []) {
      covered.add(outputKey(edge.stepId, edge.item));
    }
  }
  return covered;
}

type ActorIdentity = {
  session: string;
  native?: string;
  agent?: string;
};

type IdentityPool = {
  sessions: Set<string>;
  natives: Set<string>;
  agents: Set<string>;
};

/** Crash-safe identity extractor for Rule B3 that tolerates minimal mock hosts
 * and sessions that already left the room. */
function actorIdentity(host: Host, sessionId: string, attemptAgentPin?: string): ActorIdentity {
  const session = host.bus?.sessions?.get(sessionId);
  const native = session?.nativeIdentity ? fingerprint([session.provider, session.nativeIdentity]) : undefined;
  const pin = attemptAgentPin ?? (typeof host.agentPin === "function" ? host.agentPin(sessionId) : undefined);
  const agent = pin && typeof host.agentAttribution === "function" ? host.agentAttribution(pin)?.agentId : undefined;
  return { session: sessionId, native, agent };
}

function stepIdentity(host: Host, work: Work, step: Step): ActorIdentity {
  return actorIdentity(host, step.assignee.sessionId, active(work, step)?.agentPin);
}

function addIdentity(pool: IdentityPool, id: ActorIdentity) {
  pool.sessions.add(id.session);
  if (id.native) pool.natives.add(id.native);
  if (id.agent) pool.agents.add(id.agent);
}

function overlapsIdentity(pool: IdentityPool, id: ActorIdentity): boolean {
  return (
    pool.sessions.has(id.session) ||
    (id.native !== undefined && pool.natives.has(id.native)) ||
    (id.agent !== undefined && pool.agents.has(id.agent))
  );
}

export function bindReviews(host: Host, tx: UnitOfWork, work: Work, previous?: Work) {
  for (const old of previous?.steps ?? []) {
    const oldRank = reviewRank(old.reviewMode);
    if (oldRank < 1) continue;
    const next = work.steps.find((s) => s.id === old.id);
    // Clause A: Removing, renaming, or downgrading a prior independent/blind review step
    // cannot cancel an independence requirement.
    requireThat(next !== undefined && reviewRank(next.reviewMode) >= oldRank, "review_downgrade", 422);
  }
  if (previous) {
    const prevRule = rulesFor(host, previous);
    const nextRule = rulesFor(host, work);
    const nextSteps = new Map(work.steps.map((s) => [s.id, s]));
    for (const rank of [1, 2] as const) {
      if (!previous.steps.some((s) => reviewRank(s.reviewMode) >= rank)) continue;
      const prevCovered = reviewedOutputs(previous, prevRule, rank);
      const nextCovered = reviewedOutputs(work, nextRule, rank);
      const prevNotCovered = new Set<string>();
      for (const s of previous.steps) {
        for (const item of s.produces) {
          const key = outputKey(s.id, outputName(item));
          if (!prevCovered.has(key)) prevNotCovered.add(key);
        }
      }
      // Rule B1: Every previously directly-reviewed edge whose producer step still exists
      // and still produces that output must remain directly covered at >= rank.
      for (const s of previous.steps) {
        if (reviewRank(s.reviewMode) < rank) continue;
        for (const edge of prevRule?.inputs(previous, s) ?? []) {
          const producer = nextSteps.get(edge.stepId);
          if (!producer || !producer.produces.some((item) => outputName(item) === edge.item)) continue;
          requireThat(nextCovered.has(outputKey(edge.stepId, edge.item)), "review_downgrade", 422);
        }
      }
      // Rule B2 (Universal Zero-Exemption Output Closure): Once a work carries independent/blind
      // review at rank, EVERY output of EVERY step in `work` — with zero exemption for newly added
      // or promoted `reviewMode >= rank` steps — must either be directly covered at >= rank OR have
      // already existed as a non-covered output in `previous`.
      for (const s of work.steps) {
        for (const item of s.produces) {
          const key = outputKey(s.id, outputName(item));
          requireThat(nextCovered.has(key) || prevNotCovered.has(key), "review_downgrade", 422);
        }
      }
      // Rule B3 (Multi-Revision Anti-Author-Capture): Collect all non-review producer identities
      // whose outputs were reviewed at >= rank across `previous`, `previous.history`, and their
      // historical attempts; no step with `reviewRank >= rank` in `work` may be assigned to any
      // overlapping session, native identity, or attributed agent.
      const reviewedProducerStepIds = new Set<string>();
      const authorPool: IdentityPool = { sessions: new Set(), natives: new Set(), agents: new Set() };
      const collectRevisionAuthors = (revWork: Work, covered: Set<string>) => {
        for (const s of revWork.steps) {
          if (reviewRank(s.reviewMode) >= rank) continue;
          if (!s.produces.some((item) => covered.has(outputKey(s.id, outputName(item))))) continue;
          reviewedProducerStepIds.add(s.id);
          addIdentity(authorPool, stepIdentity(host, revWork, s));
          const livePin = typeof host.agentPin === "function" ? host.agentPin(s.assignee.sessionId) : undefined;
          if (livePin) addIdentity(authorPool, actorIdentity(host, s.assignee.sessionId, livePin));
        }
      };
      collectRevisionAuthors(previous, prevCovered);
      for (const h of previous.history ?? []) {
        const histWork: Work = { ...previous, steps: h.steps, rule: h.rule };
        const histRule = rulesFor(host, histWork);
        collectRevisionAuthors(histWork, reviewedOutputs(histWork, histRule, rank));
      }
      for (const a of previous.attempts ?? []) {
        if (!reviewedProducerStepIds.has(a.stepId)) continue;
        addIdentity(authorPool, actorIdentity(host, a.assignee.sessionId, a.agentPin));
      }
      for (const r of work.steps) {
        if (reviewRank(r.reviewMode) < rank) continue;
        const revId = stepIdentity(host, work, r);
        requireThat(!overlapsIdentity(authorPool, revId), "review_downgrade", 422);
        const livePin = typeof host.agentPin === "function" ? host.agentPin(r.assignee.sessionId) : undefined;
        if (livePin) {
          requireThat(!overlapsIdentity(authorPool, actorIdentity(host, r.assignee.sessionId, livePin)), "review_downgrade", 422);
        }
      }
    }
  }
  for (const step of work.steps) {
    if (step.reviewMode !== "blind") continue;
    const old = previous?.steps.find((s) => s.id === step.id);
    requireThat(
      !previous?.attempts.length || (old?.reviewMode === "blind" && old.blindDraftId === step.blindDraftId),
      "blind_must_precede_execution",
    );
    const blind = blindDraftPort(host);
    requireThat(blind, "blind_isolation_unproven");
    blind.bind(tx, work, step);
  }
}
