import type { AsideCitation, HandoffOriginalIndexEntry } from "./workbench-dto.js";

export type WorkbenchStepRole = "impl" | "review" | "step";

export type GroupedHandoffOriginal = {
  /** Authoritative primary entry (preferring `work_output` over `work_input` when merged). */
  primary: HandoffOriginalIndexEntry;
  /** Distinct authorized step roles referencing this exact immutable original. */
  roles: WorkbenchStepRole[];
  /** Distinct step IDs referencing this exact immutable original. */
  stepIds: string[];
  /** Original indices in the input list for traceability. */
  sourceIndices: number[];
};

export type GroupedAsideCitation =
  | Extract<AsideCitation, { kind: "message" }>
  | (Extract<AsideCitation, { kind: "work_input" | "work_output" }> & {
      mergedRoles: Array<{ stepId: string; kind: "work_output" | "work_input"; role: WorkbenchStepRole }>;
    });

const WELL_KNOWN_DELIVERABLES: Record<string, [string, string]> = {
  review_verdict: ["Review verdict", "复核结论"],
  review_summary: ["Review summary", "复核摘要"],
  review_report: ["Review report", "复核报告"],
  review_notes: ["Review notes", "复核说明"],
  review: ["Review", "复核意见"],
  result: ["Result", "交付结果"],
  results: ["Results", "交付结果"],
  diff: ["Code diff", "代码差异"],
  patch: ["Code patch", "代码补丁"],
  tests: ["Test results", "测试结果"],
  test: ["Test report", "测试报告"],
  test_report: ["Test report", "测试报告"],
  test_results: ["Test results", "测试结果"],
  code: ["Code deliverable", "代码产物"],
  changes: ["Code changes", "变更说明"],
  report: ["Report", "报告"],
  summary: ["Summary", "摘要"],
  notes: ["Notes", "说明记录"],
  plan: ["Plan", "执行方案"],
  audit: ["Audit report", "审阅报告"],
  evidence: ["Evidence", "验证证据"],
  verification: ["Verification", "核验记录"],
  checklist: ["Checklist", "核对清单"],
  spec: ["Specification", "规格说明"],
  log: ["Execution log", "执行日志"],
  output: ["Deliverable", "交付产物"],
  analysis: ["Analysis", "分析说明"],
  draft: ["Draft", "草稿"],
};

const EXT_SUFFIX_RE = /^([a-z0-9][a-z0-9_-]*)_(md|txt|json|csv|tsv|ts|tsx|js|jsx|py|html|pdf|diff|patch|ya?ml)$/i;
const STORAGE_REF_PREFIX_RE = /^(?:output|input|workfile|artifact):[A-Za-z0-9_-]+(?:\/|:)/i;
const INTERNAL_WT_BRANCH_RE = /^(?:refs\/heads\/)?(?:keelbay\/)?wt-(?:[a-f0-9]{6,20}(?:-|$))?/i;
const RAW_WT_ID_RE = /^wt_[a-f0-9]{6,20}$/i;

/**
 * Formats an internal deliverable/item key into a human-readable filename or label
 * while preserving real filenames with extensions (e.g. `calc-order.ts`, `evidence-order.md`) verbatim.
 */
export function humanizeDeliverableName(raw: string, zh = false): string {
  const trimmed = raw.trim().replace(STORAGE_REF_PREFIX_RE, "");
  if (!trimmed) return zh ? "交付产物" : "Deliverable";
  // Real filenames containing a dot (e.g. `calc-order.ts`, `evidence.md`, `report.v2.pdf`) stay verbatim.
  if (trimmed.includes(".")) return trimmed;
  const lower = trimmed.toLowerCase();
  const known = WELL_KNOWN_DELIVERABLES[lower];
  if (known) return zh ? known[1] : known[0];
  const extMatch = EXT_SUFFIX_RE.exec(trimmed);
  if (extMatch) {
    const stem = extMatch[1]!.replaceAll("_", "-");
    const ext = extMatch[2]!.toLowerCase();
    return `${stem}.${ext}`;
  }
  if (trimmed.includes("_")) {
    const words = trimmed.split(/_+/).filter(Boolean);
    if (words.length) {
      const joined = words.join(" ");
      return joined.charAt(0).toUpperCase() + joined.slice(1);
    }
  }
  return trimmed;
}

