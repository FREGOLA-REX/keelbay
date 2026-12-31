/**
 * Wave 22 Mode B (`release-candidate`) Root-Fix Regression Suite (`W22-DEFECT-01..05`):
 * - W22-DEFECT-01 [P1]: `NativeEpisode` records session & per-phase binding `epoch`;
 *   `reverifyLiveEpisode()` fails CLOSED when `ep.epoch` is missing, differs from `liveEpoch`,
 *   or any phase `epoch` differs from `liveEpoch`; `collectEpisodeParents()` queries
 *   `host.origins(session.id, ph.epoch ?? ep.epoch ?? fallbackEpoch, ph.time)` so revoked
 *   epoch-1 grant origins are never dropped after a session rebind (`bindingEpoch: 1 -> 2`).
 * - W22-DEFECT-02 [P2]: `liveCandidateEvidence()` returns `undefined` whenever ANY candidate's
 *   `authorAtt` or `receipt` is missing or `workSvc.evidence.view()` throws, disabling evidence
 *   ranking rather than returning `{}` (score 0) and overriding `assigned_primary`.
 * - W22-DEFECT-03 [P2]: `evidenceScore()` makes `grounded === true` strictly dominate any
 *   ungrounded candidate (`+1000` grounded tier), and `selectAnswer()` emits `basis: "evidence_grounded"`
 *   ONLY when the winning candidate has `grounded === true` (otherwise `"evidence_partial"`).
 * - W22-DEFECT-04 [P2]: `liveCandidateEvidence()` & `evidenceScore()` account for flagged/failing
 *   check outputs via pass-rate normalization + explicit flag penalty so a mostly-failing candidate
 *   (2-pass/8-fail = 20%) can never outrank a clean 100%-passing candidate (1-pass/0-fail).
 * - W22-DEFECT-05 [P3]: `canReadRedo` fails CLOSED (`Boolean(prevAtt) && ...`) when `retryOf`
 *   cannot be resolved in `w.attempts` in BOTH `episode-projection.ts` and `episode-search.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Context } from "./modules/context.js";
import {
  collectEpisodeParents,
  reverifyLiveEpisode,
  type NativeEpisode,
  type WorkEpisode,
} from "./modules/episode-projection.js";
import { searchEpisodesPrepared } from "./modules/episode-search.js";
import type { AssetVersion } from "./modules/learning/asset-contract.js";
import type { Registry } from "./modules/learning/registry.js";
import type { Policy, TeamData } from "./modules/learning/team-policy.js";
import { selectAnswer, selection } from "./modules/learning/team-selection.js";
import type { Attempt, Work } from "./modules/model.js";
import type { WorkService } from "./modules/work.js";
import { startServer } from "./server.js";

describe("W22 expansion root fixes (episode-projection.ts + episode-search.ts + team-selection.ts)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootIsolatedDaemon(prefix: string) {
    const home = mkdtempSync(join(tmpdir(), prefix));
    const wd = mkdtempSync(join(tmpdir(), `${prefix}wd-`));
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(wd, { recursive: true, force: true });
    });

    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    });

    const { server, runtime, port } = await startServer(0, { seedDemo: false, native: () => [] });
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      runtime.modules.close();
      runtime.store.close();
    });

    const base = `http://127.0.0.1:${port}`;
    const ownerAuth = `Bearer ${readFileSync(join(home, "control", "owner.key"), "utf8").trim()}`;
    const api = async <T>(path: string, body?: unknown, auth = ownerAuth): Promise<T> => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: auth },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${path} failed (${res.status}): ${text}`);
      return JSON.parse(text) as T;
    };

    return { home, wd, runtime, api };
  }

  it("W22-DEFECT-01: NativeEpisode records epoch & phases[].epoch; reverifyLiveEpisode fails closed on epoch drift/missing epoch and collectEpisodeParents retains revoked epoch-1 origins after rebind", async () => {
    const { wd, runtime, api } = await bootIsolatedDaemon("keelbay-w22-fix-ep2-");
    const host = runtime.modules;
    const ctx = host.service<Context>("context");

    const sNat = await api<{ id: string; alias: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "w22-fix-ep2-nat",
      displayName: "EP2 Native",
      alias: "ep2-nat",
      host: "terminal",
      workdir: wd,
    });
    const roomSrc = await api<{ id: string }>("/api/rooms", { title: "EP2 Vault" });
    const snap = await api<{ roomAudiences?: Record<string, { revision: number }> }>("/api/snapshot");
    await api(`/api/conversations/${encodeURIComponent(roomSrc.id)}/send`, {
      text: "SECRET_EP2_EPOCH1_PAYLOAD",
      expectedAudience: snap.roomAudiences?.[roomSrc.id]?.revision,
    });
    const prev = await api<{ preview: string }>("/api/tools/keelbay_context_preview", {
      source: roomSrc.id,
      recipient: sNat.id,
      objective: "EP2 secret grant",
      all: true,
    });
    const g = await api<{ grant?: { id: string }; grantId?: string; id?: string }>("/api/tools/keelbay_context_grant", {
      selection: { source: roomSrc.id, recipient: sNat.id, objective: "EP2 secret grant", all: true },
      preview: prev.preview,
      idempotencyKey: "w22-fix-ep2-grant",
    });
    const grantId = g.grant?.id ?? g.grantId ?? g.id!;
    expect(grantId).toBeTruthy();

    // Link real `history:*` provenance node to the live grant and inherit it at epoch 1
    // (the exact mechanism used by `WorkHistory` + `catalog.allowsHistory`).
    const historyOrigin = "history:w22_ep2_hist_1";
    runtime.store.tx.run((tx) => {
      runtime.store.provenance.link(tx, historyOrigin, [`grant:${grantId}`]);
      host.inherit(sNat.id, [historyOrigin], "search", tx);
    });

    const t1 = new Date(Date.now() + 2000).toISOString();
    const epoch1Origins = host.origins(sNat.id, 1, t1);
    expect(epoch1Origins).toContain(historyOrigin);
    expect(host.allowedParents(sNat.id, epoch1Origins)).toBe(true);

    runtime.bus.nativeEvents.push({
      id: "ne_w22_ep2_1",
      sessionId: sNat.id,
      adapterId: "antigravity",
      nativeEventId: "native_ev_ep2_1",
      bindingEpoch: 1,
      kind: "output",
      phase: "final_answer",
      nativeTime: t1,
      ingestedAt: t1,
      text: "Epoch-1 output derived from vault grant.",
      correlation: "exact",
    });

    // Verify searchEpisodesPrepared populates `ep.epoch === 1` and `phases[0].epoch === 1`.
    const workRecords = runtime.store.records<Work>("work");
    const prepared = await searchEpisodesPrepared(host, workRecords, undefined, sNat.id, {
      query: "vault grant",
      ranked: false,
    });
    const epEpoch1 = prepared.response.episodes.find(
      (e): e is NativeEpisode => e.kind === "native_session" && e.sessionId === sNat.id,
    );
    expect(epEpoch1).toBeDefined();
    expect(epEpoch1!.epoch).toBe(1);
    expect(epEpoch1!.phases).toHaveLength(1);
    expect(epEpoch1!.phases[0]!.epoch).toBe(1);

    // Revoke the epoch-1 grant AND rebind session (`bindingEpoch: 1 -> 2`).
    await api("/api/tools/keelbay_context_revoke", { grantId });
    expect(host.allowedParents(sNat.id, host.origins(sNat.id, 1, t1))).toBe(false);

    await api(`/api/sessions/${encodeURIComponent(sNat.id)}/rebind`, {
      nativeIdentity: "w22-fix-ep2-nat-rebound",
    });
    expect(runtime.bus.sessions.get(sNat.id)?.bindingEpoch).toBe(2);

    // 1) reverifyLiveEpisode MUST fail closed on epoch-drifted NativeEpisode (1 !== 2).
    expect(reverifyLiveEpisode(host, workRecords, ctx, sNat.id, epEpoch1!, {})).toBeUndefined();

    // 2) reverifyLiveEpisode MUST fail closed when `ep.epoch` is omitted.
    const { epoch: _omitEpoch, ...missingEpochEp } = epEpoch1!;
    expect(reverifyLiveEpisode(host, workRecords, ctx, sNat.id, missingEpochEp, {})).toBeUndefined();

    // 3) reverifyLiveEpisode MUST drop a stale epoch-1 phase even inside an epoch-2 episode.
    const mixedEp: NativeEpisode = {
      kind: "native_session",
      sessionId: sNat.id,
      epoch: 2,
      alias: sNat.alias,
      provider: "antigravity",
      phases: [
        { phase: "assistant_turn", role: "output", time: t1, summary: "Stale epoch-1 phase", epoch: 1 },
        { phase: "user_turn", role: "input", time: new Date(Date.now() + 4000).toISOString(), summary: "Fresh epoch-2 input", epoch: 2 },
      ],
    };
    const checkedMixed = reverifyLiveEpisode(host, workRecords, ctx, sNat.id, mixedEp, {});
    expect(checkedMixed).toBeDefined();
    const checkedNat = checkedMixed!.ep as NativeEpisode;
    expect(checkedNat.phases).toHaveLength(1);
    expect(checkedNat.phases[0]!.epoch).toBe(2);
    expect(checkedNat.phases[0]!.summary).toBe("Fresh epoch-2 input");

    // 4) collectEpisodeParents MUST still recover restricted epoch-1 history origin after rebind!
    const collected = [...collectEpisodeParents(host, workRecords, ctx, epEpoch1!)];
    expect(collected).toContain(historyOrigin);
  });

  it("W22-DEFECT-05: canReadRedo fails closed on unresolvable retryOf in both episode-projection.ts and episode-search.ts", async () => {
    const { wd, runtime, api } = await bootIsolatedDaemon("keelbay-w22-fix-ep3-");
    const host = runtime.modules;
    const ctx = host.service<Context>("context");

    const sWorker = await api<{ id: string }>("/api/sessions", {
      provider: "antigravity",
      nativeIdentity: "w22-fix-ep3-worker",
      displayName: "EP3 Worker",
      alias: "ep3-w",
      host: "terminal",
      workdir: wd,
    });
    const room = await api<{ id: string }>("/api/rooms", { title: "EP3 Redo Room" });
    await api(`/api/rooms/${encodeURIComponent(room.id)}/members`, {
      participantId: "p_" + sWorker.id.slice(2),
    });
    const started = await api<{ workId: string; attemptId: string }>("/api/tools/keelbay_work_start", {
      roomId: room.id,
      assignee: sWorker.id,
      effect: "local",
      objective: "EP3 redo fail-closed test",
      requiredItems: ["out"],
      idempotencyKey: "w22-fix-ep3-start",
    });

    const workRecords = runtime.store.records<Work>("work");
    const workRec = workRecords.get(started.workId)!;
    const att0 = workRec.attempts[0]!;
    const step0 = workRec.steps[0]!;

    // 1) reverifyLiveEpisode: missing retryOf target in w.attempts -> redoReason & retryOf stripped.
    const orphanStageEp: WorkEpisode = {
      kind: "work",
      workId: workRec.workId,
      revision: workRec.revision,
      roomId: room.id,
      objective: workRec.objective,
      current: true,
      stages: [
        {
          stepId: step0.id,
          attemptId: att0.id,
          at: att0.createdAt,
          retryOf: "att_missing_pruned",
          redoReason: "SENSITIVE_REDO_REASON",
          handoff: [],
          outputs: [],
        },
      ],
    };
    const revOrphan = reverifyLiveEpisode(host, workRecords, ctx, sWorker.id, orphanStageEp, {});
    expect(revOrphan).toBeDefined();
    const revStage = (revOrphan!.ep as WorkEpisode).stages[0]!;
    expect(revStage.retryOf).toBeUndefined();
    expect(revStage.redoReason).toBeUndefined();

    // 2) reverifyLiveEpisode: redoReason without retryOf -> stripped fail-closed.
    const reasonOnlyEp: WorkEpisode = {
      ...orphanStageEp,
      stages: [{ ...orphanStageEp.stages[0]!, retryOf: undefined, redoReason: "SENSITIVE_ORPHAN_REASON" }],
    };
    const revReasonOnly = reverifyLiveEpisode(host, workRecords, ctx, sWorker.id, reasonOnlyEp, {});
    expect((revReasonOnly!.ep as WorkEpisode).stages[0]!.redoReason).toBeUndefined();

    // 3) searchEpisodesPrepared: attempt with dangling a.redo.retryOf -> stripped for non-owner, visible to owner.
    const mutatedWork: Work = {
      ...workRec,
      attempts: [
        {
          ...att0,
          redo: { retryOf: "att_missing_pruned", reason: "SENSITIVE_SEARCH_REDO_REASON" },
        },
      ],
    };
    const customRecords = new Map<string, Work>([[mutatedWork.workId, mutatedWork]]);
    const nonOwnerRes = await searchEpisodesPrepared(host, customRecords, undefined, sWorker.id, {
      query: "EP3 redo",
      workId: mutatedWork.workId,
      ranked: false,
    });
    const nonOwnerEp = nonOwnerRes.response.episodes[0] as WorkEpisode;
    expect(nonOwnerEp.stages[0]!.retryOf).toBeUndefined();
    expect(nonOwnerEp.stages[0]!.redoReason).toBeUndefined();

    const ownerRes = await searchEpisodesPrepared(host, customRecords, undefined, "user", {
      query: "EP3 redo",
      workId: mutatedWork.workId,
      ranked: false,
    });
    const ownerEp = ownerRes.response.episodes[0] as WorkEpisode;
    expect(ownerEp.stages[0]!.redoReason).toBe("SENSITIVE_SEARCH_REDO_REASON");

    // 4) Control: valid existing prevAttempt with authorized outputs preserves retryOf & redoReason!
    const att1: Attempt = {
      ...att0,
      id: "att_valid_redo",
      redo: { retryOf: att0.id, reason: "AUTHORIZED_RETRY_REASON" },
    };
    const validWork: Work = { ...workRec, attempts: [att0, att1] };
    const validRecords = new Map<string, Work>([[validWork.workId, validWork]]);
    const validRes = await searchEpisodesPrepared(host, validRecords, undefined, sWorker.id, {
      query: "EP3 redo",
      workId: validWork.workId,
      ranked: false,
    });
    const validEp = validRes.response.episodes[0] as WorkEpisode;
    const redoStage = validEp.stages.find((s) => s.attemptId === "att_valid_redo")!;
    expect(redoStage.retryOf).toBe(att0.id);
    expect(redoStage.redoReason).toBe("AUTHORIZED_RETRY_REASON");
  });

  function makeLiveSelectionFixture(opts: {
    viewImpl: (work: Work, actor: string, options: { assigneeAttemptId?: string }) => {
      attempts: Array<{
        id: string;
        inputCoverage: Array<{ coverage: "complete" | "partial" | "none" }>;
        checks?: Array<{ outputs: Array<{ verdict: "pass" | "flag" }> }>;
      }>;
    };
    omitAuthorAttA?: boolean;
  }) {
    const contract = {
      when: { fileAccess: "shared" },
      mode: "compare" as const,
      primary: "mA",
      review: "independent" as const,
      duties: [
        { member: "mA", responsibility: "Produce candidate A", tools: [] },
        { member: "mB", responsibility: "Produce candidate B", tools: [] },
      ],
      handoff: "independent",
      disagreement: "review",
      refuse: "never",
    };
    const policy: Policy = {
      members: ["mA", "mB"],
      contracts: [contract],
    };
    const version = {
      id: "ver_team_w22",
      kind: "team",
      topic: "w22-team",
      scope: { kind: "room", id: "r_1" },
      status: "active",
      content: JSON.stringify(policy),
    } as unknown as AssetVersion;

    const attA: Attempt = {
      id: "att_A",
      stepId: "step_A",
      stepRevision: 1,
      revision: 1,
      assignee: { sessionId: "mA", epoch: 1, membershipEpoch: 1 },
      createdAt: "2026-12-30T00:00:00.000Z",
      automatic: false,
      inputs: [],
      items: [{ ref: "output:att_A/answer", name: "answer", kind: "text", text: "Answer A" }],
    };
    const attB: Attempt = {
      id: "att_B",
      stepId: "step_B",
      stepRevision: 1,
      revision: 1,
      assignee: { sessionId: "mB", epoch: 1, membershipEpoch: 1 },
      createdAt: "2026-12-30T00:00:01.000Z",
      automatic: false,
      inputs: [],
      items: [{ ref: "output:att_B/answer", name: "answer", kind: "text", text: "Answer B" }],
    };
    const revAtt: Attempt = {
      id: "att_rev",
      stepId: "review",
      stepRevision: 1,
      revision: 1,
      assignee: { sessionId: "mRev", epoch: 1, membershipEpoch: 1 },
      createdAt: "2026-12-30T00:00:02.000Z",
      automatic: false,
      inputs: [
        { ref: "output:att_A/answer", name: "answer", kind: "text", text: "Answer A" },
        { ref: "output:att_B/answer", name: "answer", kind: "text", text: "Answer B" },
      ],
    };
    const teamData: TeamData = {
      version: version.id,
      hash: "h_w22",
      roster: "r_w22",
      facts: { fileAccess: "shared" },
      contract,
    };
    const work = {
      workId: "w_sel_1",
      rule: { id: "team", data: teamData },
      attempts: opts.omitAuthorAttA ? [attB, revAtt] : [attA, attB, revAtt],
    } as unknown as Pick<Work, "rule"> & { workId: string; attempts: Attempt[] };

    const workSvc = {
      evidence: { view: opts.viewImpl },
    } as unknown as WorkService;

    const reg = {
      host: {
        service: <T>(name: string): T | undefined => (name === "work" ? (workSvc as unknown as T) : undefined),
        store: {
          records: <T>() => new Map<string, T>(),
        },
      },
    } as unknown as Registry;

    return { reg, version, work, revAtt };
  }

  it("W22-DEFECT-02: liveCandidateEvidence returns undefined on missing authorAtt, missing receipt, or thrown evidence.view() so assigned_primary is preserved", () => {
    // (a) workSvc.evidence.view() throws for primary mA -> must NOT score mA as 0 and pick mB!
    const fThrow = makeLiveSelectionFixture({
      viewImpl: (_w, _actor, opts) => {
        if (opts.assigneeAttemptId === "att_A") throw new Error("transient_evidence_error");
        return {
          attempts: [{ id: "att_B", inputCoverage: [{ coverage: "complete" }], checks: [] }],
        };
      },
    });
    const resThrow = selection(fThrow.reg, fThrow.version, fThrow.work, fThrow.revAtt);
    expect(resThrow.recommended).toBe("output:att_A/answer");
    expect(resThrow.basis).toBe("assigned_primary");

    // (b) Missing receipt for mA in audit.attempts -> disables evidence ranking, preserves primary mA!
    const fNoReceipt = makeLiveSelectionFixture({
      viewImpl: (_w, _actor, opts) => ({
        attempts:
          opts.assigneeAttemptId === "att_A"
            ? []
            : [{ id: "att_B", inputCoverage: [{ coverage: "complete" }], checks: [] }],
      }),
    });
    const resNoReceipt = selection(fNoReceipt.reg, fNoReceipt.version, fNoReceipt.work, fNoReceipt.revAtt);
    expect(resNoReceipt.recommended).toBe("output:att_A/answer");
    expect(resNoReceipt.basis).toBe("assigned_primary");

    // (c) Missing authorAtt for mA -> disables evidence ranking, preserves primary mA!
    const fNoAuthor = makeLiveSelectionFixture({
      omitAuthorAttA: true,
      viewImpl: () => ({
        attempts: [{ id: "att_B", inputCoverage: [{ coverage: "complete" }], checks: [] }],
      }),
    });
    const resNoAuthor = selection(fNoAuthor.reg, fNoAuthor.version, fNoAuthor.work, fNoAuthor.revAtt);
    expect(resNoAuthor.recommended).toBe("output:att_A/answer");
    expect(resNoAuthor.basis).toBe("assigned_primary");
  });

  it("W22-DEFECT-03: grounded===true strictly dominates any ungrounded candidate and ungrounded winners never emit basis='evidence_grounded'", () => {
    // 1) Grounded minimal candidate strictly beats maximally padded ungrounded candidate.
    const groundedVsUngrounded = selectAnswer(
      ["ungrounded_padded", "grounded_minimal"],
      [],
      "m0",
      ["m0", "m1"],
      [
        { grounded: false, inputCoverage: 1.0, verifiedFacts: 20, independent: true, checkPasses: 10, checkFlags: 0 },
        { grounded: true, inputCoverage: 0.1, verifiedFacts: 1, independent: false, checkPasses: 0, checkFlags: 0 },
      ],
    );
    expect(groundedVsUngrounded).toEqual({ index: 1, basis: "evidence_grounded" });

    // 2) Even a grounded candidate with check flags still dominates an ungrounded candidate.
    const groundedWithFlags = selectAnswer(
      ["ungrounded_max", "grounded_flagged"],
      [],
      "m0",
      ["m0", "m1"],
      [
        { grounded: false, inputCoverage: 1.0, verifiedFacts: 20, independent: true, checkPasses: 10, checkFlags: 0 },
        { grounded: true, inputCoverage: 0.2, verifiedFacts: 1, independent: true, checkPasses: 1, checkFlags: 5 },
      ],
    );
    expect(groundedWithFlags).toEqual({ index: 1, basis: "evidence_grounded" });

    // 3) When all candidates are ungrounded, higher partial evidence wins with honest basis="evidence_partial" (NEVER "evidence_grounded").
    const ungroundedOnly = selectAnswer(
      ["partial_ungrounded", "empty_ungrounded"],
      [],
      "m1",
      ["m0", "m1"],
      [
        { grounded: false, inputCoverage: 0.5, verifiedFacts: 2 },
        { grounded: false, inputCoverage: 0, verifiedFacts: 0 },
      ],
    );
    expect(ungroundedOnly).toEqual({ index: 0, basis: "evidence_partial" });
  });

  it("W22-DEFECT-04: flagged/failing check outputs penalize candidate score so 2-pass/8-fail (20%) never beats 1-pass/0-fail (100%)", () => {
    // Live selection() path through liveCandidateEvidence():
    const fChecks = makeLiveSelectionFixture({
      viewImpl: (_w, _actor, opts) => {
        if (opts.assigneeAttemptId === "att_A") {
          return {
            attempts: [
              {
                id: "att_A",
                inputCoverage: [{ coverage: "complete" }],
                checks: [{ outputs: [{ verdict: "pass" }] }],
              },
            ],
          };
        }
        return {
          attempts: [
            {
              id: "att_B",
              inputCoverage: [{ coverage: "complete" }],
              checks: [
                {
                  outputs: [
                    { verdict: "pass" },
                    { verdict: "pass" },
                    ...Array.from({ length: 8 }, () => ({ verdict: "flag" as const })),
                  ],
                },
              ],
            },
          ],
        };
      },
    });
    const resLive = selection(fChecks.reg, fChecks.version, fChecks.work, fChecks.revAtt);
    expect(resLive.recommended).toBe("output:att_A/answer");
    expect(resLive.basis).toBe("evidence_grounded");

    // Direct selectAnswer() checks:
    // (a) 1-pass/0-fail strictly beats 2-pass/8-fail even when mostly-failing is primary.
    const cleanBeatsMostlyFailing = selectAnswer(
      ["mostly_failing_primary", "clean_100pct"],
      [],
      "m0",
      ["m0", "m1"],
      [
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 2, checkFlags: 8 },
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 1, checkFlags: 0 },
      ],
    );
    expect(cleanBeatsMostlyFailing).toEqual({ index: 1, basis: "evidence_grounded" });

    // (b) Clean unflagged (0-pass/0-fail) beats flagged (2-pass/1-fail).
    const unflaggedBeatsFlagged = selectAnswer(
      ["flagged_primary", "unflagged_clean"],
      [],
      "m0",
      ["m0", "m1"],
      [
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 2, checkFlags: 1 },
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 0, checkFlags: 0 },
      ],
    );
    expect(unflaggedBeatsFlagged).toEqual({ index: 1, basis: "evidence_grounded" });

    // (c) More clean passes (2-pass/0-fail) beats fewer clean passes (1-pass/0-fail).
    const moreCleanPassesWins = selectAnswer(
      ["one_pass_primary", "two_pass_clean"],
      [],
      "m0",
      ["m0", "m1"],
      [
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 1, checkFlags: 0 },
        { grounded: true, inputCoverage: 1, verifiedFacts: 1, independent: true, checkPasses: 2, checkFlags: 0 },
      ],
    );
    expect(moreCleanPassesWins).toEqual({ index: 1, basis: "evidence_grounded" });
  });
});
