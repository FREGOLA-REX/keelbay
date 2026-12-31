/**
 * RAQS §4.4 read-only study tools (`learning_probe` & `learning_prompt`) for `learning_study`.
 *
 * Security & architectural invariants:
 * - Zero write authority, zero permission widening: tools can inspect ONLY the work/assessments
 *   explicitly authorized for the current study job.
 * - `learning_probe` (max PROBES = 2 per study): runs a read-only trial of one decisive step
 *   either with a temporary snippet (`kind: playbook|memory|skill` + `content`) OR swapped to
 *   another active authorized member in the same scope (`by`), using the SAME isolated executor
 *   and recording citable probe evidence in `curator.probes`.
 * - `learning_prompt`: reads the exact prompt sections an agent received in the studied work,
 *   explicitly attributing each section to `"the agent's own"`, `"the platform's"`, or
 *   `"the user's organization"` so platform conflicts are logged to `platform_issues` instead
 *   of fighting platform instructions with Playbook/Skill edits.
 */
import type { ScopedToolSpec } from "@keelbay/mcp";
import { put } from "@keelbay/core";
import { z } from "zod";
import { fingerprint } from "../catalog.js";
import { requireThat } from "../host.js";
import type { Work } from "../model.js";
import { inScope } from "./asset-recall.js";
import { isExecutionRoute, parseModelJson, type ProbeExecutor } from "./model-roles.js";
import type { Registry } from "./registry.js";
import { GUIDANCE_YIELD_RULE } from "./replay-verdict.js";

export const PROBES = 2;
const PROMPT_PAGE = 12_000;

export type ProbeRecord = {
  ref: string;
  studyKey: string;
  feedbackRef: string;
  node: string;
  trial: { by: string } | { kind: "playbook" | "memory" | "skill"; content: string };
  baselineAnswer: string;
  trialAnswer: string;
  accounting: {
    jobIds: string[];
    provider: string;
    model: string;
    effort: string;
    session: string;
    durationMs: number;
    usage?: { input: number; cached?: number; output: number };
    callsCharged: number;
  };
  at: string;
};

export function promptSectionKey(feedbackRef: string, node: string): string {
  return `${feedbackRef}\0${node}`;
}

export type StudyToolContext = {
  studyKey: string;
  allowedRefs: Set<string>;
  /** ReplaySet holdout/protection tasks & workIds physically off-limits to study probes. */
  blockedReplayTasks?: Set<string>;
  blockedReplayWorkIds?: Set<string>;
  workByRef: Map<
    string,
    {
      work?: Work;
      attemptId?: string;
      actor: string;
      task: string;
      roomId: string;
      projectId?: string;
      output: string;
      inputs?: { ref: string; text: string }[];
    }
  >;
  /** Keyed by `promptSectionKey(feedback_ref, node)` so sections never collide across works. */
  promptSectionsByRefNode: Map<string, Map<string, {
    whose: "the agent's own" | "the platform's" | "the user's organization";
    text: string
  }>>;
};

const probeInput = z.strictObject({
  feedback_ref: z.string().min(1).max(200),
  node: z.string().min(1).max(170),
  kind: z.enum(["playbook", "memory", "skill"]).optional(),
  content: z.string().min(10).max(4000).optional(),
  by: z.string().min(1).max(120).optional(),
  /** Run both isolated baseline (`node`) and trial (`by` or temporary snippet) side-by-side under the exact same probe harness. */
  paired: z.boolean().optional(),
});

const promptInput = z.strictObject({
  feedback_ref: z.string().min(1).max(200),
  node: z.string().min(1).max(170),
  section: z.string().min(1).max(80).optional(),
  keyword: z.string().min(2).max(80).optional(),
  offset: z.int().nonnegative().optional(),
});

