import type { WorkServices } from "./work-runtime.js";
import { learningTrace } from "./work-learning.js";
import { projectCurrent } from "./work-boundary.js";
import { blindDraftPort } from "./work-blind.js";
import { compactWorkView, currentRecord, dispatchedWork } from "./work-brief.js";
import { feedbackOffer, openCorrections } from "./work-feedback.js";
import { openRequest } from "./work-open.js";
import { shared } from "./work-releases.js";
import { quoteNotice } from "./source-text.js";
import { digest, hashOf } from "./publications.js";
import { currentQuestion, questionOffer, waitingForUser } from "./work-clarification.js";
import { coordinatorActions, pendingOriginals } from "./work-guidance.js";
import { z } from "zod";
import { authority, type TurnOrigin, type Supply, type SupplyScope, id, requireThat, text } from "./host.js";
import { inScope } from "./learning/asset-recall.js";
import { GUIDANCE_YIELD_RULE } from "./learning/replay-verdict.js";
import { isPromiseLike, thenMap } from "./retrieval.js";
import { active, change, effectiveCompletionPolicy, type Evidence, start, stepOf } from "./model.js";
import { resolveCompletionPolicy } from "./work-revision.js";
import { MAX_ATTEMPTS, now } from "./work-runtime.js";
import type { WorkAccess } from "./work-access.js";
import type { WorkViews } from "./work-views.js";
import type { WorkCommands } from "./work-commands.js";

export class WorkReader {
  constructor(
    private readonly services: Pick<
      WorkServices,
      "host" | "inputs" | "releases" | "publications" | "evidence" | "results" | "acceptance"
    >,
    private readonly access: WorkAccess,
    private readonly views: WorkViews,
    private readonly commands: WorkCommands,
  ) {}

  /** Active lookups use exactly the worker view used by work_get. A client
   * cannot attach unrelated reading to another attempt or choose its audience. */
  private resourceAssignment(actor: string, workId: string, attemptId: string) {
    const w = this.access.find(workId, actor);
    requireThat(!this.access.owns(actor, w), "wrong_assignee", 403);
    const step = this.views.view(actor, workId).steps.find((s) => s.attempt?.id === attemptId);
    const a = step?.attempt;
    requireThat(step && a && !a.items && !a.pendingResult, "stale_attempt");
    return { w, a };
  }

  reviewText(actor: string, workId: string, attemptId: string, target: { inputRef: string } | { artifactId: string }) {
    const { w, a } = this.resourceAssignment(actor, workId, attemptId);
    return this.services.publications.reviewText(w, a, target);
  }

  resourceScope(actor: string, workId: string, attemptId: string) {
    const { w, a } = this.resourceAssignment(actor, workId, attemptId);
    return this.access.scope(w, stepOf(w, a.stepId), a);
  }

