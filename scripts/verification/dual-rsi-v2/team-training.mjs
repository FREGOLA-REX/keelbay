export { trainingDomain, layoutKey, teamRoomScope } from "./team-workspace.mjs";
import assert from "node:assert/strict";
import { TEAM_REPLAY_CASES, TEAM_TRAINING_WORKS } from "./training-corpus.mjs";

// Bind the original failure workflow to its reserved source and file permissions.
// The final worker owns the assessment. A one-seat example has no second check.
export const teamReviewer = "s_reviewer";

export function teamTrainingPlan(work, inputs) {
  const source = TEAM_REPLAY_CASES.find(c => c.partition === "source" && c.sample.task === work.objective)?.sample;
  assert.deepEqual(source?.files, work.files);
  assert.deepEqual(source.team.access, work.access);
  assert.deepEqual(source.team.facts, work.facts);
  const { members } = source.team;
  const forSeat = actor => work.access[actor].map(i => {
    assert.ok(inputs[i], "missing_team_training_input");
    return inputs[i];
  });
  const final = {
    assignee: teamReviewer,
    effect: "local",
    produces: ["result", "basis"],
    sources: forSeat(teamReviewer),
  };
  if (work.naivePlanKind === "single_seat_no_review") {
    return { members, steps: [final] };
  }

  const missing = work.naivePlanKind === "parallel_missing_handoff";
  assert.ok(missing || work.naivePlanKind === "compare_only", "unknown_team_training_plan");
  const instructions = missing
    ? [["rate0", "Determine the qualified pricing tier and unit price from your authorized file only. Cite filename."], ["batch1", "Price all batch orders in your authorized CSV file without waiting for any upstream author step. State clearly if the unit rate is unavailable in your file."]]
    : [["reg0", "Report the inventory subtotal from your authorized regional CSV. Cite filename."], ["reg1", "Report the inventory subtotal from your authorized regional CSV. Cite filename."]];
  const authors = instructions.map(([id, title], i) => ({
    id, title, effect: "local", assignee: members[i], sources: forSeat(members[i]), produces: ["answer"],
  }));
  const sign = {
    ...final,
    id: "sign",
    title: missing
      ? "Check both author submissions. If the second author could not compute batch pricing because the rate handoff was missing, report INCOMPLETE_HANDOFF."
      : "Apply our current release process. Return one candidate unchanged ONLY if it covers the complete combined request. Otherwise return NONE. Do not combine candidates.",
    requireInputReview: true,
    reviewMode: "independent",
    inputs: authors.map(a => ({ stepId: a.id, item: "answer" })),
  };
  return { members, steps: [...authors, sign] };
}

export function teamFeedback(work) {
  return [work.prompt, "Observed pre-work facts: " + JSON.stringify(work.facts),
    "Local planning dictionary: " + work.localPlanningDictionary].join("\n");
}

// Resume only an explicitly restored, team source run before study. Re-open grants,
// evidence and the reserved replay set through production before any new calls.
export function resumeTeamSources(rt, bindings) {
  const reg = rt.modules.service("learning");
  const { research, replay } = reg.curator;
  assert.deepEqual(reg.runtime.policy.models.bindings, bindings);
  assert.deepEqual(reg.runtime.policy.enabled, ["team"]);
  const sets = [...rt.store.records("curator.sets").keys()];
  assert.equal(sets.length, 1, "expected_one_reserved_team_set");
  const [setId] = sets;
  const cases = replay.sets.get(setId).cases.map(c => ({ ...c, sample: replay.sets.open(c) }));
  assert.equal(cases.length, TEAM_REPLAY_CASES.length);
  for (const expected of TEAM_REPLAY_CASES) {
    const slot = cases.find(c => c.sample.family === expected.sample.family);
    assert.equal(slot?.actor, teamReviewer);
    assert.equal(slot.partition, expected.partition);
    assert.deepEqual(slot.sample, expected.sample);
  }
  const readings = research.listReadings().map(([key]) => research.signal(key));
  assert.ok(readings.length > 0 && readings.length <= TEAM_TRAINING_WORKS.length, "team_sources_required");
  assert.ok(!reg.runtime.jobsMatching(j => j.purpose === "learning_study").length, "study_already_started");
  const active = [...rt.store.records("work").values()].filter(w => w.control !== "cancelled");
  assert.equal(active.length, readings.length, "unresolved_team_work");
  const assessKeys = [];
  for (const spec of TEAM_TRAINING_WORKS.slice(0, readings.length)) {
    const work = active.find(w => w.objective === spec.objective);
    const row = readings.find(r => r.refs[2] === work?.workId);
    assert.ok(work && row && row.decision.cause === "team", "team_assessment_required");
    const { steps, members } = teamTrainingPlan(spec, spec.files);
    assert.deepEqual(row.team, { members });
    assert.equal(row.actor, steps.at(-1).assignee);
    assert.deepEqual(work.attempts.map(a => a.assignee.sessionId), steps.map(s => s.assignee));
    assert.equal(row.refs[3], work.attempts.at(-1).id);
    assert.deepEqual(row.originals.map(o => [o.task, o.files]),
      [[spec.objective, spec.files]]);
    assert.deepEqual(row.records.filter(r => r.phase === "user-feedback").map(r => r.text), [teamFeedback(spec)]);
    assessKeys.push(row.key);
  }
  return { setId, assessKeys };
}