export function createStudyToolSpecs(
  r: Registry,
  ctx: StudyToolContext,
  signal: AbortSignal,
  runProbe: ProbeExecutor,
): ScopedToolSpec[] {
  const probes = r.host.store.records<ProbeRecord>("curator.probes");
  const normTask = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const existingForStudy = () =>
    [...probes.values()].filter((p) => p.studyKey === ctx.studyKey).length;
  let inFlightProbes = 0;

  const assertRefLive = (feedbackRef: string) => {
    requireThat(!signal.aborted, "study_aborted", 409);
    const parentStudyJob = r.runtime.byKey(ctx.studyKey);
    if (parentStudyJob?.model) {
      r.admission.assertRequestAllowed(parentStudyJob.model);
    }
    const workRef = ctx.workByRef.get(feedbackRef);
    if (workRef) {
      const wId = workRef.work?.workId;
      if (wId) {
        // Resolve the real Work ID (`workRef.work.workId`), NEVER `feedbackRef` (which is an assessment hash!).
        requireThat(!r.admission.isWorkRevoked(wId, { actor: workRef.actor }), "source_revoked", 403);
      }
      else {
        requireThat(
          !r.admission.isSessionScopeRevoked(workRef.actor, workRef.roomId, workRef.projectId),
          "source_revoked",
          403,
        );
        const rd = r.curator.research.getReading(feedbackRef);
        if (rd) {
          r.admission.assertRequestAllowed({
            role: "learning_evaluator",
            mode: "individual",
            refs: rd.refs,
            key: feedbackRef,
          });
        } else if (parentStudyJob) {
          requireThat(false, "source_revoked", 403);
        }
      }
    }
  };

  const canProbe = isExecutionRoute(r.runtime.policy.models?.bindings.replay_execution);
  const specs: ScopedToolSpec[] = [];
  if (canProbe) {
    specs.push({
      name: "learning_probe",
      description:
        "Test a diagnosis hypothesis read-only on one authorized work of this study (max 2 probes per study). Supply either (kind + content) to test a temporary rule, or (by) to test another authorized member in the same room/project on the exact same brief. Cite probe output using ref=evidence_ref and phase='probe'.",
      schema: probeInput,
      handler: async (raw) => {
        const args = probeInput.parse(raw);
        requireThat(ctx.allowedRefs.has(args.feedback_ref), "unauthorized_feedback_ref", 403);
        assertRefLive(args.feedback_ref);
        const target = ctx.workByRef.get(args.feedback_ref);
        requireThat(target, "work_unavailable", 404);
        // Physical holdout/protection isolation: a study probe may NEVER touch any ReplaySet holdout or protection case.
        if (
          (target.work && ctx.blockedReplayWorkIds?.has(target.work.workId)) ||
          (target.task && ctx.blockedReplayTasks?.has(normTask(target.task)))
        ) {
          requireThat(false, "probe_holdout_forbidden", 403);
        }
        requireThat(!!args.by || !!(args.kind && args.content), "probe_trial_required", 422);
        requireThat(existingForStudy() + inFlightProbes < PROBES, "probe_limit_reached", 429);

        // Verify `by` is an active authorized member of the EXACT same room or project (zero permission widening).
        // DM and single-person native sessions strictly forbid cross-person `by`.
        if (args.by) {
          const s = r.host.bus.sessions.get(args.by);
          requireThat(
            s && !s.archivedAt && s.communicationEnabled && s.provider !== "reader",
            "unauthorized_member",
            403,
          );
          const isRoom = Boolean(target.roomId && !target.roomId.startsWith("dm_") && target.roomId !== target.actor);
          if (isRoom) {
            const m = r.host.member(target.roomId, args.by);
            requireThat(m && m.historyScope !== "none", "unauthorized_member", 403);
          }
          else if (target.projectId) {
            const project = r.context.activeProject(target.projectId);
            const inProject =
              !!project &&
              (project.sources.includes(args.by) ||
                project.sources.includes("dm_" + args.by) ||
                project.sources.some((src) => {
                  const m = r.host.member(src, args.by!);
                  return !!m && m.historyScope !== "none";
                }));
            requireThat(inProject, "unauthorized_member", 403);
          } else {
            requireThat(args.by === target.actor, "unauthorized_member", 403);
          }
        }

        const route = r.runtime.policy.models?.bindings.replay_execution;
        requireThat(isExecutionRoute(route), "probe_execution_route_required", 403);
        inFlightProbes += 1;

        try {
          const trial: ProbeRecord["trial"] = args.by
            ? { by: args.by }
            : { kind: args.kind!, content: args.content! };

          let callsCharged = 0;
          const jobIds: string[] = [];
          const ordinal = existingForStudy() + 1;
          const ref = "probe:" + fingerprint([
            "probe/v1",
            ctx.studyKey,
            args.feedback_ref,
            args.node,
            trial,
            ordinal,
          ]).slice(
            0,
            16,
          );
          const runIsolated = async (prompt: string, leg: "base" | "trial") => {
            callsCharged += 1;
            const { receipt, jobId, durationMs } = await runProbe({
              route,
              prompt,
              signal,
              probeRef: `${ref}:${leg}`,
            });
            jobIds.push(jobId);
            let text = receipt.text.slice(0, 4000);
            try {
              const parsed = parseModelJson(receipt.text) as { result?: unknown };
              if (typeof parsed?.result === "string") text = parsed.result;
            } catch {
              /* raw text retained when probe reply is non-JSON */
            }
            return { text, receipt, durationMs };
          };

          // supply-check: Load ONLY genuinely authorized inputs & active assets per actor (zero widening),
          // strictly capped at 6 files × 8,000 chars so learning_probe never dumps 6×24K = 144 KiB raw inline!
          const MAX_PROBE_INPUT_FILES = 6;
          const MAX_PROBE_INPUT_CHARS = 8_000;
          const MAX_PROBE_ASSET_CHARS = 3_000;
          const loadAssetsFor = (actorId: string) => {
            const actorReadScope = {
              ...(target.roomId && !target.roomId.startsWith("dm_") && target.roomId !== actorId
                ? { roomId: target.roomId }
                : {}),
              ...(target.projectId ? { projectId: target.projectId } : {}),
            };
            const loaded: { kind: string; topic: string; content: string }[] = [];
            for (const v of [...r.activeEvolvableVersions(), ...r.activeMemories()]) {
              if (v.mode === "team" || v.redacted || !v.content) continue;
              if (r.canRead(v, actorId, actorReadScope) && inScope(v, actorReadScope)) {
                loaded.push({ kind: v.kind, topic: v.topic, content: v.content.slice(0, MAX_PROBE_ASSET_CHARS) });
              }
              if (loaded.length >= MAX_PROBE_INPUT_FILES) break;
            }
            return loaded.length ? loaded : undefined;
          };
          const loadAuthorizedInputsFor = (actorId: string): { ref: string; text: string }[] | undefined => {
            if (actorId === args.node && !args.by && target.inputs?.length) {
              return target.inputs.slice(
                0,
                MAX_PROBE_INPUT_FILES,
              ).map((i) => ({
                ref: i.ref,
                text: i.text.slice(0, MAX_PROBE_INPUT_CHARS),
              }));
            }
            if (target.work) {
              const inputs: { ref: string; text: string }[] = [];
              const targetAtt =
                (target.attemptId ? target.work.attempts.find((a) => a.id === target.attemptId) : undefined) ??
                target.work.attempts.at(-1);
              for (const item of targetAtt?.inputs ?? []) {
                if (inputs.length >= MAX_PROBE_INPUT_FILES) break;
                if (item.text && item.resources?.length &&
                  r.host.allowedParents(actorId, item.resources, target.work.roomId)) {
                  inputs.push({ ref: item.ref, text: item.text.slice(0, MAX_PROBE_INPUT_CHARS) });
                }
                else if (
                  item.artifactId &&
                  r.host.artifactBytes &&
                  r.host.artifactAccess(actorId, item.artifactId, target.work.roomId) !== undefined
                ) {
                  const art = r.host.bus.artifactFor(item.artifactId, target.work.roomId);
                  if (art) {
                    try {
                      inputs.push({
                        ref: item.file?.name || item.ref,
                        text: r.host.artifactBytes(art).toString("utf8").slice(0, MAX_PROBE_INPUT_CHARS),
                      });
                    } catch {
                      /* skip unreadable binary artifact */
                    }
                  }
                }
              }
              if (inputs.length) return inputs;
            }
            if (actorId === args.node && target.inputs?.length) {
              return target.inputs.slice(
                0,
                MAX_PROBE_INPUT_FILES,
              ).map((i) => ({
                ref: i.ref,
                text: i.text.slice(0, MAX_PROBE_INPUT_CHARS),
              }));
            }
            return undefined;
          };

          const baseAssets = loadAssetsFor(args.node);
          const baseInputs = loadAuthorizedInputsFor(args.node);
          const trialActor = args.by ?? args.node;
          const trialAssets = args.by ? loadAssetsFor(args.by) : baseAssets;
          const trialInputs = args.by ? loadAuthorizedInputsFor(args.by) : baseInputs;
          const swappedSession = args.by ? r.host.bus.sessions.get(args.by) : undefined;
          const swappedMemberProfile = swappedSession
            ? {
                id: swappedSession.id,
                provider: swappedSession.provider,
                ...(swappedSession.displayName ? { displayName: swappedSession.displayName } : {}),
                ...(swappedSession.alias ? { alias: swappedSession.alias } : {}),
              }
            : undefined;

          const basePrompt = [
            "Perform this read-only diagnostic probe strictly from the task brief and authorizedInputs (if any). Use no tools. Reply with JSON {\"result\":\"...\"}.",
            GUIDANCE_YIELD_RULE,
            JSON.stringify({
              actor: args.node,
              task: target.task,
              ...(baseAssets ? { memberAssets: baseAssets } : {}),
              ...(baseInputs ? { authorizedInputs: baseInputs } : {}),
            }),
          ].join("\n");

          const trialPrompt = [
            "Perform this read-only diagnostic probe strictly from the task brief and authorizedInputs (if any). Use no tools. Reply with JSON {\"result\":\"...\"}.",
            GUIDANCE_YIELD_RULE,
            JSON.stringify({
              actor: trialActor,
              task: target.task,
              ...(args.kind && args.content ? { temporaryGuidance: { kind: args.kind, content: args.content } } : {}),
              ...(args.by ? {
                swappedMember: args.by,
                ...(swappedMemberProfile ? { swappedMemberProfile } : {}),
              } : {}),
              ...(trialAssets ? { memberAssets: trialAssets } : {}),
              ...(trialInputs ? { authorizedInputs: trialInputs } : {}),
            }),
          ].join("\n");

          const baseRun =
            target.output && !args.paired
              ? { text: target.output.slice(0, 4000), receipt: undefined, durationMs: 0 }
              : await runIsolated(basePrompt, "base");
          const trialRun = await runIsolated(trialPrompt, "trial");
          const baselineAnswer = baseRun.text;
          const trialAnswer = trialRun.text;
          const totalUsage =
            trialRun.receipt.usage || baseRun.receipt?.usage
              ? {
                  input: (baseRun.receipt?.usage?.input ?? 0) + (trialRun.receipt.usage?.input ?? 0),
                  output: (baseRun.receipt?.usage?.output ?? 0) + (trialRun.receipt.usage?.output ?? 0),
                  cached: (baseRun.receipt?.usage?.cached ?? 0) + (trialRun.receipt.usage?.cached ?? 0),
                }
              : undefined;
          const record: ProbeRecord = {
            ref,
            studyKey: ctx.studyKey,
            feedbackRef: args.feedback_ref,
            node: args.node,
            trial,
            baselineAnswer,
            trialAnswer,
            accounting: {
              jobIds,
              provider: trialRun.receipt.provider,
              model: trialRun.receipt.model,
              effort: trialRun.receipt.effort,
              session: trialRun.receipt.session,
              durationMs: baseRun.durationMs + trialRun.durationMs,
              ...(totalUsage ? { usage: totalUsage } : {}),
              callsCharged,
            },
            at: new Date().toISOString(),
          };
          r.host.store.command(r.host.bus, (tx) => {
            r.host.store.putRecord(tx, "curator.probes", ref, record);
            put(tx, probes, ref, record);
          });
          return {
            probed: true,
            evidence_ref: ref,
            phase: "probe",
            probes_remaining: Math.max(0, PROBES - existingForStudy()),
            baseline: baselineAnswer,
            trial: trialAnswer,
            ...(args.by ? { by: args.by } : { kind: args.kind }),
          };
        } finally {
          inFlightProbes -= 1;
        }
      },
    });
  }
  specs.push({
      name: "learning_prompt",
      description:
        "Read the prompt sections and platform/agent instructions that a node received during one authorized work of this study. Attributes each section to 'the agent's own', 'the platform's', or 'the user's organization'.",
      schema: promptInput,
      handler: (raw) => {
        const args = promptInput.parse(raw);
        requireThat(ctx.allowedRefs.has(args.feedback_ref), "unauthorized_feedback_ref", 403);
        assertRefLive(args.feedback_ref);
        const sections = ctx.promptSectionsByRefNode.get(promptSectionKey(args.feedback_ref, args.node));
        requireThat(sections, "prompt_record_unavailable", 404);
        if (args.keyword !== undefined) {
          const needle = args.keyword.toLowerCase();
          const lines = [...sections.entries()].flatMap(([name, sec]) =>
            sec.text
              .split("\n")
              .filter((line) => line.toLowerCase().includes(needle))
              .map((line) => ({ section: name, whose: sec.whose, line: line.slice(0, 1500) })),
          );
          return { node: args.node, keyword: args.keyword, found: lines.length, lines: lines.slice(0, 40) };
        }
        if (args.section === undefined) {
          return {
            node: args.node,
            sections: [...sections.entries()].map(([name, sec]) => ({
              section: name,
              whose: sec.whose,
              chars: sec.text.length,
              opening: sec.text.slice(0, 160),
            })),
          };
        }
        const sec = sections.get(args.section);
        requireThat(sec, "unknown_section", 404);
        const from = args.offset ?? 0;
        return {
          node: args.node,
          section: args.section,
          whose: sec.whose,
          offset: from,
          total: sec.text.length,
          text: sec.text.slice(from, from + PROMPT_PAGE),
          next_offset: from + PROMPT_PAGE < sec.text.length ? from + PROMPT_PAGE : null,
        };
      },
    });
  return specs;
}
