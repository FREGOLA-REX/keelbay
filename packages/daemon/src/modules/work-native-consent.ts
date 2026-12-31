import type { Message, Session } from "@keelbay/core";
import type { TurnConsent } from "../identity.js";
import type { Registry } from "./learning/registry.js";
import type { WorkServices } from "./work-runtime.js";
import { answerRef, currentQuestion } from "./work-clarification.js";
import { returnRef } from "./work-dispatch.js";
import { effectiveCompletionPolicy } from "./model.js";

/** Produce the smallest per-turn set. A room grant cannot preapprove tools in
 * another room, on a DM, or in an unsolicited ordinary peer message. */
export function nativeConsent(services: Pick<WorkServices, "host" | "records">, session: Session, message: Message, assignment?: string): TurnConsent | undefined {
  const actor = session.id,
    roomId = message.conversationId;
  const grant = services.host.grant(roomId, actor);
  // An opt-in native turn only carries this room's existing roles. A
  // Codex prompt preference cannot authorize another provider.
  const seat = services.host.codexAccess(roomId, actor);
  if (!seat && !session.nativeResume?.enabled) return;
  const oneResult = !!assignment && message.dispatch?.approveResult === true;
  if (seat && !oneResult && !seat.enabled) return;
  const tools: string[] = [];
  if (assignment) {
    tools.push("keelbay_work_submit");
  } else {
    const ownerRequest = message.source === "user" && message.senderId === "user" && !message.dispatch;
    const receipt = message.dispatch?.module === "work" && message.dispatch.ref.startsWith("receipt_");
    if (!grant?.delegate || (!ownerRequest && !receipt)) return;
    tools.push("keelbay_work_start", "keelbay_work_revise", "keelbay_work_review", "keelbay_work_ask");
    if (services.host.has("team")) tools.push("keelbay_team_start");
    if (grant.auto) {
      tools.push("keelbay_work_dispatch");
      if (services.host.has("plan")) tools.push("keelbay_plan_set");
    }
    const receiptWork = (() => {
      if (!receipt) return undefined;
      const fromTrace = message.traceId?.startsWith("work_")
        ? services.records.get(message.traceId.slice("work_".length))
        : undefined;
      if (fromTrace) return fromTrace;
      const ref = message.dispatch?.ref;
      if (!ref) return undefined;
      for (const w of services.records.values()) {
        if (ref.startsWith("receipt_answer_")) {
          const q = currentQuestion(w, services.host);
          if (q && answerRef(q) === ref) return w;
          continue;
        }
        const missing = ref.startsWith("receipt_missing_");
        if (w.attempts.some((a) => returnRef(a, missing) === ref)) return w;
      }
      return undefined;
    })();
    if (grant.accept && (!receiptWork || effectiveCompletionPolicy(receiptWork) === "legacy")) {
      tools.push("keelbay_work_accept");
    }
  }
  return {
    tools,
    current: () => {
      if (!services.host.has("work")) return false;
      if (oneResult) return true;
      if (seat) return services.host.codexAccess(roomId, actor)?.revision === seat.revision;
      if (assignment) return true;
      const live = services.host.grant(roomId, actor);
      return !!live && (live.roleRevision ?? live.generation) === (grant?.roleRevision ?? grant?.generation);
    },
    permits: (input, toolName) => {
      if (assignment && input.attemptId !== assignment) return false;
      // release-check: `keelbay_team_start` uses a strict schema keyed by Team Policy `version`
      // (no `roomId` or `workId`). Resolve `input.version` through the learning registry and fail
      // closed unless it is an active room-scoped team policy belonging to this exact room.
      if (toolName === "keelbay_team_start") {
        if (typeof input.version !== "string") return false;
        const reg = services.host.service<Registry>("learning");
        const v = reg?.version(input.version);
        return Boolean(v && v.mode === "team" && v.scope.kind === "room" && v.scope.id === roomId);
      }
      if (input.roomId !== undefined && input.roomId !== roomId) return false;
      return typeof input.workId === "string"
        ? services.records.get(input.workId)?.roomId === roomId
        : input.roomId === roomId;
    },
  };
}