/**
 * Formats a managed Git worktree branch into a calm, readable label (`dag-ui`):
 * prefers bound `stepTitle`, otherwise strips noisy `keelbay/wt-<hex>-` prefixes and
 * never leaks opaque `wt_<hex>` handles in ordinary visible UI.
 */
export function humanizeWorktreeLabel(
  branch: string,
  opts: { stepTitle?: string; workTitle?: string; zh?: boolean } = {},
): string {
  const zh = Boolean(opts.zh);
  const step = opts.stepTitle?.trim();
  if (step && !RAW_WT_ID_RE.test(step) && !INTERNAL_WT_BRANCH_RE.test(step)) {
    return step;
  }
  const cleanBranch = branch.trim().replace(/^refs\/heads\//i, "");
  const stripped = cleanBranch.replace(INTERNAL_WT_BRANCH_RE, "").trim();
  if (stripped && !RAW_WT_ID_RE.test(stripped)) {
    return stripped.replace(/^[-_/]+|[-_/]+$/g, "") || (zh ? "隔离分支" : "Isolated branch");
  }
  const work = opts.workTitle?.trim();
  if (work) return work;
  if (cleanBranch && !RAW_WT_ID_RE.test(cleanBranch) && !INTERNAL_WT_BRANCH_RE.test(cleanBranch)) {
    return cleanBranch;
  }
  return zh ? "隔离分支" : "Isolated branch";
}

/**
 * Formats a storage/resource reference (`output:<uuid>/calc.ts`, `msg_<uuid>`) into a human label
 * without exposing raw UUID storage handles in ordinary UI (`BT-UX-01`).
 */
export function humanizeResourceRef(ref: string, zh = false): string {
  const trimmed = ref.trim();
  if (!trimmed) return zh ? "关联原件" : "Linked original";
  const outputMatch = /^(?:output|input):[^/]+\/(.+)$/i.exec(trimmed);
  if (outputMatch?.[1]) {
    return humanizeDeliverableName(outputMatch[1], zh);
  }
  if (/^(?:msg_|message:|grant:|handoff:|release:|workfile:)/i.test(trimmed)) {
    return zh ? "关联原件" : "Linked original";
  }
  return humanizeDeliverableName(trimmed, zh);
}

export function inferStepRole(
  entry: {
    stepRole?: WorkbenchStepRole;
    stepId?: string;
    sourceKind?: string;
    kind?: string;
  },
  stepRoleLookup?: ReadonlyMap<string, WorkbenchStepRole>,
): WorkbenchStepRole {
  if (entry.stepRole) return entry.stepRole;
  if (entry.stepId) {
    const looked = stepRoleLookup?.get(entry.stepId);
    if (looked) return looked;
    if (/(review|audit|verify|check|inspect)/i.test(entry.stepId)) return "review";
    if (/(impl|build|author|write|code|fix|patch|deliver|work)/i.test(entry.stepId)) return "impl";
  }
  if (entry.sourceKind === "work_output" || entry.kind === "work_output") return "impl";
  if (entry.sourceKind === "work_input" || entry.kind === "work_input") return "review";
  return "step";
}

function roleOrder(role: WorkbenchStepRole): number {
  return role === "impl" ? 0 : role === "review" ? 1 : 2;
}

function addUniqueRole(list: WorkbenchStepRole[], role: WorkbenchStepRole) {
  if (!list.includes(role)) {
    list.push(role);
    list.sort((a, b) => roleOrder(a) - roleOrder(b));
  }
}

function handoffOriginalGroupKey(entry: HandoffOriginalIndexEntry): string {
  // Strictly bind immutable ref + content hash + workId + permission/approval boundary:
  // different versions (`hash`), different refs, different works, or different pending-approval boundaries NEVER merge.
  if (entry.sourceKind === "pending_attachment") {
    const args = entry.openArgs as { stepId?: string; reviewedInputDigest?: string };
    return `pending::${entry.workId ?? ""}::${args.stepId ?? entry.stepId ?? ""}::${args.reviewedInputDigest ?? ""}::${entry.ref}::${entry.hash}`;
  }
  if (entry.sourceKind === "required_resource") {
    return `resource::${entry.workId ?? ""}::${entry.ref}::${entry.hash}`;
  }
  return `work::${entry.workId ?? ""}::${entry.ref}::${entry.hash}`;
}

/**
 * Deduplicates `HandoffBrief.requiredOriginals` strictly by `(workId, ref, hash, permissionBoundary)`
 * while combining authorized step roles (`impl` / `review`) on a single row (`ux-check`).
 * Never merges entries that differ in `hash` (version), `ref`, `workId`, or permission boundary.
 */
export function groupHandoffOriginals(
  entries: readonly HandoffOriginalIndexEntry[],
  stepRoleLookup?: ReadonlyMap<string, WorkbenchStepRole>,
): GroupedHandoffOriginal[] {
  const byKey = new Map<string, GroupedHandoffOriginal>();
  const ordered: GroupedHandoffOriginal[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const key = handoffOriginalGroupKey(entry);
    const entryRoles: WorkbenchStepRole[] =
      entry.stepRoles && entry.stepRoles.length > 0
        ? [...entry.stepRoles]
        : [inferStepRole(entry, stepRoleLookup)];
    const existing = byKey.get(key);
    if (!existing) {
      const roles: WorkbenchStepRole[] = [];
      for (const r of entryRoles) addUniqueRole(roles, r);
      const group: GroupedHandoffOriginal = {
        primary: entry,
        roles,
        stepIds: entry.stepId ? [entry.stepId] : [],
        sourceIndices: [i],
      };
      byKey.set(key, group);
      ordered.push(group);
    } else {
      // Prefer `work_output` as the primary open coordinate when both producer output and reviewer input share the exact immutable ref+hash.
      if (existing.primary.sourceKind !== "work_output" && entry.sourceKind === "work_output") {
        existing.primary = entry;
      }
      for (const r of entryRoles) addUniqueRole(existing.roles, r);
      if (entry.stepId && !existing.stepIds.includes(entry.stepId)) {
        existing.stepIds.push(entry.stepId);
      }
      existing.sourceIndices.push(i);
    }
  }
  return ordered;
}

/**
 * Deduplicates `AsideResponse.citations` strictly by immutable coordinate:
 * - messages by `(messageId, revision)`
 * - work originals by `(workId, ref, contentHash)`
 * combining authorized source roles (`impl` / `review`) into a single card with one open button (`ux-check`).
 */
export function groupAsideCitations(
  citations: readonly AsideCitation[],
  stepRoleLookup?: ReadonlyMap<string, WorkbenchStepRole>,
): GroupedAsideCitation[] {
  const byKey = new Map<string, GroupedAsideCitation>();
  const ordered: GroupedAsideCitation[] = [];

  for (const c of citations) {
    if (c.kind === "message") {
      const key = `msg::${c.messageId}@${c.revision}`;
      if (byKey.has(key)) continue;
      byKey.set(key, c);
      ordered.push(c);
      continue;
    }

    const key = `work::${c.workId}::${c.ref}::${c.contentHash}`;
    const incomingRoles =
      c.roles && c.roles.length > 0
        ? c.roles.map((r) => ({ ...r }))
        : [{ stepId: c.stepId, kind: c.kind, role: inferStepRole(c, stepRoleLookup) }];

    const existing = byKey.get(key);
    if (!existing || existing.kind === "message") {
      const mergedRoles: Array<{ stepId: string; kind: "work_output" | "work_input"; role: WorkbenchStepRole }> = [];
      for (const r of incomingRoles) {
        if (!mergedRoles.some((x) => x.stepId === r.stepId && x.kind === r.kind)) {
          mergedRoles.push(r);
        }
      }
      mergedRoles.sort((a, b) => roleOrder(a.role) - roleOrder(b.role));
      const grouped: GroupedAsideCitation = { ...c, mergedRoles };
      byKey.set(key, grouped);
      ordered.push(grouped);
    } else {
      for (const r of incomingRoles) {
        if (!existing.mergedRoles.some((x) => x.stepId === r.stepId && x.kind === r.kind)) {
          existing.mergedRoles.push(r);
        }
      }
      existing.mergedRoles.sort((a, b) => roleOrder(a.role) - roleOrder(b.role));
      if (existing.kind !== "work_output" && c.kind === "work_output") {
        existing.kind = c.kind;
        existing.stepId = c.stepId;
        existing.attemptId = c.attemptId;
        existing.openArgs = c.openArgs;
      }
      if (!existing.excerpt && c.excerpt) existing.excerpt = c.excerpt;
      if (c.relevanceScore > existing.relevanceScore) existing.relevanceScore = c.relevanceScore;
    }
  }
  return ordered;
}
