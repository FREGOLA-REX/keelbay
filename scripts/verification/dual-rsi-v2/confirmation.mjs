// Check the original and independently registered panels against their own designs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertTier2Approval } from "../shared/budget-coordinator.mjs";
import { REPORT_A_TASKS } from "./report-a-corpus.mjs";
import { CONTRAST_TASKS } from "./report-b-corpus.mjs";
import { main, controls, specimens } from "./confirmation-corpus.mjs";

export const arms = ["strong", "indOnly", "staticTeam", "staticInd", "teamOnly", "both"];
export const comparison = ["staticTeam", "teamOnly", "both"];

// A composite run must use its own Report A, independent of CLI/environment
// defaults for standalone evaluation. Carry the checked contents to Report B.
export function nextEvaluation({ tier, env, train, negControls, evalA }) {
  if (!assertTier2Approval({ phase: "all", tier, env, argv: [] }).tier2Approved)
    return { tier2SkippedReason: tier !== 2 ? "tier_1_only" : "KEELBAY_TIER2_APPROVED_not_1" };
  for (const [stage, result] of Object.entries({ train, negControls, evalA })) {
    if (result?.executionOk !== true || result.gatePassed !== true || result.gateFailures?.length !== 0) {
      const why = (Array.isArray(result?.gateFailures) && result.gateFailures.join(",")) || stage;
      return { tier2SkippedReason: `tier1_gate_failed:${why}` };
    }
  }
  assert.ok(evalA.outFile, "tier1_report_required");
  return assertTier2Approval({ phase: "eval-b", tier, env, argv: [`--tier1-report=${evalA.outFile}`] });
}

export function confirmationPlan({ phase, tier, grant, diagnostic, arms }) {
  assert.ok((phase === "eval-a" && tier === 1) || (phase === "eval-b" && tier === 2), "confirmation_tier");
  assert.ok(!diagnostic && !arms && grant?.mode === "outputs", "full_output_panel_required");
  const digest = createHash("sha256").update(JSON.stringify({ main, controls, specimens, grant })).digest("hex");
  return { main, controls, digest };
}

const design = ({ id, family, quadrant }) => ({ id, family, quadrant });

// Bind the same strict JSON / no-skill endpoint to the corresponding independent item.
export function analyzeConfirmation(rows, stats) {
  assert.deepEqual(rows.map(design), main.map(design));
  const protectedTasks = main.filter(t => t.independentProtectionAssertion);
  assert.equal(protectedTasks.length, 1);
  return stats.evaluateReportA(rows, protectedTasks[0].id);
}

export function verifyPromotion(record, plan, binding, stats) {
  assert.ok(record?.mode === "live" && record.gatePassed === true && record.executionOk === true &&
    record.contrastPassed === true && record.keelbayHomeUntouched === true, "incomplete_confirmation");
  assert.ok(!record.diagnosticRemainder, "diagnostic_not_promotable");
  assert.deepEqual(record.gateFailures, []);
  assert.equal(record.confirmation, plan?.digest, "confirmation_changed");
  assert.deepEqual(record.checkpointBinding, binding, "confirmation_binding_changed");
  const expectedControls = plan ? controls : CONTRAST_TASKS;
  assert.deepEqual(record.contrastResults.map(r => r.id), expectedControls.map(t => t.id));
  assert.ok(record.contrastResults.every(r => r.both?.passed && r.both.structurePassed && r.both.codePassed &&
    comparison.every(a => r[a] && !r[a].infraError)), "missing_confirmation_controls");
  for (const row of record.taskResults) {
    assert.ok(arms.every(a => row[a] && typeof row[a].passed === "boolean" && row[a].infraError === false),
      "incomplete_confirmation_arm");
  }
  if (!plan) assert.deepEqual(record.taskResults.map(design), REPORT_A_TASKS.map(design));
  const measured = plan ? analyzeConfirmation(record.taskResults, stats) : stats.evaluateReportA(record.taskResults);
  assert.ok(measured.gatePassed, "confirmation_gate_failed");
  assert.deepEqual(measured, record.report, "report_drift");
}

// Never reconstruct paid seats from an incomplete or unrelated checkpoint.
// A changed send identifier, output path or a missing --resume cannot reset payment history.
export function verifyResume(keys, rows, signature, settlements) {
  const expected = new Map(keys.map(key => [key, new Map()]));
  assert.equal(keys.length, expected.size);
  const billed = new Map(keys.map(key => [key.replace(/^[^:]+:/, "dual-rsi-v2:"), expected.get(key)]));
  for (const bill of settlements) {
    const parts = bill.operation?.split(":");
    if (parts?.length !== 5) continue;
    const trial = billed.get(parts.slice(0,4).join(":"));
    if (!trial) continue;
    assert.ok(!bill.unknown && !trial.has(bill.id), "unresolved_or_duplicate_receipt");
    trial.set(bill.id, parts[4]);
  }
  const complete = new Map();
  for (const row of rows) {
    const key = `${row.phase}:${row.taskId}:${row.arm}:r${row.repeat}`;
    assert.ok(row.key === key && expected.has(key) && !complete.has(key), "invalid_checkpoint_key");
    assert.ok(row.checkpointSignature === signature && !row.infraError && !row.result?.infraError, "invalid_checkpoint");
    const receipts = row.result.stepReceipts;
    assert.ok(receipts?.length > 0 && !row.result.routingRejected, "missing_seat_receipt");
    for (const receipt of receipts) {
      const bills = expected.get(key);
      assert.ok(bills.get(receipt.reservation) === receipt.step && bills.delete(receipt.reservation), "seat_not_paid");
    }
    complete.set(key, row);
  }
  for (const [key, remaining] of expected) assert.equal(remaining.size, 0, "uncheckpointed_charge:" + key);
  return complete;
}

// Build the exclusion set only from the real ledger. Exclude the whole
// trial if even one of its seats was paid, interrupted, or is unconfirmed.
export function diagnosticRemainder(ledger) {
  assert.ok(!ledger.tripped && Object.keys(ledger.reserved).length === 0, "active_ledger");
  return new Set(ledger.settlements.flatMap(({ id }) => {
    if (!id.startsWith("dual-rsi-v2:")) return [];
    const [, task, arm, repeat, seat] = id.split(":");
    assert.ok(task && arm && repeat && seat, "invalid_charge_identity");
    return [`${task}:${arm}:${repeat}`];
  }));
}

// The coordinator reserves the entire negotiated envelope. Leave ten seconds
// for process teardown and durable settlement before the per-call deadline.
export function seatSeconds(durationMs) {
  const seconds = Math.floor(durationMs / 1000) - 10;
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0, "insufficient_settlement_window");
  return seconds;
}
