import { v1 } from "../../__tests__/fixtures/team-policy.js";
import { storeArtifact } from "../artifacts.js";
import { it, expect } from "vitest";
import {
  roomId, builder, reviewer, lead, rt, call, get, restart, report, adoptTeam, launch,
} from "../../__tests__/fixtures/learning.js";

it("binds exact room evidence to all team seats and never lets a shared source compete as an answer", async () => {
  const { v } = await adoptTeam();
  const source = await call("work_start", {
    roomId, assignee: builder, objective: "Signed export", effect: "local",
    requiredItems: ["answer"], idempotencyKey: "prior",
  });
  const read = (workId: string, actor = "user") => call("work_get", { workId }, actor);
  await call("work_submit", { workId: source.workId, attemptId: source.attemptId,
    items: [{ name: "answer", text: "legacy: 10.02" }], idempotencyKey: "post" }, builder);
  const prior = await read(source.workId);
  await call("work_accept", { workId: prior.workId, expectedRevision: 1, selection: prior.selection,
    note: "Confirmed" });
  const acceptanceId = (await read(source.workId)).accepted.id;
  const publish = async (readers: string[]) => {
    const selection = { workId: prior.workId, acceptanceId, ref: prior.steps[0].attempt.items[0].ref, readers, roomId };
    const { preview } = await call("work_publish_preview", selection);
    return (await call("work_publish", { ...selection, preview, idempotencyKey: "share" + readers.length })).releaseId;
  };
  const excluded = { releaseId: await publish([builder, lead]) };
  const inputs = [{ releaseId: await publish([builder, lead, reviewer]), requireCurrent: true }];
  const request = { version: v.id, objective: "Review refund", autoDispatch: true, inputs };
  await expect(call("team_preview", { ...request, inputs: [excluded] })).rejects.toThrow("input_unavailable");
  await expect(call("team_preview", { ...request, inputs: [...inputs, ...inputs] })).rejects.toThrow("duplicate_input");
  await expect(call("team_preview", { ...request, inputs: [{ ...inputs[0], check: { kind: "sha256" } }] }))
    .rejects.toThrow("invalid_hash_rule");
  const plan = await call("team_preview", request);
  expect(plan.materials).toMatchObject([{ name: "answer", bytes: 13 }]);
  expect(JSON.stringify(plan)).not.toContain("legacy: 10.02");
  expect(rt.bus.deliveries).toHaveLength(1);
  const launch = { ...request, preview: plan.preview, idempotencyKey: "reuse" };
  await expect(call("team_start", { ...launch, inputs: [] })).rejects.toThrow("preview_changed");
  const { workId } = await call("team_start", launch);
  expect((await call("team_start", launch)).replayed).toBe(true);
  expect(rt.bus.deliveries).toHaveLength(3);
  for (const actor of [builder, lead]) {
    const step = (await read(workId, actor)).steps[0];
    expect(step.resources).toBeUndefined();
    expect(step.attempt.inputs.map((i: {ref: string}) => i.ref)).toEqual([inputs[0]!.releaseId]);
    await call("work_submit", { ...step.submission.arguments,
      items: [{name: "answer", text: actor === builder ? "10.02" : "1002"}] }, actor);
  }
  restart();
  const step = (await read(workId, reviewer)).steps[0];
  const refs = step.attempt.inputs.map((i: {ref: string}) => i.ref);
  const candidates = refs.slice(1);
  const team = step.resources[0];
  expect(team.refs).toEqual(candidates);
  expect(JSON.parse(team.content)).toMatchObject({ recommended: candidates[0], basis: "roster_tiebreak" });
  const submit = (selection: string) => call("work_submit", { ...step.submission.arguments, usedResources: [v.id],
    items: [{ name: "selection", text: selection }, { name: "rationale", text: "Signed decimal value" }] }, reviewer);
  await expect(submit(refs[0])).rejects.toThrow("unknown_selection");
  await submit(candidates[0]);
  const score = { workId, attemptId: step.current, candidates, expected: "10.02" };
  expect((await call("team_score", { ...score, candidates: refs })).status).toBe("unknown");
  expect(await call("team_score", score)).toMatchObject({ candidate: true, loss: 0 });
  const selection = (await read(workId)).selection;
  await call("work_accept", { workId, expectedRevision: 1, selection, note: "Verified" });
  await call("work_withdraw", { releaseId: inputs[0]!.releaseId });
  await expect(call("team_start", { ...launch, idempotencyKey: "late" })).rejects.toThrow("input_unavailable");
  expect((await read(workId)).acceptances.at(-1).status).toBe("suspended");
  expect((await read(prior.workId)).accepted.id).toBe(acceptanceId);
  expect((await call("team_score", score)).status).toBe("unknown");
  expect(rt.bus.deliveries).toHaveLength(4);
});

