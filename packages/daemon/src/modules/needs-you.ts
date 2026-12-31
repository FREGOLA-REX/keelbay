export type NeedsYouKind = "decide" | "answer" | "reply" | "failed" | "new";

export type NeedsYouConversation = {
  id: string;
  title: string;
  project?: string;
  archived?: boolean;
  unread?: boolean;
  updated?: number;
};

export type NeedsYouProposal = {
  id: string;
  assetId: string;
  kind: string;
  topic: string;
  standing: string;
  created: number;
  projects?: readonly string[];
  roomId?: string;
};

export type NeedsYouQuestion = {
  conversation: string;
  workId: string;
  questionId: string;
  text: string;
  asked: number;
};

export type NeedsYouWork = {
  conversation: string;
  workId: string;
  goal: string;
  state: string;
  updated: number;
};

export type NeedsYouFailure = {
  conversation: string;
  id: string;
  label: string;
  outcome: string;
  at: number;
};

export type NeedsYouItem = {
  kind: NeedsYouKind;
  id: string;
  at: number;
  title: string;
  conversation?: string;
  project?: string;
  projects?: readonly string[];
  ref?: string;
};

export type NeedsYouInput = {
  conversations: readonly NeedsYouConversation[];
  proposals: readonly NeedsYouProposal[];
  questions: readonly NeedsYouQuestion[];
  work: readonly NeedsYouWork[];
  failures: readonly NeedsYouFailure[];
};

export type NeedsYouResult = {
  counts: Record<NeedsYouKind, number>;
  total: number;
  byProject: Record<string, number>;
  items: NeedsYouItem[];
};

const WORK_NEEDS_REPLY_STATES = new Set([
  "needs_you",
  "awaiting_answer",
  "awaiting_release",
  "awaiting_acceptance",
]);

const FAILURE_OUTCOMES = new Set(["failed", "timed_out", "authentication_required"]);

/**
 * Stateless pure 5-category attention derivation (ported from RAQS `studio/src/shared/needs-you.ts`).
 * Computes `decide`, `answer`, `reply`, `failed`, and `new` from one canonical state pass without
 * persisting any shadow inbox or double-counting conversations that already have higher-priority items.
 */
export function needsYouOf(input: NeedsYouInput): NeedsYouResult {
  const convById = new Map(input.conversations.map((c) => [c.id, c]));
  const activeConvs = new Set(input.conversations.filter((c) => !c.archived).map((c) => c.id));
  const coveredConvs = new Set<string>();
  const items: NeedsYouItem[] = [];

  for (const p of input.proposals) {
    if (p.standing !== "waiting") continue;
    const convProject = p.roomId ? convById.get(p.roomId)?.project : undefined;
    const projects = p.projects?.length ? [...p.projects] : convProject ? [convProject] : [];
    items.push({
      kind: "decide",
      id: p.id,
      at: p.created,
      title: `${p.kind}: ${p.topic}`,
      ...(p.roomId ? { conversation: p.roomId } : {}),
      ...(projects.length === 1 ? { project: projects[0] } : {}),
      ...(projects.length ? { projects } : {}),
      ref: p.assetId,
    });
  }

  for (const q of input.questions) {
    const conv = convById.get(q.conversation);
    if (conv?.archived) continue;
    coveredConvs.add(q.conversation);
    items.push({
      kind: "answer",
      id: q.questionId,
      at: q.asked,
      title: q.text,
      conversation: q.conversation,
      ...(conv?.project ? { project: conv.project } : {}),
      ref: q.workId,
    });
  }

  for (const w of input.work) {
    if (!WORK_NEEDS_REPLY_STATES.has(w.state)) continue;
    const conv = convById.get(w.conversation);
    if (conv?.archived) continue;
    coveredConvs.add(w.conversation);
    items.push({
      kind: "reply",
      id: w.workId,
      at: w.updated,
      title: w.goal,
      conversation: w.conversation,
      ...(conv?.project ? { project: conv.project } : {}),
      ref: w.workId,
    });
  }

  for (const f of input.failures) {
    if (!FAILURE_OUTCOMES.has(f.outcome)) continue;
    const conv = convById.get(f.conversation);
    if (conv?.archived) continue;
    coveredConvs.add(f.conversation);
    items.push({
      kind: "failed",
      id: f.id,
      at: f.at,
      title: f.label,
      conversation: f.conversation,
      ...(conv?.project ? { project: conv.project } : {}),
    });
  }

  for (const c of input.conversations) {
    if (!activeConvs.has(c.id) || !c.unread || coveredConvs.has(c.id)) continue;
    items.push({
      kind: "new",
      id: c.id,
      at: c.updated ?? 0,
      title: c.title,
      conversation: c.id,
      ...(c.project ? { project: c.project } : {}),
    });
  }

  const counts: Record<NeedsYouKind, number> = {
    decide: 0,
    answer: 0,
    reply: 0,
    failed: 0,
    new: 0,
  };
  const byProject: Record<string, number> = {};

  for (const item of items) {
    counts[item.kind]++;
    const projects = item.projects?.length ? item.projects : item.project ? [item.project] : [];
    for (const proj of new Set(projects)) {
      byProject[proj] = (byProject[proj] ?? 0) + 1;
    }
  }

  items.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  return {
    counts,
    total: items.length,
    byProject,
    items,
  };
}
