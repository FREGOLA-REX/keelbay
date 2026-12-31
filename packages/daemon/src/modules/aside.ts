import { isUtf8 } from "node:buffer";
import { isStepOutput, type AsideCitation, type AsideResponse, type Message } from "@keelbay/core";
import { z } from "zod";
import type { ReaderConnection } from "../identity.js";
import { id, requireThat, text, type Host, type TurnOrigin } from "./host.js";
import type { Context } from "./context.js";
import { canSearchAttachmentContent } from "./context-tools.js";
import { active, type Evidence, type Work } from "./model.js";
import { createWithdrawnMessageFilter, messagePlainText, openReviewCounts, workOpenArgs } from "./handoff-brief.js";
import { hashOf, originalSize } from "./publications.js";
import type { Publications } from "./publications.js";
import {
  isPromiseLike,
  normalizeHanVariants,
  rankVisibleMaybeAsync,
  thenMap,
  tokenizeText,
  type SearchDocument,
} from "./retrieval.js";
import { localChannels } from "./semantic.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkViews } from "./work-views.js";

export type { AsideCitation, AsideResponse };

export const asideAskSchema = z.strictObject({
  question: text.max(4000),
  roomId: id.optional(),
  workId: id.optional(),
  expectedWorkRevision: z.int().positive().optional(),
  expectedPolicyEpoch: z.int().nonnegative().optional(),
  includeMessagesLimit: z.int().min(1).max(30).optional(),
});

const MAX_ASIDE_ORIGINAL_BYTES = 256 * 1024;

function extractIdentifierTerms(question: string): string[] {
  const out = new Set<string>();
  for (const m of question.toLowerCase().matchAll(/[a-z_][a-z0-9_./-]{2,}/g)) {
    const t = m[0];
    if (t.length >= 3) out.add(t);
    for (const part of t.split(/[._/-]+/)) {
      if (part.length >= 3) out.add(part);
    }
  }
  return [...out];
}

// Only purely grammatical function words (zero domain nouns like "rule"/"规则", v1.1.1-check).
const ASIDE_STOP_TOKENS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "what", "how", "why", "when", "where", "which", "who",
  "does", "did", "are", "was", "were", "has", "have", "can", "should", "would", "could", "about", "into",
  "什么", "怎么", "如何", "为什", "哪些", "多少", "是否", "能否", "请问", "一下", "是非", "是的",
  "是什么", "这个", "那个", "关于", "目前", "现在", "当前",
]);

function extractQueryTerms(question: string): string[] {
  const normalized = normalizeHanVariants(question);
  const terms = new Set<string>();
  const lowered = normalized.toLowerCase();
  for (const m of lowered.matchAll(/[a-z0-9_./-]{2,}/g)) {
    const t = m[0];
    if (t.length >= 2) terms.add(t);
    for (const part of t.split(/[._/-]+/)) {
      if (part.length >= 2) terms.add(part);
    }
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    terms.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2));
    }
  }
  return [...terms];
}

function extractInformativeContentTokens(question: string): string[] {
  const normalized = normalizeHanVariants(question);
  const stripped = normalized.replace(/(?:是什么|怎么处理|怎么做|有哪些|为什么|请问|吗|呢)[？?。!！]*$/gu, "");
  const out = new Set<string>();
  for (const tok of tokenizeText(stripped || normalized, { hanMode: "bigram_or_single", minLatinLen: 2 })) {
    if (ASIDE_STOP_TOKENS.has(tok)) continue;
    if (/^\p{Script=Han}$/u.test(tok)) continue;
    out.add(tok);
  }
  return [...out];
}