it("revalidates the exact post and attachment before any team work can be created", async () => {
  const { v } = await adoptTeam();
  const file = storeArtifact(rt, { content: Buffer.from("private"), name: "proof.txt", mime: "text/plain", conversationId: roomId });
  const { message } = await rt.bus.send({ conversationId: roomId, senderId: "user", target: { kind: "room", id: roomId },
    text: "Current text", artifactIds: [file.id], idempotencyKey: "evidence" });
  const text = { messageId: message.id, revision: message.revision };
  const fileInput = { ...text, artifactId: file.id };
  const req = { version: v.id, objective: "Review refund", autoDispatch: true, inputs: [text, fileInput] };
  const { preview, materials } = await call("team_preview", req);
  expect(materials).toMatchObject([{ name: "message" }, { name: file.originalName, bytes: 7 }]);
  await expect(call("team_preview", { ...req, inputs: [{ ...fileInput, artifactId: "other" }] })).rejects.toThrow("input_unavailable");
  await expect(call("team_start", { ...req, preview, inputs: [fileInput, text], idempotencyKey: "reordered" }))
    .rejects.toThrow("preview_changed");
  await rt.bus.reviseMessage({ messageId: message.id, actorId: "user", text: "New text" });
  await expect(call("team_start", { ...req, preview, idempotencyKey: "stale" })).rejects.toThrow("input_unavailable");
  expect(rt.bus.deliveries).toHaveLength(0);
  expect(await call("work_list", { roomId })).toHaveLength(0);
});

it("real independent assignments, exact read receipts, a separate selection, independent scoring, withdrawal and no hidden replay", async () => {
  const { v, cases } = await adoptTeam();
  expect(rt.bus.deliveries).toHaveLength(0);
  const workId = await launch(v);
  const read = (actor: string) => call("work_get", { workId }, actor);
  expect(rt.bus.deliveries).toHaveLength(2);
  for (const [actor, value] of [
    [builder, "10.02"],
    [lead, "1002"],
  ] as const) {
    const work = await read(actor);
    expect(work.steps).toHaveLength(1);
    const step = work.steps[0];
    expect(step.resources).toBeUndefined();
    await call(
      "work_submit",
      { workId, attemptId: step.current, idempotencyKey: actor, items: [{ name: "answer", text: value }] },
      actor,
    );
  }
  expect(rt.bus.deliveries).toHaveLength(3);
  restart();
  await rt.modules.tick();
  const step = (await read(reviewer)).steps[0];
  expect(step.attempt.inputs.map((i: any) => i.text)).toEqual(["10.02", "1002"]);
  const candidates = step.attempt.inputs.map((i: any) => i.ref);
  expect(step.resources[0]).toMatchObject({ readWith: "keelbay_work_open", refs: candidates });
  expect(step.resourceNotice).not.toContain("keelbay_read({ref})");
  const choice = step.resources.find((r: any) => r.kind === "team");
  expect(JSON.parse(choice.content)).toMatchObject({ recommended: candidates[1], basis: "assigned_primary" });
  const select = (ref: string) =>
    call(
      "work_submit",
      {
        workId,
        attemptId: step.current,
        idempotencyKey: "pick",
        items: [
          { name: "selection", text: ref },
          { name: "rationale", text: "Check the legacy unit conversion" },
        ],
        consumed: candidates,
        usedResources: [v.id],
      },
      reviewer,
    );
  await expect(select("other:version")).rejects.toThrow("unknown_selection");
  await select(candidates[1]);
  const score = (overrides: object = {}) =>
    call("team_score", { workId, attemptId: step.current, candidates, expected: "1002", ...overrides });
  expect(await score()).toMatchObject({ status: "scored", loss: 0, candidate: true });
  for (const override of [
    { expected: undefined },
    { attemptId: "obsolete" },
    { candidates: candidates.slice().reverse() },
    { candidates: ["revoked", candidates[1]] },
  ])
    expect(await score(override)).toEqual({ status: "unknown", loss: null });
  const w = await read("user");
  expect(w.state).toBe("awaiting_acceptance");
  await call("work_accept", {
    workId,
    attemptIds: w.steps.map((s: any) => s.current),
    expectedRevision: 1,
    note: "Verified 1002",
    idempotencyKey: "accept",
  });
  expect((await report(v, "team")).observations).toMatchObject({ supplied: 1, declared: 1, accepted: 1 });
  await call("context_revoke", { grantId: cases[0] });
  expect((await get(v.id)).active).toBe(false);
  expect((await read("user")).accepted).toBeUndefined();
  expect((await score()).loss).toBeNull();
  expect(rt.bus.deliveries).toHaveLength(3);
});