  readWork(
    actor: string,
    requested: string | undefined,
    origin?: TurnOrigin,
    opts?: { includeHistory?: boolean; historyOffset?: number; historyLimit?: number },
  ) {
    const brief = requested === undefined;
    const workId = requested ?? dispatchedWork(this.services.host, actor, origin);
    const view = this.views.view(actor, workId);
    const w = this.access.find(workId, actor);
    const owner = this.access.owns(actor, w);
    const includeHistory = Boolean(opts?.includeHistory);
    if (brief && !owner) {
      requireThat(origin?.assignment, "turn_source_unavailable", 403);
      view.steps = view.steps.filter((s) => s.current === origin.assignment && s.attempt);
      requireThat(view.steps.length === 1, "turn_source_unavailable", 403);
    }
    const activeAttemptIds = new Set(view.steps.flatMap((s) => (s.attempt ? [s.attempt.id] : [])));
    const historicalAll = owner && !brief ? w.attempts.filter((a) => !activeAttemptIds.has(a.id)) : [];
    const historyOffset = Math.max(0, opts?.historyOffset ?? 0);
    const historyLimit = Math.min(20, Math.max(1, opts?.historyLimit ?? 5));
    const pagedHistory =
      actor !== "user" && includeHistory
        ? historicalAll.slice(historyOffset, historyOffset + historyLimit)
        : [];
    const attempts =
      actor === "user"
        ? owner && !brief
          ? w.attempts
          : view.steps.flatMap((s) => (s.attempt ? [s.attempt] : []))
        : [...view.steps.flatMap((s) => (s.attempt ? [s.attempt] : [])), ...pagedHistory];
    const historySummary =
      actor !== "user" && owner
        ? {
            hasHistory: historicalAll.length > 0 || w.history.length > 0,
            historyCount: historicalAll.length,
            ...(includeHistory
              ? {
                  historicalAttempts: pagedHistory,
                  historyTotal: historicalAll.length,
                  nextHistoryOffset:
                    historyOffset + pagedHistory.length < historicalAll.length
                      ? historyOffset + pagedHistory.length
                      : null,
                  planHistory: w.history.slice(-historyLimit),
                }
              : {}),
          }
        : {};
    // Keep the owner's full authority check, but issue reads and inherit
    // file origins only for material actually returned in this response.
    this.access.requireAttemptAccess(actor, w, owner ? w.attempts : attempts);
    const ranges = this.services.publications.inlineRanges(workId, attempts);
    // A file's name and description are exposed before the first byte
    // page. Restrict onward disclosure without asserting the file was read.
    const fileOrigins = attempts.flatMap((a) =>
      [...a.inputs, ...(a.items ?? []), ...(a.pendingResult?.items ?? [])].flatMap((i) =>
        i.file ? (i.resources ?? []) : [],
      ),
    );
    if (owner) {
      const wasRead = (attemptId: string, item: Evidence) => this.services.publications.wasRead(actor, attemptId, item);
      if (actor === "user") {
        const pending = pendingOriginals(w, wasRead);
        for (const step of view.steps) {
          if (!("release" in step)) continue;
          for (const item of step.release?.inputs ?? [])
            if (item.attachment && !this.services.publications.reviewed(w, item) && !pending.includes(item.ref))
              pending.push(item.ref);
        }
        this.services.host.recordReads(actor, ranges);
        const corrections =
          w.owner === "user" &&
          w.control === "active" &&
          !waitingForUser(w, this.services.host) &&
          w.attempts.length < MAX_ATTEMPTS &&
          !this.services.acceptance.sealed(w) &&
          !this.services.host.bus.roomState.get(w.roomId)?.paused
            ? openCorrections(w, view.steps, this.access.rules(w), this.services.host)
            : undefined;
        const steps = view.steps.map((step, i) => {
          const correction = corrections?.get(step.id);
          const producer = w.steps[i]!;
          if (
            correction &&
            producer.effect === "local" &&
            this.access.authorized(w, producer, false) &&
            !this.access.assignmentBlock(w, producer)
          ) {
            return {
              ...step,
              correction: feedbackOffer(
                w,
                correction,
                this.access.rules(w)?.changeRequests,
                this.access.feedbackAudience(w, producer),
              ),
            };
          }
          if (!step.attempt || (step.attempt.items && !step.attempt.reviewGap) || step.attempt.pendingResult) return step;
          const recovery = this.views.recovery(w, w.steps[i]!, step.status);
          return recovery ? { ...step, recovery } : step;
        });
        return { ...view, steps, ...(pending.length ? { pendingOriginals: pending } : {}) };
      }
      const isDelivered = view.state === "delivered";
      const actions =
        !isDelivered &&
        w.control === "active" &&
        !waitingForUser(w, this.services.host) &&
        !this.services.acceptance.sealed(w) &&
        this.access.hasCapability(w, "delegate") &&
        !this.services.host.bus.roomState.get(w.roomId)?.paused
          ? coordinatorActions(w, view.steps, this.access.rules(w), {
              canAccept: this.access.canProxyAccept(w),
              canRetry: (step) => !!this.access.authorized(w, step, false) && !this.access.assignmentBlock(w, step),
              wasRead,
            }, this.services.host)
          : [];
      if (fileOrigins.length)
        this.services.host.store.tx.run((tx) => {
          this.services.host.inherit(actor, fileOrigins, "work_get", tx);
          this.services.host.recordReads(actor, ranges, tx);
        });
      else this.services.host.recordReads(actor, ranges);
      const issues = view.steps.some((s) => s.status === "awaiting_review" && s.attempt?.changeRequests?.length);
      return {
        ...(brief ? currentRecord(view) : compactWorkView(view)),
        ...historySummary,
        ...(actions.length ? { actions } : {}),
        ...(!isDelivered &&
        !currentQuestion(w, this.services.host) &&
        !this.services.acceptance.sealed(w) &&
        (!origin?.allowed || origin.allowed.includes("keelbay_work_ask")) &&
        this.access.canClarify(w, view.steps)
          ? questionOffer(w, this.services.host)
          : {}),
        ...(!isDelivered &&
        (issues || (view.state === "awaiting_acceptance" && effectiveCompletionPolicy(w) === "legacy"))
          ? {
              acceptanceScope:
                "Accepting includes ALL active steps. Inspect the actual findings. For defects, retry the original producer or edit that same step ID to reassign. Old attempts remain in history. Do not append corrections to bad active results. A new original reopens its dependent reviews.",
            }
          : {}),
      };
    }
    const stepSupplies = view.steps.map((step) => {
      const a = step.attempt;
      if (!a) return { step, supply: undefined as undefined };
      const assigned = stepOf(w, a.stepId);
      const scope = this.access.scope(w, assigned, a);
      const sealed =
        assigned.reviewMode === "blind" && blindDraftPort(this.services.host)?.open(w, assigned);
      const supplyOrP =
        a.items || a.pendingResult
          ? { resources: [] as Supply[], more: [] as Pick<Supply, "module" | "version" | "kind" | "topic">[] }
          : this.services.host.supply(scope, [
              ...this.access.required(scope),
              ...(this.access.rules(w)?.guidance?.(w, a) ?? []),
            ]);
      return { step, a, assigned, scope, sealed, supplyOrP };
    });

    const finalizeSteps = (
      resolved: { resources: Supply[]; more: Pick<Supply, "module" | "version" | "kind" | "topic">[] }[],
      wasAsync: boolean,
    ) => {
      // 3-stage async MLX safety: ALWAYS re-verify live authorization & TTL after awaiting MLX outside SQLite
      // (TTL expiry and revocation of mounts/work can happen without bumping `policy_epoch`).
      const registry = wasAsync ? this.services.host.service("learning") : undefined;
      if (wasAsync) {
        const liveWork = this.access.find(w.workId, actor);
        requireThat(liveWork.control !== "cancelled", "work_cancelled", 409);
      }
      const grants: { scope: SupplyScope; resources: Supply[] }[] = [];
      const steps = stepSupplies.map((entry, idx) => {
        if (!entry.a || !entry.assigned || !entry.scope) return entry.step;
        const { step, a, assigned, scope, sealed } = entry;
        let { resources, more } = resolved[idx]!;
        if (wasAsync && registry) {
          this.resourceAssignment(actor, w.workId, a.id);
          const requiredIds = new Set(
            [...this.access.required(scope), ...(this.access.rules(w)?.guidance?.(w, a) ?? [])].map((r) =>
              typeof r === "string" ? r : r.version,
            ),
          );
          const verifySupply = (versionId: string, authId?: string, isRequired = false) => {
            const v = registry.version(versionId);
            if (!v) return false;
            const effectiveAuth = authId ?? v.id;
            if (!this.services.host.canSupplyResource(scope, effectiveAuth)) return false;
            if (v.mode === "team") return registry.usable(v);
            const mounts = registry.agentHistory.candidates(scope.actor, scope.agentPin, v.mode);
            const mount = mounts?.get(v.assetId);
            if (mount && mount.value.id !== v.id) return false;
            if (!mount && !registry.canRead(v, scope.actor, scope)) return false;
            if (!inScope(v, { ...scope, allowPortableSession: Boolean(mount) })) return false;
            const valid = mount ? mount.valid() : registry.usable(v);
            if (!valid && isRequired) return false;
            return valid;
          };
          for (const reqId of requiredIds) {
            const reqMatch = resources.find((item) => item.version === reqId);
            if (reqMatch && !verifySupply(reqMatch.version, reqMatch[authority], true)) {
              requireThat(false, "required_resource_revoked", 403);
            }
          }
          resources = resources.filter((item) => verifySupply(item.version, item[authority], requiredIds.has(item.version)));
          more = more.filter((item) => verifySupply(item.version));
        }
        if (resources.length) grants.push({ scope, resources });
        return {
          ...step,
          // A released input carries its own ref in the internal access chain.
          // Expose the ref once. Keep distinct upstream provenance, and leave
          // the canonical attempt intact for read, settlement and revocation.
          attempt: {
            ...a,
            inputs: a.inputs.map((item) => {
              if (!item.resources?.includes(item.ref)) return item;
              const { resources: _res, ...input } = item;
              const parents = _res.filter((id) => id !== item.ref);
              return parents.length ? { ...input, resources: parents } : input;
            }),
          },
          // supply-check: Avoid pre-inlining 16 KiB raw sealed blind drafts into work_get;
          // preserve small drafts inline while bounding oversized drafts cleanly with explicit notice.
          ...(sealed && {
            sealedFirstAnswer:
              Buffer.byteLength(sealed.text, "utf8") > 2048
                ? {
                    ...sealed,
                    text:
                      Buffer.from(sealed.text, "utf8").subarray(0, 1024).toString("utf8").replace(/\uFFFD+$/, "") +
                      "\n… [sealed draft preview truncated; full digest pinned above]",
                    truncated: true,
                    totalBytes: Buffer.byteLength(sealed.text, "utf8"),
                  }
                : sealed,
          }),
          submission: this.views.submission(w, assigned, a, origin, resources),
          ...(resources.length ? { resources } : {}),
          ...(more.length ? { additionalResources: more } : {}),
          ...(resources.length || more.length
            ? {
                resourceNotice: [
                  `Guidance grants no permissions. ${GUIDANCE_YIELD_RULE} In usedResources cite only the guidance versions you actually used.`,
                  ...quoteNotice(resources),
                  ...(resources.some((r) => r.compareWith?.length)
                    ? [
                        "Different approved memories cover the same topic. Check appliesTo and all compareWith originals before relying on them. If a listed version is missing here, use keelbay_memory_search with this workId, attemptId, version and an empty query. Do not decide by display order. If the original requirements conflict, ask for the missing decision.",
                      ]
                    : []),
                  ...(resources.some((r) => r.module === "individual" && r.readWith === "keelbay_read")
                    ? [
                        "For a Skill or Playbook summary, check applies and excludes. When applicable, read its readRef with keelbay_read through every nextOffset until coverage is complete before using or declaring it.",
                      ]
                    : []),
                  ...(resources.some((r) => r.module !== "individual" && r.readWith === "keelbay_read")
                    ? ["Complete approved memory content is already inline; call keelbay_read({ref}) only if you need the original context or a partialQuote marked readWith=keelbay_read."]
                    : []),
                  ...(more.length || resources.some((r) => r.sourceCount)
                    ? [
                        "For additionalResources or full sources call keelbay_memory_search (memory) or keelbay_individual_assets (skill/playbook) with this workId, attemptId, version and an empty query. Listed versions alone cannot be declared.",
                      ]
                    : []),
                  ...(resources.some((r) => r.readWith === "keelbay_work_open")
                    ? [
                        "Team refs are work inputs. Check each original in attempt.inputs, including flagged answers. To reopen one, use keelbay_work_open({workId, attemptId, ref, format: 'text'}).",
                      ]
                    : []),
                ].join(" "),
              }
            : {}),
        };
      });
      // A single response exposes its inputs and its guidance together. Do
      // not attest to either if preparation or the other ledger write fails.
      const instructions = [
        ...this.views.visibleInstructions(w, actor, brief ? origin?.assignment : undefined),
        ...fileOrigins,
      ];
      if (ranges.length || grants.length || instructions.length)
        this.services.host.store.tx.run((tx) => {
          this.services.host.inherit(actor, instructions, "work_get", tx);
          this.services.host.recordReads(actor, ranges, tx);
          for (const { scope, resources } of grants) this.services.host.recordSupply(scope, resources, "work_get", { tx });
        });
      return brief ? currentRecord({ ...view, steps }) : compactWorkView({ ...view, steps });
    };

    const rawSupplies = stepSupplies.map((e) => e.supplyOrP ?? { resources: [], more: [] });
    if (rawSupplies.some(isPromiseLike)) {
      return Promise.all(rawSupplies).then((resolved) => finalizeSteps(resolved, true));
    }
    return finalizeSteps(
      rawSupplies as { resources: Supply[]; more: Pick<Supply, "module" | "version" | "kind" | "topic">[] }[],
      false,
    );
  }