function clampExcerpt(raw: string, maxLen = 240): string {
  const clean = raw.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).replace(/\s+\S*$/, "") || clean.slice(0, maxLen - 1)}…`;
}

function extractBestExcerpt(body: string, question: string, maxLen = 240): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  const lines = trimmed
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return "";
  const terms = extractQueryTerms(question);
  const identTerms = new Set(extractIdentifierTerms(question));
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const lower = normalizeHanVariants(lines[i]!).toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) {
        score += identTerms.has(term) ? 5 : term.length >= 4 ? 3 : 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  const picked = [lines[bestIdx]!];
  if (bestIdx + 1 < lines.length && picked[0]!.length < maxLen * 0.6) {
    picked.push(lines[bestIdx + 1]!);
  }
  return clampExcerpt(picked.join(" "), maxLen);
}

type AsideDocValue =
  | { kind: "message"; msg: Message; text: string; parents: string[]; artifactIds?: string[] }
  | {
      kind: "work_input" | "work_output";
      workId: string;
      stepId: string;
      stepRole: "impl" | "review" | "step";
      attemptId: string;
      item: Evidence;
      name: string;
      body: string;
      isFile: boolean;
    };

export class AsideService {
  constructor(
    private readonly host: Host,
    private readonly works: Map<string, Work>,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly publications: Publications,
    private readonly canOpenWorkFile: (actor: string, work: Work, attempt: NonNullable<ReturnType<typeof active>>, item: Evidence) => boolean,
  ) {}

  private readBoundedOriginalText(item: Evidence): string {
    if (originalSize(item) > MAX_ASIDE_ORIGINAL_BYTES) return item.text ?? "";
    try {
      const buf = this.publications.bytes(item);
      if (buf.byteLength <= MAX_ASIDE_ORIGINAL_BYTES && isUtf8(buf)) {
        const textBody = buf.toString("utf8").trim();
        if (textBody) return textBody;
      }
    } catch {
      // Binary or unavailable publication degrades gracefully to inline caption/name.
    }
    return item.text ?? "";
  }

  private readBoundedArtifactText(artifactId: string): { name: string; text: string } | undefined {
    const file = this.host.bus.artifacts.get(artifactId);
    if (!file || file.byteSize > MAX_ASIDE_ORIGINAL_BYTES || !this.host.artifactBytes) return undefined;
    try {
      const buf = this.host.artifactBytes(file);
      if (buf.byteLength <= MAX_ASIDE_ORIGINAL_BYTES && isUtf8(buf)) {
        const textBody = buf.toString("utf8").trim();
        if (textBody) return { name: file.originalName, text: textBody };
      }
    } catch {
      // Unreadable or binary artifact degrades cleanly.
    }
    return undefined;
  }

  private indexWorkOriginals(
    actor: string,
    w: Work,
    docs: SearchDocument<AsideDocValue>[],
    seenDocKeys: Set<string>,
    countOmitted: boolean,
    allowAttachmentContent = false,
  ): { omitted: number; stepsView: NonNullable<AsideResponse["workState"]>["steps"] } {
    const derived = this.views.deriveForWork(w);
    const stepsView: NonNullable<AsideResponse["workState"]>["steps"] = [];
    let omitted = 0;
    for (const s of derived.steps) {
      const a = s.attempt;
      const canSeeStep =
        actor === "user" || this.access.owns(actor, w) || (a ? this.access.canReadAttempt(actor, w, a) : false);
      if (!canSeeStep) {
        if (countOmitted) omitted += 1;
        continue;
      }
      const reviewCounts = openReviewCounts(a);
      stepsView.push({
        stepId: s.step.id,
        title: s.step.title,
        status: s.status,
        assigneeSessionId: s.step.assignee.sessionId,
        ...(s.blocker ? { blocker: s.blocker.code } : {}),
        openChangeRequests: reviewCounts.openChangeRequests,
        overruledChangeRequests: reviewCounts.overruledChangeRequests,
        hasReviewGap: reviewCounts.hasReviewGap,
      });
      const stepRole: "impl" | "review" =
        s.step.requireInputReview || /(review|audit|verify)/i.test(s.step.id) ? "review" : "impl";
      if (a) {
        for (const inp of a.inputs) {
          const fileBacked = Boolean(inp.file);
          const readable =
            (!fileBacked || (allowAttachmentContent && this.canOpenWorkFile(actor, w, a, inp))) &&
            this.publications.available(inp) &&
            (actor === "user" || this.host.allowedParents(actor, inp.resources ?? [], w.roomId));
          if (!readable) {
            if (countOmitted) omitted += 1;
            continue;
          }
          const key = `input:${w.workId}:${a.id}:${inp.ref}`;
          if (seenDocKeys.has(key)) continue;
          const name = inp.file?.name ?? inp.name;
          const body = fileBacked && allowAttachmentContent ? this.readBoundedOriginalText(inp) : inp.text ?? "";
          const searchable = [name, inp.text ?? "", body].filter(Boolean).join("\n").trim();
          if (!searchable) continue;
          seenDocKeys.add(key);
          docs.push({
            key,
            title: name,
            text: searchable,
            value: {
              kind: "work_input",
              workId: w.workId,
              stepId: s.step.id,
              stepRole,
              attemptId: a.id,
              item: inp,
              name,
              body,
              isFile: Boolean(inp.file),
            },
          });
        }
      }
      if (a?.items) {
        for (const item of a.items) {
          const fileBacked = Boolean(item.file);
          if (
            (!fileBacked || (allowAttachmentContent && this.canOpenWorkFile(actor, w, a, item))) &&
            this.access.canReadOutputItem(actor, w, a, item) &&
            this.publications.available(item) &&
            (actor === "user" || this.host.allowedParents(actor, item.resources ?? [], w.roomId))
          ) {
            const key = `output:${w.workId}:${a.id}:${item.ref}`;
            if (seenDocKeys.has(key)) continue;
            const name = item.file?.name ?? item.name;
            const body = fileBacked && allowAttachmentContent ? this.readBoundedOriginalText(item) : item.text ?? "";
            const searchable = [name, item.text ?? "", body].filter(Boolean).join("\n").trim();
            if (!searchable) continue;
            seenDocKeys.add(key);
            docs.push({
              key,
              title: name,
              text: searchable,
              value: {
                kind: "work_output",
                workId: w.workId,
                stepId: s.step.id,
                stepRole,
                attemptId: a.id,
                item,
                name,
                body,
                isFile: Boolean(item.file),
              },
            });
          } else if (countOmitted) {
            omitted += 1;
          }
        }
      }
    }
    return { omitted, stepsView };
  }

  ask(
    actor: string,
    input: z.output<typeof asideAskSchema>,
    origin?: TurnOrigin,
    reader?: ReaderConnection,
  ): AsideResponse | Promise<AsideResponse> {
    const prepared = this.host.withinRead(() => {
      const epochBefore = this.host.store.provenance.epoch;
      const observedAt = new Date().toISOString();
      const driftReasons: string[] = [];

      let work: Work | undefined;
      if (input.workId) {
        const w = this.works.get(input.workId);
        requireThat(w && this.access.canReadWork(actor, w), "unavailable", 404);
        work = w;
      }

      const roomId = input.roomId ?? work?.roomId;
      if (work && input.roomId) {
        requireThat(work.roomId === input.roomId, "room_mismatch", 422);
      }
      let isRoomMember = actor === "user";
      let canReadRoomHistory = actor === "user";
      if (roomId) {
        const conv = this.host.bus.conversations.get(roomId);
        requireThat(conv, "unavailable", 404);
        if (actor !== "user") {
          const mem = this.host.member(roomId, actor);
          isRoomMember = Boolean(mem);
          canReadRoomHistory = Boolean(mem && mem.historyScope !== "none");
          const context = this.host.service<Context>("context");
          const hasContextScope = Boolean(context?.scopes(actor, { roomId }).some((s) => s.source === roomId));
          requireThat(isRoomMember || hasContextScope, "purpose_denied", 403);
        }
      }

      if (input.expectedWorkRevision !== undefined && work && work.revision !== input.expectedWorkRevision) {
        driftReasons.push("work_revision_changed");
      }
      if (input.expectedPolicyEpoch !== undefined && epochBefore !== input.expectedPolicyEpoch) {
        driftReasons.push("policy_epoch_changed");
      }

      const limit = input.includeMessagesLimit ?? 12;
      const docs: SearchDocument<AsideDocValue>[] = [];
      const seenDocKeys = new Set<string>();
      let omittedUnauthorizedCount = 0;

      // 1. Authorized recent messages in scope (strictly filtered by single-authority `canReadMessage` + `allowedParents` + withdrawn-memory filter).
      const allowAttachmentContent = canSearchAttachmentContent(this.host, actor, origin, reader);
      const roomScopeSet = new Set<string>(roomId ? [roomId] : []);
      const workProjSet = new Set<string>(work?.project?.id ? [work.project.id] : []);
      const withdrawnFilter = createWithdrawnMessageFilter(this.host, actor, roomScopeSet, workProjSet);
      if (roomId) {
        const recentRoomMessages = this.host.bus.messagePage(roomId, 60).messages;
        for (const msg of recentRoomMessages) {
          // supply-check & ux-check: Never surface internal Work dispatch packets
          // (containing agent tool instructions) into user/agent Ask aside retrieval or citations.
          if (msg.dispatch) continue;
          const msgParents = this.host.messageOrigins(msg);
          const allowed =
            actor === "user"
              ? true
              : this.host.canReadMessage(actor, msg) &&
                this.host.allowedParents(actor, msgParents, roomId);
          if (!allowed) {
            // Non-room-member callers or members with historyScope="none" must not learn room-wide counts (ui-check / v1.1.1-check).
            if (canReadRoomHistory) omittedUnauthorizedCount += 1;
            continue;
          }
          const attachmentSnippets: string[] = [];
          const includedArtifactIds: string[] = [];
          const docParents = new Set<string>(msgParents);
          if (allowAttachmentContent) {
            for (const part of msg.parts) {
              if (part.kind === "artifact_ref" && part.artifactId) {
                const attParents = this.host.artifactAccess(actor, part.artifactId, roomId);
                if (attParents === undefined) continue;
                if (actor !== "user" && !this.host.allowedParents(actor, attParents, roomId)) continue;
                const att = this.readBoundedArtifactText(part.artifactId);
                if (att) {
                  attachmentSnippets.push(`${att.name}\n${att.text}`);
                  includedArtifactIds.push(part.artifactId);
                  for (const p of attParents) docParents.add(p);
                }
              }
            }
          }
          const plain = messagePlainText(msg);
          const body = [plain, ...attachmentSnippets].filter(Boolean).join("\n").trim();
          if (!body) continue;
          if (withdrawnFilter.isWithdrawn(msg, body, [...docParents])) continue;
          const key = `message:${msg.id}@${msg.revision}`;
          seenDocKeys.add(key);
          // W9-DEFECT-05: Record ONLY authorized, actually-included attachment IDs so unauthorized
          // attachments skipped above do not cause async ranking to drop authorized message text.
          docs.push({
            key,
            text: body,
            value: {
              kind: "message",
              msg,
              text: body,
              parents: [...docParents],
              ...(includedArtifactIds.length ? { artifactIds: includedArtifactIds } : {}),
            },
          });
        }
      }

      // 2. Authorized work snapshot, bound inputs, & outputs (strictly filtered by live read authority).
      let workState: AsideResponse["workState"];
      if (work) {
        const audience = this.views.audienceProgress(actor, work);
        const indexed = this.indexWorkOriginals(actor, work, docs, seenDocKeys, true, allowAttachmentContent);
        omittedUnauthorizedCount += indexed.omitted;
        // Detect unavailable bound inputs strictly on steps visible to this caller (ARCH-B2-02).
        for (const st of work.steps) {
          const cur = active(work, st);
          if (!cur) continue;
          const canSeeStep =
            actor === "user" || this.access.owns(actor, work) || this.access.canReadAttempt(actor, work, cur);
          if (!canSeeStep) continue;
          for (const inp of cur.inputs) {
            if (
              !this.publications.available(inp) ||
              (actor !== "user" && !this.host.allowedParents(actor, inp.resources ?? [], work.roomId))
            ) {
              driftReasons.push("unavailable_input_detected");
            }
          }
        }
        workState = {
          workId: work.workId,
          revision: work.revision,
          control: work.control,
          objective: work.objective,
          state: audience.state,
          steps: indexed.stepsView,
        };
      } else if (roomId) {
        // ux-check: When asking at room scope (e.g., opening the Aside tab directly without clicking a specific work's
        // "Ask aside" button), also index authorized active/recent room works' bound original files so questions about
        // deliverables like `calc.ts` / `fee.ts` ground directly in the original file body with zero leakage.
        const roomWorks = [...this.works.values()]
          .filter((w) => w.roomId === roomId && w.control !== "cancelled" && this.access.canReadWork(actor, w))
          .sort((a, b) => (b.log.at(-1)?.at ?? "").localeCompare(a.log.at(-1)?.at ?? ""))
          .slice(0, 12);
        for (const rw of roomWorks) {
          this.indexWorkOriginals(actor, rw, docs, seenDocKeys, false, allowAttachmentContent);
        }
      }

      return {
        epochBefore,
        observedAt,
        driftReasons,
        work,
        roomId,
        isRoomMember,
        canReadRoomHistory,
        limit,
        docs,
        omittedUnauthorizedCount,
        workState,
        channels: localChannels(this.host),
      };
    });

    const {
      epochBefore,
      observedAt,
      driftReasons,
      work,
      roomId,
      isRoomMember,
      canReadRoomHistory,
      limit,
      docs,
      omittedUnauthorizedCount,
      workState,
      channels,
    } = prepared;

    // 3. Reuse Keelbay's authoritative CJK-bigram + Traditional/Simplified variant-folded + hybrid semantic engine
    //    (`rankVisibleMaybeAsync`, dag-ui), wired to `localChannels(this.host)` & `this.host.retrievalIndex()`.
    const rankOrP = docs.length
      ? rankVisibleMaybeAsync(docs, input.question, channels, { index: this.host.retrievalIndex() })
      : { engine: "empty", incomplete: false, hits: [], semantic: undefined };
    const wasAsync = isPromiseLike(rankOrP);

    return thenMap(rankOrP, ({ hits: rawRanked, semantic }) => this.host.withinRead(() => {
      // v1.1.1-check & v1.1.1-check: Re-verify top-level room/work authority and EVERY doc inside
      // the post-await `withinRead` block BEFORE rawRanked, filename/ident boosts, sibling merges,
      // and `workState` / `roomMessageVersion` assembly so async revocation leaks zero bytes or state.
      const liveMember = roomId && actor !== "user" ? this.host.member(roomId, actor) : undefined;
      const liveIsRoomMember = actor === "user" ? isRoomMember : Boolean(liveMember);
      const liveCanReadRoomHistory =
        actor === "user" ? canReadRoomHistory : Boolean(liveMember && liveMember.historyScope !== "none");
      // W9-DEFECT-05: Re-verify top-level room admission (`isRoomMember || hasContextScope`) after async rank!
      let liveHasRoomAdmission = actor === "user" || !roomId || liveIsRoomMember;
      if (wasAsync && roomId && actor !== "user" && !liveIsRoomMember) {
        const liveContext = this.host.service<Context>("context");
        liveHasRoomAdmission = Boolean(liveContext?.scopes(actor, { roomId }).some((s) => s.source === roomId));
      }
      if (wasAsync && roomId && actor !== "user" && !liveHasRoomAdmission) {
        driftReasons.push("room_access_revoked");
      }
      const liveRoomSet = new Set<string>(roomId ? [roomId] : []);
      const liveProjSet = new Set<string>(work?.project?.id ? [work.project.id] : []);
      const liveWithdrawn = wasAsync
        ? createWithdrawnMessageFilter(this.host, actor, liveRoomSet, liveProjSet)
        : undefined;

      const isLiveDocAuthorized = (v: AsideDocValue): boolean => {
        if (!wasAsync) return true;
        if (actor !== "user") {
          if (roomId && !liveHasRoomAdmission) return false;
          const session = this.host.bus.sessions.get(actor);
          if (!session || session.archivedAt || !session.communicationEnabled) return false;
        }
        if (v.kind === "message") {
          const liveMsg = this.host.sourceMessage(v.msg.id);
          if (!liveMsg || liveMsg.revision !== v.msg.revision) return false;
          if (liveWithdrawn?.isWithdrawn(liveMsg, v.text, v.parents)) return false;
          if (v.artifactIds?.length && !canSearchAttachmentContent(this.host, actor, origin, reader)) return false;
          for (const artifactId of v.artifactIds ?? []) {
            const parents = this.host.artifactAccess(actor, artifactId, roomId);
            if (parents === undefined || (actor !== "user" && !this.host.allowedParents(actor, parents, roomId))) return false;
          }
          if (actor === "user") return true;
          return (
            this.host.canReadMessage(actor, liveMsg) &&
            this.host.allowedParents(actor, v.parents, roomId)
          );
        }
        const liveWork = this.works.get(v.workId);
        const liveStep = liveWork?.steps.find((s) => s.id === v.stepId);
        const liveAtt = liveWork?.attempts.find((a) => a.id === v.attemptId);
        if (!liveWork || !liveStep || !liveAtt || active(liveWork, liveStep)?.id !== liveAtt.id) return false;
        if (liveWork.control === "cancelled") return false;
        if (!this.publications.available(v.item)) return false;
        if (v.isFile && (!canSearchAttachmentContent(this.host, actor, origin, reader) || !this.canOpenWorkFile(actor, liveWork, liveAtt, v.item))) return false;
        if (actor === "user") return true;
        return (
          this.access.canReadWork(actor, liveWork) &&
          this.access.canReadAttempt(actor, liveWork, liveAtt) &&
          (v.kind === "work_input" || this.access.canReadOutputItem(actor, liveWork, liveAtt, v.item)) &&
          this.host.allowedParents(actor, v.item.resources ?? [], liveWork.roomId)
        );
      };

      const canOpenAttempt = (workId: string, stepId: string, attemptId: string): boolean => {
        const lw = this.works.get(workId);
        if (!lw) return false;
        if (actor === "user" || this.access.owns(actor, lw)) return lw.control !== "cancelled";
        const st = lw.steps.find((s) => s.id === stepId);
        const att = lw.attempts.find((a) => a.id === attemptId);
        return Boolean(
          st &&
            att &&
            st.current === att.id &&
            st.assignee.sessionId === actor &&
            lw.control === "active" &&
            this.access.authorizedForAttempt(lw, st, att) &&
            this.access.isValid(lw, st, att) &&
            ["submitted", "uncertain", "dispatching"].includes(this.access.delivery(att)?.state ?? ""),
        );
      };

      const liveDocs = wasAsync ? docs.filter((d) => isLiveDocAuthorized(d.value)) : docs;

      let liveWorkState: AsideResponse["workState"] = workState;
      let liveWorkRef: Work | undefined = work;
      if (wasAsync && work) {
        const lw = this.works.get(work.workId);
        const workStillReadable =
          lw &&
          liveHasRoomAdmission &&
          (actor === "user" || (lw.control !== "cancelled" && this.access.canReadWork(actor, lw)));
        if (!workStillReadable) {
          liveWorkState = undefined;
          liveWorkRef = undefined;
          driftReasons.push("work_revoked_or_unavailable");
        } else {
          liveWorkRef = lw;
          const liveAudience = this.views.audienceProgress(actor, lw);
          const freshSteps = this.indexWorkOriginals(
            actor,
            lw,
            [],
            new Set(),
            false,
            canSearchAttachmentContent(this.host, actor, origin, reader),
          ).stepsView;
          liveWorkState = {
            workId: lw.workId,
            revision: lw.revision,
            control: lw.control,
            objective: lw.objective,
            state: liveAudience.state,
            steps: freshSteps,
          };
        }
      }

      const semanticApplied = Boolean(semantic?.status === "applied" && (semantic.vectors || semantic.rerank));
      const queryContentTokens = extractInformativeContentTokens(input.question);
      const qLower = normalizeHanVariants(input.question).toLowerCase();
      const identTerms = extractIdentifierTerms(input.question);
      const hitMap = new Map<string, { value: AsideDocValue; score: number; reason: "title" | "literal" | "identifier" | "ranked" }>();
      let droppedLowOverlapNoise = 0;

      // v1.1.1-check: Corpus-derived IDF specificity gating for lexical-only message hits
      // (preserves rare single-term technical answers like "failover" while still rejecting ubiquitous chatter).
      const msgDocs = liveDocs.filter((d) => d.value.kind === "message");
      const msgTokenSets = new Map<string, Set<string>>();
      const msgDf = new Map<string, number>();
      if (!semanticApplied && queryContentTokens.length > 0 && msgDocs.length > 0) {
        for (const md of msgDocs) {
          const toks = new Set(tokenizeText(md.value.kind === "message" ? md.value.text : md.text, { hanMode: "bigram_or_single", minLatinLen: 2 }));
          msgTokenSets.set(md.key, toks);
          for (const tok of queryContentTokens) {
            if (toks.has(tok)) msgDf.set(tok, (msgDf.get(tok) ?? 0) + 1);
          }
        }
      }
      const msgCount = msgDocs.length;

      for (const h of rawRanked) {
        if (!isLiveDocAuthorized(h.value)) continue;
        // dag-ui / v1.1.1-check: In pure lexical mode, reject ubiquitous low-specificity message chatter
        // while preserving concise high-IDF technical matches (e.g. a unique Latin/code term like "failover").
        if (!semanticApplied && h.priority === 0 && h.value.kind === "message" && queryContentTokens.length >= 3) {
          const docKey = `message:${h.value.msg.id}@${h.value.msg.revision}`;
          const docTokens =
            msgTokenSets.get(docKey) ??
            new Set(tokenizeText(h.value.text, { hanMode: "bigram_or_single", minLatinLen: 2 }));
          const matched: string[] = [];
          for (const tok of queryContentTokens) {
            if (docTokens.has(tok)) matched.push(tok);
          }
          const coverage = matched.length / queryContentTokens.length;
          if (matched.length === 0) {
            droppedLowOverlapNoise += 1;
            continue;
          }
          if (matched.length < 2 && coverage < 0.25) {
            const sole = matched[0]!;
            const df = msgDf.get(sole) ?? 1;
            const idf = Math.log((msgCount + 1) / (df + 0.5));
            const isRareTechnicalToken = /^[a-z0-9_./-]{4,}$/i.test(sole) && df <= Math.max(2, Math.floor(msgCount * 0.2));
            const isSpecificHighIdf = (matched.length >= 2 && coverage >= 0.25) ||
              (msgCount >= 4 && df <= Math.max(1, Math.floor(msgCount * 0.15)) && idf >= 1.4);
            if (!isRareTechnicalToken && !isSpecificHighIdf) {
              droppedLowOverlapNoise += 1;
              continue;
            }
          }
        }
        const key =
          h.value.kind === "message"
            ? `message:${h.value.msg.id}@${h.value.msg.revision}`
            : `${h.value.kind === "work_output" ? "output" : "input"}:${h.value.workId}:${h.value.attemptId}:${h.value.item.ref}`;
        hitMap.set(key, { value: h.value, score: h.score, reason: h.reason });
      }
      for (const d of liveDocs) {
        const v = d.value;
        if (v.kind === "message") continue;
        const nameLower = v.name.toLowerCase();
        const bodyLower = (v.body || "").toLowerCase();
        const nameMentioned = nameLower.length >= 3 && qLower.includes(nameLower);
        const identHits = identTerms.filter((t) => nameLower.includes(t) || bodyLower.includes(t));
        const existing = hitMap.get(d.key);
        if (existing) {
          if (nameMentioned) existing.score += 0.04;
          if (identHits.length > 0 && v.isFile) existing.score += Math.min(0.06, identHits.length * 0.02);
        } else if (nameMentioned || (v.isFile && identHits.length > 0)) {
          hitMap.set(d.key, {
            value: v,
            score: 0.025 + (nameMentioned ? 0.04 : 0) + Math.min(0.04, identHits.length * 0.015),
            reason: nameMentioned ? "title" : "identifier",
          });
        }
      }
      const priorityWeight = (v: AsideDocValue) => {
        if (v.kind === "work_output") return v.isFile ? 1.75 : 1.25;
        if (v.kind === "work_input") return v.isFile ? 1.5 : 1.15;
        return 1.0;
      };
      const ranked = [...hitMap.values()].sort((a, b) => b.score * priorityWeight(b.value) - a.score * priorityWeight(a.value));
      const citations: AsideCitation[] = [];
      const seenMessageRefs = new Set<string>();
      const inheritedParents = new Set<string>();
      const workCitationByKey = new Map<string, Extract<AsideCitation, { kind: "work_input" | "work_output" }>>();
      const addRole = (
        target: Extract<AsideCitation, { kind: "work_input" | "work_output" }>,
        roleEntry: { stepId: string; kind: "work_output" | "work_input"; role: "impl" | "review" | "step" },
      ) => {
        const list = target.roles ?? (target.roles = []);
        if (!list.some((r) => r.stepId === roleEntry.stepId && r.kind === roleEntry.kind)) {
          list.push(roleEntry);
          list.sort(
            (a, b) =>
              (a.role === "impl" ? 0 : a.role === "review" ? 1 : 2) -
              (b.role === "impl" ? 0 : b.role === "review" ? 1 : 2),
          );
        }
      };
      for (const hit of ranked) {
        const v = hit.value;
        if (v.kind === "message") {
          if (citations.length >= limit) continue;
          const ref = `message:${v.msg.id}@${v.msg.revision}`;
          if (seenMessageRefs.has(ref)) continue;
          seenMessageRefs.add(ref);
          for (const p of v.parents) inheritedParents.add(p);
          citations.push({
            kind: "message",
            ref,
            messageId: v.msg.id,
            revision: v.msg.revision,
            senderId: v.msg.senderId,
            excerpt: extractBestExcerpt(v.text, input.question, 240),
            matchReason: hit.reason,
            relevanceScore: Number(hit.score.toFixed(6)),
          });
        } else {
          // Deduplicate strictly by immutable `(workId, ref, contentHash)` (`ux-check`):
          // combine source step roles (`impl` + `review`) onto a single citation card and NEVER merge different versions or works!
          const contentHash = hashOf(v.item);
          const key = `work::${v.workId}::${v.item.ref}::${contentHash}`;
          const existing = workCitationByKey.get(key);
          if (existing) {
            for (const p of v.item.resources ?? []) inheritedParents.add(p);
            addRole(existing, { stepId: v.stepId, kind: v.kind, role: v.stepRole });
            continue;
          }
          if (citations.length >= limit) continue;
          for (const p of v.item.resources ?? []) inheritedParents.add(p);
          const excerpt = extractBestExcerpt(v.body || v.item.text || "", input.question, 240);
          const canOpen = canOpenAttempt(v.workId, v.stepId, v.attemptId);
          const created: Extract<AsideCitation, { kind: "work_input" | "work_output" }> = {
            kind: v.kind,
            ref: v.item.ref,
            workId: v.workId,
            stepId: v.stepId,
            stepRole: v.stepRole,
            roles: [{ stepId: v.stepId, kind: v.kind, role: v.stepRole }],
            attemptId: v.attemptId,
            name: v.name,
            contentHash,
            byteSize: originalSize(v.item),
            ...(excerpt ? { excerpt } : {}),
            readWith: "keelbay_work_open",
            ...(canOpen ? { openArgs: workOpenArgs(v.workId, v.attemptId, v.item) } : {}),
            matchReason: hit.reason,
            relevanceScore: Number(hit.score.toFixed(6)),
          };
          workCitationByKey.set(key, created);
          citations.push(created);
        }
      }
      // Attach sibling authorized step roles from live indexed docs ONLY (never stale pre-await docs!).
      for (const d of liveDocs) {
        const v = d.value;
        if (v.kind === "message") continue;
        const key = `work::${v.workId}::${v.item.ref}::${hashOf(v.item)}`;
        const existing = workCitationByKey.get(key);
        if (existing) {
          for (const p of v.item.resources ?? []) inheritedParents.add(p);
          addRole(existing, { stepId: v.stepId, kind: v.kind, role: v.stepRole });
        }
      }
      if (actor !== "user" && inheritedParents.size > 0) {
        this.host.inherit(actor, inheritedParents, "aside_ask");
      }

      const epochAfter = this.host.store.provenance.epoch;
      if (epochAfter !== epochBefore) {
        driftReasons.push("cross_store_epoch_changed");
      }
      const uniqueDrift = [...new Set(driftReasons)];
      const needsVerification = uniqueDrift.length > 0;
      const grounded = citations.length > 0;
      const hasBoundOriginals = liveDocs.some((d) => d.value.kind === "work_output" || d.value.kind === "work_input");
      const originalCitations = citations.filter(
        (c): c is Extract<AsideCitation, { kind: "work_output" | "work_input" }> =>
          c.kind === "work_output" || c.kind === "work_input",
      );
      const topOriginal = originalCitations[0];
      const secondOriginal = originalCitations.find((c) => c.ref !== topOriginal?.ref && c.name !== topOriginal?.name);

      const stripPlainMarkdown = (raw: string) =>
        raw
          .replace(/(?:^|\s)#{1,6}\s+/gu, " ")
          .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
          .replace(/__([^_\n]+)__/gu, "$1")
          .replace(/`([^`\n]+)`/gu, "$1")
          .replace(/\s+/gu, " ")
          .trim();
      const summaryParts: string[] = [];
      if (topOriginal) {
        const cleanTop = topOriginal.excerpt ? stripPlainMarkdown(topOriginal.excerpt) : "";
        summaryParts.push(
          cleanTop
            ? `Direct finding from authorized original "${topOriginal.name}": "${cleanTop}".`
            : `Matched authorized original "${topOriginal.name}".`,
        );
        if (secondOriginal?.excerpt) {
          const cleanSecond = stripPlainMarkdown(secondOriginal.excerpt);
          if (cleanSecond) summaryParts.push(`Also in "${secondOriginal.name}": "${cleanSecond}".`);
        }
      } else if (citations.length > 0 && hasBoundOriginals) {
        summaryParts.push(
          `Matched room messages only; no directly matching lines were found in the bound original files (open originals to verify).`,
        );
      }
      if (liveWorkState) {
        summaryParts.push(
          `Work ${liveWorkState.workId} (rev ${liveWorkState.revision}, state=${liveWorkState.state}, control=${liveWorkState.control}): ${liveWorkState.steps.length} visible step(s).`,
        );
      }
      if (citations.length > 0) {
        summaryParts.push(
          `Scope & limit: read-only retrieval across ${citations.length} authorized reference(s) at policyEpoch=${epochBefore} (no code executed or main thread modified).`,
        );
      } else {
        const cjkQuery = /\p{Script=Han}/u.test(input.question);
        const hasLatinDocs = liveDocs.some((d) => /[A-Za-z]{4,}/.test(d.text));
        if (!semanticApplied && cjkQuery && hasLatinDocs) {
          summaryParts.push(
            `No relevant authorized records matched this question in lexical-only mode at policyEpoch=${epochBefore} (${droppedLowOverlapNoise > 0 ? "low-overlap chatter omitted; " : ""}records in this scope may be written in English or code symbols — try adding English/code keywords or enable local semantic retrieval).`,
          );
        } else {
          summaryParts.push(
            `No relevant authorized records matched this question at policyEpoch=${epochBefore}; unrelated room context was omitted.`,
          );
        }
      }
      if (needsVerification) {
        summaryParts.push(`Needs verification (${uniqueDrift.join(", ")}).`);
      }

      const suggestedActions: AsideResponse["suggestedActions"] = [];
      if (needsVerification) {
        suggestedActions.push({
          kind: "verify_drift",
          label: "Re-read latest work/room revision before acting on main thread",
          requiresUserAction: true,
        });
      }
      if (liveWorkState) {
        suggestedActions.push({
          kind: "inspect_work",
          label: `Inspect work ${liveWorkState.workId} at rev ${liveWorkState.revision}`,
          ref: liveWorkState.workId,
          requiresUserAction: true,
        });
      }
      const firstOriginal = citations.find((c) => c.kind === "work_output" || c.kind === "work_input");
      if (firstOriginal && (firstOriginal.kind === "work_output" || firstOriginal.kind === "work_input")) {
        suggestedActions.push({
          kind: "open_original",
          label: `Open original ${firstOriginal.name}`,
          ref: firstOriginal.ref,
          requiresUserAction: true,
        });
      }

      return {
        readOnly: true,
        sideEffects: "none",
        grounded,
        question: input.question,
        anchor: {
          ...(roomId ? { roomId } : {}),
          ...(liveWorkRef ? { workId: liveWorkRef.workId, workRevision: liveWorkRef.revision, workLogLength: liveWorkRef.log.length } : {}),
          policyEpoch: epochAfter,
          eventSeq: this.host.bus.events.at(-1)?.seq ?? 0,
          ...(roomId && liveIsRoomMember && liveCanReadRoomHistory ? { roomMessageVersion: this.host.bus.messageVersion(roomId) } : {}),
          observedAt,
        },
        needsVerification,
        driftReasons: uniqueDrift,
        answerSummary: summaryParts.join(" "),
        ...(liveWorkState ? { workState: liveWorkState } : {}),
        citations,
        omittedUnauthorizedCount: liveCanReadRoomHistory ? omittedUnauthorizedCount : 0,
        suggestedActions,
      };
    }));
  }

  register() {
    this.host.tool(
      "keelbay_aside_ask",
      "Strictly read-only side question anchored to exact (workId, workRevision, roomId, policyEpoch, observedAt). Uses authorized lexical/CJK retrieval and omits unrelated messages. Never interrupts in-flight work, writes messages, or consumes auto rounds.",
      asideAskSchema,
      true,
      (actor, input, _guard, origin, reader) => this.ask(actor, input, origin, reader),
    );
  }
}