it.each([false, true])("per-answer decisions bind actual originals, survive restart and expire with support (same text: %s)", async identical => {
  const { v, cases } = await adoptTeam();
  const args = { version: v.id, facts: v1, objective: "verify legacy refund", autoDispatch: true };
  const options = { ...args, requireCandidateReview: true, withholdRecommendation: true };
  const preview = await call("team_preview", options);
  const start = { ...options, preview: preview.preview, idempotencyKey: "per-answer" };
  await expect(call("team_start", { ...start, requireCandidateReview: false })).rejects.toThrow("preview_changed");
  const { workId } = await call("team_start", start);
  const read = async (actor = "user") => call("work_get", { workId }, actor);
  const wrong = ["first", "second"].map(ref => ({ ref, eligible: true, reason: "Checked" }));
  for (const actor of [builder, lead]) {
    const step = (await read(actor)).steps[0];
    const req = { ...step.submission.arguments, items: [{ name: "answer", text: actor === lead && !identical ? "10.02" : "1002" }] };
    await expect(call("work_submit", { ...req, candidateReviews: wrong }, actor)).rejects.toThrow("candidate_reviews_not_supported");
    await call("work_submit", req, actor);
  }
  restart();
  await rt.modules.tick();
  const step = (await read(reviewer)).steps[0];
  expect(step.submission.requiredDecision).toBe("candidateReviews");
  const service = rt.modules.service<import("../modules/work.js").WorkService>("work")!;
  const omit = service.assignmentOmissions(reviewer, step.current);
  expect(omit).toEqual({
    keelbay_work_submit: ["changeRequests", "reviewGap", "attestations", "blindDigest"],
    keelbay_work_open: ["table"],
    keelbay_work_get: ["includeHistory", "historyOffset", "historyLimit"],
  });
  expect(service.assignmentOmissions(lead, step.current)).toBeUndefined();
  for (const allowed of [undefined, ["keelbay_work_submit"]]) {
    const tools = rt.modules.catalog(reviewer, allowed, "agent", omit).tools;
    const schema = tools.find(t => t.name === "keelbay_work_submit")!.inputSchema;
    expect(schema.properties).toHaveProperty("candidateReviews");
    expect(schema.properties).not.toHaveProperty("changeRequests");
    expect(schema.properties).not.toHaveProperty("reviewGap");
  }
  const candidates: string[] = step.resources[0].refs;
  const reviews = candidates.map((ref, i) => ({ ref, eligible: !identical && i === 1, reason: "Owner-only note " + i }));
  const req = {
    ...step.submission.arguments, usedResources: [v.id],
    items: [{ name: "selection", text: identical ? "none" : candidates[1] }, { name: "rationale", text: "Checked the conversion." }],
  };
  const submit = (candidateReviews = reviews, text = req.items[0]!.text) =>
    call("work_submit", { ...req, candidateReviews, items: [{ name: "selection", text }, req.items[1]] }, reviewer);
  await expect(call("work_submit", req, reviewer)).rejects.toThrow("candidate_reviews_required");
  await expect(call("work_submit", { ...req, reviewGap: "skip selection" }, reviewer))
    .rejects.toThrow("review_gap_not_supported");
  await expect(submit([reviews[0]!, reviews[0]!])).rejects.toThrow("review_each_candidate_once");
  await expect(submit(wrong)).rejects.toThrow("review_each_candidate_once");
  await expect(submit(reviews, candidates[0])).rejects.toThrow("ineligible_selection");
  if (identical)
    await expect(submit([reviews[0]!, { ...reviews[1]!, eligible: true }])).rejects.toThrow("conflicting_candidate_reviews");
  expect((await read()).steps.at(-1).attempt.candidateReviews).toBeUndefined();
  await submit();
  await submit();
  const owner = await read();
  expect(owner.steps.at(-1).attempt.candidateReviews).toEqual(reviews);
  expect(JSON.stringify(await read(builder))).not.toContain("Owner-only note");
  expect(owner.candidateChoices).toBeUndefined();
  const key = { workId, attemptId: step.current, candidates };
  const marks = reviews.map(({ ref, eligible }) => ({ ref, eligible, points: 90 }));
  const score = (entries: object[]) => call("team_score", { ...key, assessment: { criterion: "Accuracy", marks: entries } });
  expect((await score([marks[0]!, { ...marks[1]!, eligible: undefined }])).status).toBe("unknown");
  if (identical) expect((await score([marks[0]!, { ...marks[1]!, eligible: true }])).status).toBe("unknown");
  const result = await score(marks.slice().reverse());
  const decision = identical ? "declinedNoneEligible" : "selectedEligible";
  expect(result).toMatchObject({ decision, eligible: [false, !identical], loss: identical ? null : 0 });
  expect(await score(marks)).toEqual(result);
  await expect(score(marks.map(m => ({ ...m, eligible: true })))).rejects.toThrow("score_already_recorded");
  await call("work_accept", { workId, expectedRevision: 1, selection: owner.selection, note: "Accept the independent decision" });
  restart();
  const current = await read();
  expect(await call("team_outcome", key)).toEqual(result);
  const catalog = (await call("work_results", { collection: "accepted" })).results;
  const labels = identical ? ["none_selected", "none_selected"] : ["not_selected", "selected"];
  expect(candidates.map(ref => current.candidateChoices[ref])).toEqual(labels);
  expect(catalog.map((r: { candidateChoice?: string }) => r.candidateChoice).filter(Boolean)).toEqual(labels);
  expect(JSON.stringify(catalog)).not.toContain("Owner-only note");
  const selection = { roomId, workId, acceptanceId: current.accepted.id, ref: candidates[0], readers: [lead] };
  const share = await call("work_publish_preview", selection);
  await call("work_publish", { ...selection, preview: share.preview, idempotencyKey: "explicit" });
  await expect(call("work_releases", { roomId }, lead)).rejects.toThrow("purpose_denied");
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: false, accept: false });
  const list = await call("work_releases", { roomId }, lead);
  expect(list).toHaveLength(1);
  expect(JSON.stringify(list)).not.toMatch(/candidateChoice|candidateReviews|eligible|Owner-only note/);
  expect((await call("work_results", { collection: "shared" })).results[0]).toMatchObject({
    ref: candidates[0], candidateChoice: labels[0],
  });
  const activity = (await report(v, "team")).activity;
  expect(activity.reviewed).toBe(0);
  const group = activity.perCandidate.withheld;
  expect(group.ratings).toMatchObject({
    accepted: 1, decisions: { [decision]: 1 },
    recommendations: { eligible: identical ? 0 : 1, ineligible: identical ? 1 : 0, declinedNoneEligible: identical ? 1 : 0 },
    judgments: { answers: 2, approvedIneligible: 0, rejectedEligible: 0 },
  });
  expect(group.recent[0].assessment).toEqual({
    decision, recommendedEligible: !identical, judgmentsCompared: group.ratings.judgments,
  });
  expect(JSON.stringify(group)).not.toMatch(/Owner-only note|Accuracy/);
  await call("context_revoke", { grantId: cases[0] });
  expect(await call("team_outcome", key)).toEqual({ status: "unknown", loss: null });
  expect((await read()).candidateChoices).toBeUndefined();
  expect((await call("work_results", { collection: "accepted" })).results).toEqual([]);
  expect((await call("work_results", { collection: "shared" })).results[0].candidateChoice).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(3);
});