  registerEvidence() {
    const host = this.services.host;
    host.tool(
      "keelbay_work_open",
      "Open a work input or output by work, attempt and ref. For memory and skill sources use keelbay_read. Continue through nextOffset until null. Request format text for UTF-8 originals. Binary uses base64. Offsets are bytes.",
      openRequest,
      true,
      (actor, i, _guard, origin) => {
        const w = this.access.find(i.workId, actor);
        if (i.reviewedInputDigest || i.stepId) {
          requireThat(
            actor === "user" &&
              i.stepId &&
              i.reviewedInputDigest &&
              !i.attemptId &&
              !i.releaseId &&
              !i.acceptanceId &&
              !i.deliveryId &&
              w.control === "active" &&
              !this.services.acceptance.sealed(w),
            "unavailable",
            404,
          );
          const step = stepOf(w, i.stepId);
          const review = this.views.approval(w, step, this.access.stepState(w, step));
          requireThat(review && review.digest === i.reviewedInputDigest, "unavailable", 404);
          const input = review.inputs.find((item) => item.ref === i.ref && item.attachment);
          requireThat(input, "unavailable", 404);
          return this.services.publications.open(actor, w, undefined, input, i);
        }
        const a = w.attempts.find((x) => x.id === i.attemptId);
        requireThat(a, "unavailable", 404);
        if (i.acceptanceId) {
          requireThat(actor === "user" && !i.releaseId && !i.deliveryId, "unavailable", 404);
          this.services.results.requireAccepted(w, i.acceptanceId, a.id, i.ref);
        }
        if (i.deliveryId) {
          requireThat(actor === "user" && !i.releaseId && !i.acceptanceId, "delivery_unavailable", 404);
          const { derived } = this.views.deriveForWork(w);
          const deliveredItem = a.items?.find((x) => x.ref === i.ref);
          requireThat(
            w.control === "active" &&
              derived.state === "delivered" &&
              derived.deliveryId === i.deliveryId &&
              w.steps.some((s) => s.current === a.id) &&
              !!deliveredItem &&
              this.services.publications.available(deliveredItem),
            "delivery_unavailable",
            404,
          );
        }
        if (i.releaseId) {
          requireThat(actor === "user", "unavailable", 404);
          this.services.releases.requirePublished(i.releaseId, w.workId, a.id, i.ref);
        }
        const owner = this.access.owns(actor, w);
        if (!owner) {
          const s = w.steps.find((s) => s.current === a.id && s.assignee.sessionId === actor);
          requireThat(
            s &&
              this.access.authorizedForAttempt(w, s, a) &&
              w.control === "active" &&
              this.access.isValid(w, s, a) &&
              ["submitted", "uncertain", "dispatching"].includes(this.access.delivery(a)?.state ?? ""),
            "unavailable",
            404,
          );
        }
        const item = [...a.inputs, ...(a.items ?? [])].find((x) => x.ref === i.ref);
        requireThat(item && this.services.host.allowedParents(actor, item.resources ?? [], w.roomId), "unavailable", 404);
        const page = this.services.publications.open(actor, w, a, item, i);
        if (owner || !("nextOffset" in page) || page.nextOffset !== null) return page;
        return { ...page, submission: this.views.submission(w, stepOf(w, a.stepId), a, origin) };
      },
      undefined,
      (schema) =>
        schema
          .omit({ releaseId: true, acceptanceId: true, deliveryId: true, reviewedInputDigest: true, stepId: true })
          .required({ attemptId: true }),
    );
    host.tool(
      "keelbay_work_source_pages",
      "Audit the UTF-8 byte ranges returned for a supplied original on this exact assignment. No grant handles or new reads.",
      z.strictObject({ workId: id, attemptId: id, version: id, after: z.int().nonnegative().optional() }),
      true,
      (_, i) => this.services.evidence.sourcePages(this.access.find(i.workId, "user"), i.attemptId, i.version, i.after),
      (actor) => actor === "user",
    );
    host.tool(
      "keelbay_work_evidence",
      "Audit work reads, declared use, checks, reuse and acceptance without opening originals. Set assigneeAttemptId for receipts from just that assignment. Keep this filter when using nextAfter.",
      z.strictObject({ workId: id, after: z.int().min(0).optional(), assigneeAttemptId: id.optional() }),
      true,
      (actor, i) => {
        const w = this.access.find(i.workId, actor);
        requireThat(this.access.owns(actor, w), "unavailable", 404);
        this.access.requireAttemptAccess(actor, w, w.attempts);
        const raw = {
          ...this.services.evidence.view(w, actor, i),
          verifications: w.verifications ?? [],
          reuse: w.reuse ?? [],
          acceptances: this.services.acceptance.history(w),
        };
        // Pre-commit 14 KiB wire budget for MCP agent callers (delegated coordinators) so `nextAfter`
        // cleanly paginates without hitting the 16 KiB MCP guardrail; owner HTTP audits retain full 200-row pages.
        const WIRE_BUDGET = 14 * 1024;
        if (actor === "user" || Buffer.byteLength(JSON.stringify(raw), "utf8") <= WIRE_BUDGET) return raw;
        const reads = [...raw.reads];
        let hadMoreReads = raw.nextAfter !== null;
        let truncated = false;
        const buildPayload = (
          r: typeof reads,
          verifications: typeof raw.verifications,
          reuse: typeof raw.reuse,
          acceptances: typeof raw.acceptances,
          flag: boolean,
        ) => ({
          reads: r,
          nextAfter: hadMoreReads ? (r.at(-1)?.seq ?? i.after ?? 0) : null,
          attempts: raw.attempts,
          verifications,
          reuse,
          acceptances,
          ...(flag ? { truncatedByBudget: true } : {}),
        });
        // First, pre-commit paginate `reads` cleanly within 14 KiB so `nextAfter` never skips a single row.
        while (reads.length > 1 && Buffer.byteLength(JSON.stringify(buildPayload(reads, raw.verifications, raw.reuse, raw.acceptances, true)), "utf8") > WIRE_BUDGET) {
          reads.pop();
          hadMoreReads = true;
          truncated = true;
        }
        let verifications = [...raw.verifications];
        let reuse = [...raw.reuse];
        let acceptances = [...raw.acceptances];
        while (
          (verifications.length > 1 || reuse.length > 1) &&
          Buffer.byteLength(JSON.stringify(buildPayload(reads, verifications, reuse, acceptances, true)), "utf8") > WIRE_BUDGET
        ) {
          if (verifications.length >= reuse.length && verifications.length > 1) verifications.shift();
          else if (reuse.length > 1) reuse.shift();
          truncated = true;
        }
        return buildPayload(reads, verifications, reuse, acceptances, truncated);
      },
      (actor) => host.canDelegate(actor),
    );
    host.tool(
      "keelbay_work_verify",
      "Record an independent owner check against a passing log and its exact digest. For a shared report use its release ref without a local attempt ID.",
      change.extend({ attemptId: id.optional(), ref: id, hash: id, note: text }),
      false,
      (actor, i) =>
        this.commands.mutate(actor, "verify", i, (w) => {
          if (!i.attemptId) {
            const step = w.steps.find((s) =>
              this.access.checks(w, s).some((v) => v.ref === i.ref && v.needsAttestation && v.contentHash === i.hash),
            );
            requireThat(step && shared(step).some((v) => v.releaseId === i.ref), "cannot_verify_report", 422);
            this.services.inputs.requireOwnerRead(w, actor, i.ref);
          } else {
            const s = w.steps.find((s) => s.current === i.attemptId);
            const a = s && active(w, s);
            const item = a?.items?.find((item) => item.ref === i.ref);
            requireThat(
              s && a && item && item.report?.outcome === "passed" && i.hash === hashOf(item) && this.access.isValid(w, s, a),
              "cannot_verify_report",
              422,
            );
            this.services.publications.requireRead(actor, a.id, [item]);
          }
          requireThat(!w.attestations?.some((r) => r.ref === i.ref), "already_verified");
          (w.attestations ??= []).push({ ref: i.ref, hash: i.hash, actor, at: now(), note: i.note });
          return { reason: i.note };
        }),
      (actor) => actor === "user",
    );
  }

