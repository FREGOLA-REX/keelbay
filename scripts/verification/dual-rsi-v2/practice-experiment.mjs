// Operator-authorized output handoffs and diagnostic sharing. No corpus, grader, model prompt or answer access.
import assert from "node:assert/strict";

function validateSeats(rt, approval) {
  assert.ok(["outputs", "shared"].includes(approval.mode) && approval.reason?.trim(), "invalid_practice_review");
  const seats = approval.roster.map(({ id, provider, nativeIdentity }) => {
    const session = rt.bus.sessions.get(id);
    assert.ok(session && nativeIdentity && session.provider === provider && session.nativeIdentity === nativeIdentity,
      "practice_reader_changed");
    return rt.modules.bind(approval.scope.id, id).sessionId;
  });
  assert.ok(new Set(seats).size === seats.length, "duplicate_practice_reader");
  return seats;
}

export async function validateReview(rt, version, approval, pin) {
  assert.equal(approval.versionId, version.id);
  assert.equal(approval.hash, version.hash);
  assert.deepEqual(approval.scope, version.scope);
  const readers = version.readers.map(r => r.id);
  const seats = validateSeats(rt, approval);
  assert.ok(readers.every(r => seats.includes(r)) && seats.length > readers.length);
  // Validate against the actual trained workspace, not the clean trial's
  // mount receipt. A trial copy is never evidence of source eligibility.
  const view = await rt.modules.call("user", "keelbay_practice_outputs_preview", pin);
  assert.ok(seats.every(id => readers.includes(id) || view.eligible.includes(id)), "practice_source_denied");
}

export async function installReviewedPractice(rt, source, meta, approval, pin, grant) {
  const seats = validateSeats(rt, approval);
  assert.deepEqual(JSON.parse(source.content), meta.method);
  assert.deepEqual(source.scope, meta.scope);
  const readers = source.readers.map(r => r.id);
  assert.deepEqual(readers, meta.readers.map(r => r.id));
  const call = (tool, args) => rt.modules.call("user", "keelbay_" + tool, args);
  if (approval.mode === "outputs") {
    const pinned = pin(source);
    const { preview } = await call("practice_outputs_preview", pinned);
    const recipients = seats.filter(id => !readers.includes(id));
    const active = await call("practice_outputs", { ...pinned, preview, recipients, reason: approval.reason });
    assert.deepEqual(active.readers.map(r => r.id), readers);
    assert.deepEqual(active.workOutputRecipients.slice().sort(), recipients.sort());
    return { readers, method: meta.method };
  }

  // A separate publication experiment, not a second copy of the private
  // method. The template contains only the reviewed rules and their scope.
  assert.ok(!meta.method.verifier && !meta.method.execution?.length, "practice_not_portable");
  const method = meta.method.kind === "skill" ? meta.method : {
    ...meta.method, kind: "skill", references: [{ title: meta.topic, body: meta.method.applies }],
  };
  const grants = await grant(rt, meta.scope.id, "Reviewed method " + meta.hash, seats, "reviewed-skill");
  await call("asset_decide", { ...pin(source), action: "withdraw", reason: approval.reason });
  const candidate = await call("individual_propose", { topic: meta.topic, method, grants, scope: meta.scope });
  const shared = await call("asset_decide", { ...pin(candidate), action: "adopt", reason: approval.reason });
  assert.equal(shared.active, true);
  assert.deepEqual(shared.readers.map(r => r.id), seats.slice().sort());
  return { readers: seats.slice().sort(), method };
}

export function practiceEvidence(evidence, steps, active) {
  const receipts = [];
  for (const attempt of evidence.attempts) {
    const step = steps.find(s => s.attempt?.id === attempt.id);
    const actor = typeof step?.assignee === "string" ? step.assignee : step?.assignee?.sessionId;
    for (const v of active) {
      const attr = attempt.attribution?.find(a => a.version === v.id);
      if (attr?.supplied) assert.ok(v.readers.some(r => r.id === actor), "practice_supply_wrong_seat");
      receipts.push({
        actor, step: step?.id, attempt: attempt.id, version: v.id, kind: v.kind,
        supplied: !!attr?.supplied, readComplete: !!attr?.readComplete,
        declared: !!attr?.declared, channels: attr?.channels ?? [],
      });
    }
  }
  return receipts;
}