  learningTrace(workId: string, attemptId: string, historical?: Parameters<typeof learningTrace>[5]) {
    return learningTrace(
      this.services.host,
      this.access.find(workId, "user"),
      attemptId,
      this.services.evidence,
      this.services.publications,
      historical,
    );
  }

  previewAssignment(input: Omit<z.output<typeof start>, "idempotencyKey">) {
    const binding = this.services.host.bind(input.roomId, input.assignee);
    const actor = binding.sessionId;
    requireThat(projectCurrent(this.services.host, input.roomId, input.project ?? undefined), "project_binding_changed");
    const resolvedPolicy = resolveCompletionPolicy({
      actor: "user",
      roomId: input.roomId,
      specs: [{ effect: input.effect }],
      requested: input.completionPolicy,
      roomAutoDefault: this.services.host.roomAutoDefault(input.roomId, "user"),
    });
    const materials = input.inputs?.length
      ? this.services.inputs.preview(input.roomId, [actor], input.inputs)
      : undefined;
    const scope: SupplyScope = {
      actor,
      roomId: input.roomId,
      projectId: input.project?.id,
      requiredResources: input.requiredResources,
      query: input.objective + " " + (input.title ?? input.objective),
      recipients: new Set(["user"]),
      agentPin: this.services.host.agentPin(actor) ?? null,
    };
    return thenMap(this.services.host.supply(scope, this.access.required(scope)), ({ resources, more }) => {
      const visible = {
        actor,
        project: input.project ?? null,
        ...(materials ? { materials } : {}),
        ...(resolvedPolicy ? { completionPolicy: resolvedPolicy } : {}),
        resources: resources.map(({ version, kind, topic, hash }) => ({
          version,
          kind,
          topic,
          hash,
          required: !!input.requiredResources?.includes(version),
        })),
        deferred: more.map((item) => ({ ...item, reason: "budget" })),
      };
      return { ...visible, preview: digest([input, binding, scope.agentPin, visible]) };
    });
  }
}
