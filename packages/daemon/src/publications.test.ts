import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { storeArtifact } from "./artifacts.js";
import { sha } from "./modules/publications.js";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";

let rt: DaemonRuntime, dir: string;
const roomId = "room_dev",
  builder = "s_builder",
  reviewer = "s_reviewer",
  lead = "s_lead";
const call = async (name: string, input: object, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + name, input);
const get = (workId: string, actor = "user") => call("work_get", { workId }, actor);
const proof = (workId: string) => call("work_evidence", { workId });
const graph = (steps: object[]) => ({
  roomId,
  objective: "Refund compatibility",
  autoDispatch: true,
  idempotencyKey: "plan",
  steps,
});
const item = (name: string, text: string) => ({ name, text });
const build = { id: "build", title: "Produce", effect: "local", assignee: builder, produces: ["A", "B"] };
const consume = (name: string, assignee: string, check?: object) => ({
  id: "use" + name,
  title: "Review " + name,
  effect: "local",
  assignee,
  produces: ["feedback"],
  inputs: [{ stepId: "build", item: name, check }],
});
const define = (steps: object[]) => call("plan_set", graph(steps));
const request = (workId: string, attemptId: string, items: object[], consumed: string[] = []) => ({
  workId,
  attemptId,
  items,
  consumed,
  idempotencyKey: "return-" + attemptId,
});
const deliver = (workId: string, a: string, items: object[], actor = builder, refs?: string[]) =>
  call("work_submit", request(workId, a, items, refs), actor);
const base = (workId: string, idempotencyKey: string, expectedRevision = 1) => ({
  workId,
  idempotencyKey,
  expectedRevision,
});
const redo = (workId: string, retryOf: string) =>
  call("work_dispatch", { ...base(workId, "redo-" + retryOf), stepId: "build", retryOf, reason: "Revise contract A" });
const open = (workId: string, attemptId: string, ref: string, actor = reviewer, offset = 0) =>
  call("work_open", { workId, attemptId, ref, offset }, actor);
const file = (name: string, bytes: Buffer, actor = builder) =>
  storeArtifact(rt, {
    content: bytes,
    name,
    mime: "text/plain",
    sender: rt.bus.sessions.get(actor)!,
    conversationId: roomId,
  });
function close() {
  rt.modules.close();
  rt.store.close();
}
async function restart() {
  close();
  rt = createRuntime({ native: () => [], hydrate: true });
  await rt.modules.tick();
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "keelbay-publication-"));
  vi.stubEnv("KEELBAY_HOME", join(dir, "daemon"));
  rt = createRuntime({ native: () => [] });
  await seedDemoRoom(rt);
  rt.persist();
});
afterEach(() => {
  close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const buildRule = { kind: "build_passed", testedVersion: "rev-551", environment: "ci-linux", checker: "test-refunds" };
const report = (outcome: string) => ({
  name: "A",
  kind: "report",
  text: "Compilation report",
  report: {
    outcome,
    testedVersion: "rev-551",
    environment: "ci-linux",
    checker: "test-refunds",
    checkerVersion: "4.0",
    log: outcome === "passed" ? "12 passed" : "exit 1: decimals lost",
  },
});
const stages = [
  { ...build, produces: ["A"] },
  consume("A", reviewer, { kind: "report", testedVersion: "rev-551" }),
  { ...consume("A", lead, buildRule), effect: "external", id: "release", title: "Release" },
];

it("6: same failed build permits diagnosis and blocks manual, automatic and recovered release", async () => {
  const { workId } = await define(stages);
  const a = (await get(workId)).steps[0].current;
  await deliver(workId, a, [report("failed")]);
  const w = await get(workId);
  expect(w.steps.map((s: any) => s.status)).toEqual(["delivered", "assignment_sent", "verification_blocked"]);
  expect(w.steps[1].delivery.state).toBe("submitted");
  expect(w.steps[2].release).toBeUndefined();
  expect(w.userDecision).toBeUndefined();
  const diagnosis = (await get(workId, reviewer)).steps[0].attempt;
  expect(diagnosis.inputs[0].report.log).toContain("decimals lost");
  const output = w.steps[0].attempt.items[0];
  await expect(
    call("work_verify", {
      ...base(workId, "force"),
      attemptId: a,
      ref: output.ref,
      hash: output.contentHash,
      note: "override",
    }),
  ).rejects.toThrow("cannot_verify_report");
  await expect(
    call("work_dispatch", {
      ...base(workId, "launch"),
      stepId: "release",
      reason: "force",
      reviewedInputDigest: "a".repeat(64),
    }),
  ).rejects.toThrow("missing_input");
  await restart();
  const log = await proof(workId);
  expect(log.verifications.map((v: any) => [v.consumer, v.outcome])).toEqual([
    ["useA", "passed"],
    ["release", "failed"],
  ]);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === lead)).toHaveLength(0);
  expect((await get(workId)).state).toBe("blocked");
});

it("a producer's positive report needs a separate verification, and approval still binds the exact release", async () => {
  const { workId } = await define(stages);
  const attemptId = (await get(workId)).steps[0].current;
  await deliver(workId, attemptId, [report("passed")]);
  const w = await get(workId);
  const e = w.steps[0].attempt.items[0];
  expect(w.steps[2].verification[0].outcome).toBe("unknown");
  expect(w.userDecision).toBe("verify");
  expect((await call("work_list", {}))[0].userDecision).toBe("verify");
  const verify = {
    ...base(workId, "verify"),
    attemptId,
    ref: e.ref,
    hash: e.contentHash,
    note: "Compared all 12 outcomes in CI on rev-551",
  };
  await expect(call("work_verify", verify, builder)).rejects.toThrow("purpose_denied");
  await expect(call("work_verify", { ...verify, hash: "wrong" })).rejects.toThrow("cannot_verify_report");
  await call("work_verify", verify);
  expect((await get(workId)).userDecision).toBe("release");
  const step = (await get(workId)).steps[2];
  expect(step.status).toBe("awaiting_release");
  expect(step.verification[0].outcome).toBe("passed");
  await call("work_dispatch", {
    ...base(workId, "release"),
    stepId: "release",
    reason: "Checked version",
    reviewedInputDigest: step.release.digest,
  });
  expect((await get(workId, lead)).steps[0].attempt.inputs[0].ref).toBe(e.ref);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === lead)).toHaveLength(1);
});

it("8: replacing A preserves B's frozen ref, declared use, completed attempt and its exact downstream evidence", async () => {
  const { workId } = await define([build, consume("A", lead), consume("B", reviewer)]);
  const first = (await get(workId)).steps[0].current;
  await deliver(workId, first, [item("A", "A1"), item("B", "B1")]);
  const a = (await get(workId, lead)).steps[0].attempt;
  const b = (await get(workId, reviewer)).steps[0].attempt;
  await deliver(workId, b.id, [item("feedback", "B1 meets the spec")], reviewer, [b.inputs[0].ref]);
  const next = await redo(workId, first);
  await expect(get(workId, reviewer)).rejects.toThrow("unavailable");
  await deliver(workId, next.attemptId, [item("A", "A2"), item("B", "B1")]);
  await restart();
  const w = await get(workId);
  expect(w.steps[1].current).not.toBe(a.id);
  expect(w.steps[1].attempt.inputs[0].text).toBe("A2");
  expect(w.steps[2].current).toBe(b.id);
  expect(w.steps[2].attempt.inputs).toEqual(b.inputs);
  expect(w.steps[2].status).toBe("delivered");
  expect(w.steps[2].attempt.consumption.refs).toEqual([b.inputs[0].ref]);
  expect(w.reuse.map((x: any) => x.state)).toEqual(["stale", "valid"]);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === reviewer)).toHaveLength(1);
  expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === lead)).toHaveLength(2);
  await expect(deliver(workId, a.id, [item("feedback", "late A1")], lead, [a.inputs[0].ref])).rejects.toThrow(
    "stale_attempt",
  );
  const before = await open(workId, first, "output:" + first + "/A", "user");
  expect(Buffer.from(before.contentBase64, "base64").toString()).toBe("A1");
});

it.each(["environment", "consumer"])(
  "8: an altered %s requires a deliberate recheck, not automatic reuse",
  async (change) => {
    const first = { ...build, produces: ["B"], environment: "v1" };
    const second = consume("B", reviewer, { kind: "readable", version: "v1" });
    const { workId } = await define([first, second]);
    const a = (await get(workId)).steps[0].current;
    await deliver(workId, a, [item("B", "fixed")]);
    const b = (await get(workId, reviewer)).steps[0].attempt;
    const steps =
      change === "environment"
        ? [{ ...first, environment: "v2" }, second]
        : [first, consume("B", reviewer, { kind: "readable", version: "v2" })];
    await call("plan_set", { ...graph(steps), ...base(workId, "revise") });
    if (change === "environment") await deliver(workId, (await get(workId)).steps[0].current, [item("B", "fixed")]);
    const current = await get(workId);
    expect(current.steps[1].status).toBe("needs_recheck");
    expect(current.steps[1].current).toBeUndefined();
    expect(current.reuse.at(-1).reason).toBe(change === "environment" ? "context_changed" : "contract_changed");
    await restart();
    expect(rt.bus.deliveries.filter((d) => d.recipientSessionId === reviewer)).toHaveLength(1);
    const res = await call("work_dispatch", {
      ...base(workId, "rerun", 2),
      stepId: second.id,
      reason: "Recheck under v2",
      retryOf: b.id,
    });
    expect(res.attemptId).not.toBe(b.id);
    expect((await get(workId, reviewer)).steps[0].attempt.inputs[0].text).toBe("fixed");
  },
);

it("A07/A08: metadata, a reference or a gap between pages cannot replace exact file reads", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const body = Buffer.from("退款 💰 采用 123.45\n".repeat(5000));
  const original = file("contract.txt", body);
  const other = file("contract.txt", Buffer.from("wrong"), lead);
  await expect(
    deliver(workId, a, [{ name: "A", text: "metadata", kind: "artifact", artifactId: other.id }]),
  ).rejects.toThrow("unavailable");
  await deliver(workId, a, [{ name: "A", text: "metadata", kind: "file", artifactId: original.id }]);
  const b = (await get(workId, reviewer)).steps[0].attempt;
  const { ref } = b.inputs[0];
  const submit = () => deliver(workId, b.id, [item("feedback", "123.45 confirmed")], reviewer, [ref]);
  await expect(submit()).rejects.toThrow("original_not_read");
  const coverage = async () => (await proof(workId)).attempts[1].inputCoverage;
  expect(await coverage()).toEqual([{ ref, coverage: "none" }]);
  const first = await open(workId, b.id, ref);
  const last = await open(workId, b.id, ref, reviewer, 2 * first.nextOffset);
  // The owner returning exactly the missing bytes cannot fill the reviewer's gap.
  await open(workId, b.id, ref, "user", first.nextOffset);
  expect(await coverage()).toEqual([{ ref, coverage: "partial" }]);
  expect(last.nextOffset).toBeNull();
  await expect(submit()).rejects.toThrow("original_not_read");
  const replacement = file("contract.txt", Buffer.from("different contents"));
  expect(replacement.hash).not.toBe(original.hash);
  await restart();
  const middle = await open(workId, b.id, ref, reviewer, first.nextOffset);
  const joined = Buffer.concat([first, middle, last].map((x) => Buffer.from(x.contentBase64, "base64")));
  expect(joined.equals(body)).toBe(true);
  expect(sha(joined)).toBe(first.contentHash);
  expect(await coverage()).toEqual([{ ref, coverage: "complete" }]);
  expect((await proof(workId)).attempts[1].consumption).toBeUndefined();
  await submit();
  const w = await get(workId);
  expect(w.state).toBe("awaiting_acceptance");
  const accept = () =>
    call("work_accept", { ...base(workId, "adopt"), attemptIds: [a, b.id], note: "Checked both versions" });
  await expect(accept()).rejects.toThrow("original_not_read");
  let offset = 0;
  do {
    offset = (await open(workId, a, ref, "user", offset)).nextOffset;
  } while (offset != null);
  writeFileSync(original.storageKey, "tampered");
  await expect(accept()).rejects.toThrow("artifact_changed");
  await expect(open(workId, b.id, ref)).rejects.toThrow("artifact_changed");
  writeFileSync(original.storageKey, body);
  await accept();
  const trace = await proof(workId);
  expect(trace.attempts[1].inputs).toEqual([ref]);
  expect(trace.reads.filter((r: any) => r.actor === reviewer && r.ref === ref).map((r: any) => r.start)).toEqual([
    0,
    2 * first.nextOffset,
    first.nextOffset,
  ]);
  expect(trace.attempts[1].consumption.refs).toEqual([ref]);
  expect(trace.verifications[0].ref).toBe(ref);
  expect(trace.acceptances[0].bindingsSnapshot[1].verifications).toEqual([trace.verifications[0].id]);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await expect(open(workId, b.id, ref)).rejects.toThrow("unavailable");
  expect((await get(workId)).accepted).toBeUndefined();
});

it("locates the bound assignee's actual reads behind owner traffic without treating the owner as the worker", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  await deliver(workId, a, [item("A", "Line 27: 123.45")]);
  const b = (await get(workId)).steps[1].attempt;
  const selected = { workId, assigneeAttemptId: b.id };
  for (let i = 0; i < 99; i++) await get(workId);
  const first = await proof(workId);
  expect(first.reads).toHaveLength(200);
  expect(first.nextAfter).toBeNull();
  expect(first.attempts[1].inputCoverage).toEqual([{ ref: b.inputs[0].ref, coverage: "none" }]);
  expect((await call("work_evidence", selected)).reads).toEqual([]);
  await get(workId, reviewer);
  const audit = await proof(workId);
  expect(audit.reads.every((read: { actor: string }) => read.actor === "user")).toBe(true);
  expect(audit.attempts[1].inputCoverage).toEqual([{ ref: b.inputs[0].ref, coverage: "complete" }]);
  expect(audit.attempts[1].consumption).toBeUndefined();
  const scoped = await call("work_evidence", selected);
  expect(scoped.reads).toHaveLength(1);
  expect(scoped.reads[0]).toMatchObject({ actor: reviewer, attemptId: b.id, via: "work_get", epoch: 1 });
  expect((await call("work_evidence", { workId, after: audit.nextAfter })).reads).toEqual(scoped.reads);
  expect((await call("work_evidence", { ...selected, after: scoped.reads[0].seq })).reads).toEqual([]);
  await expect(call("work_evidence", { ...selected, assigneeAttemptId: "unknown" })).rejects.toThrow("unavailable");
  await expect(call("work_evidence", selected, reviewer)).rejects.toThrow();
  rt.bus.rebindSession({ sessionId: reviewer, nativeIdentity: "different-reviewer" });
  await restart();
  expect(rt.bus.sessions.get(reviewer)?.bindingEpoch).toBe(2);
  const historical = await call("work_evidence", selected);
  expect(historical.reads).toEqual(scoped.reads);
  expect(historical.attempts[1].inputCoverage).toEqual(audit.attempts[1].inputCoverage);
  expect(rt.store.reads.forWork(workId, 0, 300)).toHaveLength(201);
});

it("syntax verifier checks the real module in private storage without running the proposed program", async () => {
  const path = join(dir, "unexpected");
  const step = { ...build, produces: ["A"] };
  const { workId } = await define([step, consume("A", reviewer, { kind: "node_syntax" })]);
  const a = (await get(workId)).steps[0].current;
  const publish = (id: string, code: string) =>
    deliver(workId, id, [
      { name: "A", text: "Implementation", kind: "artifact", artifactId: file("module.mjs", Buffer.from(code)).id },
    ]);
  await publish(a, "export const refund = ;");
  let view = await get(workId);
  expect(view.steps[1].status).toBe("verification_blocked");
  expect(view.steps[1].verification[0]).toMatchObject({ outcome: "failed", checker: "node --check" });
  const b = await redo(workId, a);
  await publish(
    b.attemptId,
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(path) + ",'side effect'); export const refund = 1;",
  );
  view = await get(workId);
  expect(view.steps[1].verification[0]).toMatchObject({ outcome: "passed", checker: "node --check" });
  expect(view.steps[1]).toMatchObject({ status: "assignment_sent", delivery: { state: "submitted" } });
  expect(existsSync(path)).toBe(false);
});

it.each(["legacy.ts", "退款 明细.ts", "a b/ledger.ts", "space.ts "])("checks the full manifest and applies the reopened patch to an isolated base (%s)", async (added) => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  writeFileSync(join(dir, "refund.ts"), "export const unit='cents';\n");
  git("add", "refund.ts");
  git("-c", "user.name=Keelbay", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const commit = git("rev-parse", "HEAD").toString().trim();
  writeFileSync(join(dir, "refund.ts"), "export const unit='yuan';\n");
  if (added.includes("/")) mkdirSync(join(dir, "a b"));
  writeFileSync(join(dir, added), "export const legacy='cents';\n");
  git("add", "refund.ts", added);
  const bytes = git("diff", "--cached", "--binary", commit);
  const patch = { repository: "local-fixture", base: commit, files: ["refund.ts", added].sort() };
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const offer = { name: "A", kind: "patch", text: "Unit change", artifactId: file("delta.patch", bytes).id, patch };
  await expect(deliver(workId, a, [{ ...offer, patch: { ...patch, files: ["refund.ts"] } }])).rejects.toThrow(
    "patch_manifest_mismatch",
  );
  expect((await get(workId)).steps[1].current).toBeFalsy();
  const shortened = file("cut.patch", bytes.subarray(0, -1));
  await expect(deliver(workId, a, [{ ...offer, artifactId: shortened.id }])).rejects.toThrow("patch_manifest_mismatch");
  expect((await get(workId)).steps[0].attempt.items).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(1);
  expect((await proof(workId)).acceptances).toHaveLength(0);
  if (added === "legacy.ts") {
    const damaged = file("broken.patch", Buffer.concat([bytes, Buffer.of(0xff)]));
    await expect(deliver(workId, a, [{ ...offer, artifactId: damaged.id }])).rejects.toThrow("patch_manifest_mismatch");
  }
  await deliver(workId, a, [offer]);
  const b = (await get(workId, reviewer)).steps[0].attempt;
  const reopened = await open(workId, b.id, b.inputs[0].ref);
  const copy = join(dir, "copy");
  git("clone", "--no-local", "-q", dir, copy);
  execFileSync("git", ["-C", copy, "apply", "-"], { input: Buffer.from(reopened.contentBase64, "base64") });
  for (const name of patch.files)
    expect(readFileSync(join(copy, name)).equals(readFileSync(join(dir, name)))).toBe(true);
  expect(git("rev-parse", "HEAD").toString().trim()).toBe(commit);
  expect(git("diff", "--cached", "--binary", commit).equals(bytes)).toBe(true);
});

it.each([
  ["cancel", "cancelled"], ["rebind", "unavailable"], ["disable", "wrong_assignee"], ["leave", "unavailable"],
])("rechecks %s during a long patch read before accepting any output", async (change, denial) => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const attempt = (await get(workId)).steps[0].current;
  const header = "diff --git a/new b/new\n--- /dev/null\n+++ b/new\n@@ -0,0 +1,100000 @@\n";
  const artifactId = file("dense.patch", Buffer.from(header + "+\n".repeat(100_000))).id;
  const offer = {
    name: "A", kind: "patch", text: "Large change", artifactId,
    patch: { files: ["new"], repository: "local-fixture", base: "7".repeat(40) },
  };
  let done = false;
  const pending = deliver(workId, attempt, [offer]).finally(() => { done = true; });
  const rejected = expect(pending).rejects.toThrow(denial);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(done).toBe(false);
  if (change === "cancel") await call("work_control", {
    ...base(workId, "cancel"), action: "cancel", reason: "Stop before commit",
  });
  else if (change === "rebind") rt.bus.rebindSession({ sessionId: builder, nativeIdentity: "new-worker" });
  else if (change === "leave") {
    const member = [...rt.bus.participants.values()].find(p => p.sessionId === builder)!;
    await rt.bus.leaveRoom({ conversationId: roomId, participantId: member.id });
  } else await rt.bus.setCommunicationEnabled(builder, false);
  await rejected;
  rt.persist();
  await restart();
  const work = await get(workId);
  expect(work.attempts[0].items).toBeUndefined();
  expect(work.steps[1].current).toBeFalsy();
  expect(rt.bus.deliveries.filter(d => d.recipientSessionId === reviewer)).toEqual([]);
});

it("the read ledger is append-only across rollback, retries and restart. Listing never emits a body receipt", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  await deliver(workId, a, [item("A", "12345 cents")]);
  await call("work_list", { roomId }, reviewer);
  expect((await proof(workId)).reads).toHaveLength(0);
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER reject_read BEFORE INSERT ON read_receipts BEGIN SELECT RAISE(ABORT,'read_write_failed'); END",
    );
    await expect(get(workId, reviewer)).rejects.toThrow("read_write_failed");
    expect((await proof(workId)).reads).toHaveLength(0);
    db.exec("DROP TRIGGER reject_read");
    const b = (await get(workId, reviewer)).steps[0].attempt;
    const use = () => deliver(workId, b.id, [item("feedback", "123.45 yuan")], reviewer, [b.inputs[0].ref]);
    db.exec(
      "CREATE TRIGGER fail_submit BEFORE INSERT ON module_records WHEN NEW.scope='work' BEGIN SELECT RAISE(ABORT,'rollback'); END",
    );
    await expect(use()).rejects.toThrow("rollback");
    expect((await proof(workId)).attempts[1].consumption).toBeUndefined();
    db.exec("DROP TRIGGER fail_submit");
    await use();
    await restart();
    expect((await use()).replayed).toBe(true);
    const trace = await proof(workId);
    expect(trace.reads).toHaveLength(1);
    expect(trace.reads[0]).toMatchObject({ actor: reviewer, attemptId: b.id, start: 0, end: 11, via: "work_get" });
    expect(trace.attempts[1].consumption.refs).toEqual([b.inputs[0].ref]);
  } finally {
    db.close();
  }
});

it("revalidates the exact original after leaving the queue before starting the worker", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  await rt.bus.reportExecution(reviewer, "running");
  const f = file("contract.txt", Buffer.from("must remain identical"));
  await deliver(workId, a, [{ name: "A", kind: "file", text: "spec", artifactId: f.id }]);
  expect((await get(workId)).steps[1].status).toBe("queued");
  writeFileSync(f.storageKey, "wrong");
  const inject = vi.spyOn(rt.inbox, "inject");
  await rt.bus.markSessionReady(reviewer);
  expect(inject).not.toHaveBeenCalled();
  expect((await get(workId)).steps[1].delivery).toMatchObject({ state: "held", reason: "missing_input" });
  expect((await get(workId, reviewer)).steps[0].attempt).toBeUndefined();
});

it("states the inline budget before drafting and preserves the attempt after an overlong result", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }]);
  const { submission } = (await get(workId, builder)).steps[0];
  expect(submission.instruction).toContain("4096 Unicode code points");
  const submit = (text: string) => call("work_submit", { ...submission.arguments, items: [item("A", text)] }, builder);
  const full = "💡".repeat(4096);
  expect(full.length).toBe(8192);
  await expect(submit(full + "多")).rejects.toThrow(/items.0.text.*4096/);
  const pending = (await get(workId, builder)).steps[0];
  expect(pending.submission.arguments).toEqual(submission.arguments);
  expect(pending.attempt.items).toBeUndefined();
  await submit(full);
  expect((await get(workId)).steps[0].attempt.items[0].text).toBe(full);
  expect(rt.bus.deliveries).toHaveLength(1);
});

it("UTF-8 pages are lossless on character boundaries. Consumers must actually fetch each page", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const data = "a".repeat(8191) + "💡" + "分".repeat(7000);
  const f = file("spec.md", Buffer.from(data));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "contract", artifactId: f.id }]);
  const step = (await get(workId, reviewer)).steps[0];
  expect(step.submission.next).toBe("keelbay_work_open");
  expect(step.submission.arguments).toEqual({ workId, attemptId: step.current, ref: step.attempt.inputs[0].ref });
  const args = { ...step.submission.arguments, format: "text" };
  await expect(call("work_open", { ...args, offset: 8192 }, reviewer)).rejects.toThrow("invalid_boundary");
  let offset = 0,
    body = "",
    page;
  do {
    page = await call("work_open", { ...args, offset }, reviewer);
    body += page.text;
    if (offset === 0) expect(page.nextOffset).toBe(8191);
    offset = page.nextOffset;
  } while (offset !== null);
  expect(body).toEqual(data);
  expect(page.submission.next).toBe("keelbay_work_submit");
  expect(page.submission.instruction).toContain("4096 Unicode code points");
  expect(page.submission.instruction).toMatch(/text results inline.*original artifactId/);
  expect(page.submission.instruction).not.toContain("keelbay_send");
  expect(page.submission.instruction).toContain("structured arguments");
  expect(page.submission.instruction).not.toContain("sharedVersion");
  expect(page.submission.instruction).not.toContain(args.ref);
  expect(page.submission.arguments.consumed).toEqual([args.ref]);
  await call(
    "work_submit",
    { ...page.submission.arguments, items: [item("feedback", "Reviewed the complete original")] },
    reviewer,
  );
  expect((await get(workId)).state).toBe("awaiting_acceptance");
});

it("overruling a file objection requires all pages of the exact disputed original, including after restart", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const bytes = Buffer.from("Original ".repeat(10000) + "8.95");
  const signed = file("amount.txt", bytes);
  await deliver(workId, a, [{ name: "A", text: "Signed amount", kind: "file", artifactId: signed.id }]);
  const b = (await get(workId, reviewer)).steps[0].attempt;
  const { ref } = b.inputs[0];
  let offset = 0;
  do {
    offset = (await open(workId, b.id, ref, reviewer, offset)).nextOffset;
  } while (offset !== null);
  await call(
    "work_submit",
    {
      ...request(workId, b.id, [item("feedback", "Incorrect")], [ref]),
      changeRequests: [{ ref, reason: "I get 8.94" }],
    },
    reviewer,
  );
  await get(workId);
  const decide = () =>
    call("work_review", {
      ...base(workId, "decide"),
      attemptId: b.id,
      verdict: "approve",
      overrideChanges: true,
      reason: "The signed amount is 8.95",
    });
  await expect(decide()).rejects.toThrow("original_not_read");
  const first = await open(workId, a, ref, "user");
  expect(first.nextOffset).toBeGreaterThan(0);
  await restart();
  await expect(decide()).rejects.toThrow("original_not_read");
  offset = first.nextOffset;
  do {
    offset = (await open(workId, a, ref, "user", offset)).nextOffset;
  } while (offset !== null);
  writeFileSync(signed.storageKey, "8.94");
  await expect(decide()).rejects.toThrow("artifact_changed");
  writeFileSync(signed.storageKey, bytes);
  await decide();
  const after = await get(workId);
  expect(after.state).toBe("awaiting_acceptance");
  expect(after.accepted).toBeUndefined();
  expect(after.steps[1].attempt.review.overrideChanges).toBe(true);
});

it("routes a coordinator through the issuing original and both reports before a formal decision", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: false });
  const review = { ...consume("A", reviewer), requireInputReview: true };
  const { workId } = await call("plan_set", graph([
    { ...build, produces: ["A"] }, review, { ...review, id: "second" },
  ]), lead);
  const a = (await get(workId, builder)).steps[0].current;
  const original = file("amount.txt", Buffer.from("8.95"));
  await deliver(workId, a, [{ name: "A", text: "Signed", kind: "file", artifactId: original.id }]);
  const [left, right] = (await get(workId, reviewer)).steps;
  const ref = left.attempt.inputs[0].ref;
  for (const { current } of [left, right]) await open(workId, current, ref, reviewer);
  const proof = file("receipt.txt", Buffer.from("Paid 8.95"), reviewer);
  await call("work_submit", {
    ...request(workId, left.current, [{ name: "feedback", text: "Signed receipt", kind: "file", artifactId: proof.id }], [ref]),
    changeRequests: [],
  }, reviewer);
  await call("work_submit", {
    ...request(workId, right.current, [item("feedback", "Wrong")], [ref]),
    changeRequests: [{ ref, reason: "I expected 8.94." }],
  }, reviewer);
  const next = async () => (await get(workId, lead)).actions[0];
  await open(workId, right.current, ref, lead);
  const first = await next();
  expect(first.tool).toBe("keelbay_work_open");
  expect(first.arguments).toEqual({ workId, attemptId: a, ref });
  expect(first.ifUnfounded).toBeUndefined();
  await call("work_open", first.arguments, lead);
  await restart();
  const report = await next();
  expect(report.tool).toBe("keelbay_work_open");
  expect(report.arguments.attemptId).toBe(left.current);
  await call("work_open", report.arguments, lead);
  const decision = await next();
  expect(decision.tool).toBe("keelbay_work_dispatch");
  expect(decision.arguments).not.toHaveProperty("comparisons");
  expect(decision.comparisons[0].reviews).toEqual([
    { reviewStepId: left.id, finding: "clear" }, { reviewStepId: right.id, finding: "requested" },
  ]);
  const [alternative] = decision.ifUnfounded;
  expect(alternative.tool).toBe("keelbay_work_review");
  expect(alternative.arguments.attemptId).toBe(right.current);
  const command = { ...alternative.arguments, reason: "Signed and paid amounts match." };
  await call("work_review", command, lead);
  expect(await call("work_review", command, lead)).toMatchObject({ replayed: true });
  expect((await get(workId)).state).toBe("awaiting_acceptance");
  expect((await get(workId)).steps[0].current).toBe(a);
  expect(await get(workId, lead)).not.toHaveProperty("actions");
});

it("guides the coordinator to the unread publication before offering an acceptance set", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const { workId } = await call("plan_set", graph([{ ...build, produces: ["A"] }]), lead);
  const a = (await get(workId, builder)).steps[0].current;
  const bytes = Buffer.from("Evidence ".repeat(9500));
  const original = file("spec.txt", bytes);
  await deliver(workId, a, [{ name: "A", text: "Contract", kind: "file", artifactId: original.id }]);
  const [read] = (await get(workId, lead)).actions;
  expect(read.tool).toBe("keelbay_work_open");
  expect(read.arguments).toEqual({ workId, attemptId: a, ref: "output:" + a + "/A" });
  const page = await call("work_open", read.arguments, lead);
  expect(page.nextOffset).toBeGreaterThan(0);
  expect((await get(workId, lead)).actions[0].tool).toBe("keelbay_work_open");
  let offset = page.nextOffset;
  do {
    offset = (await call("work_open", { ...read.arguments, offset }, lead)).nextOffset;
  } while (offset !== null);
  await restart();
  const [accept] = (await get(workId, lead)).actions;
  expect(accept.tool).toBe("keelbay_work_accept");
  const command = { ...accept.arguments, note: "Checked the complete file" };
  await restart();
  expect((await get(workId, lead)).actions[0].arguments).toEqual(accept.arguments);
  await expect(call("work_accept", command, "user")).rejects.toThrow("original_not_read");
  await call("work_accept", command, lead);
  expect((await get(workId)).accepted.attemptIds).toEqual([a]);
});

it("guides the human and coordinator through their own file reads before review and acceptance", async () => {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
  const { workId } = await call("plan_set", graph([{ ...build, requireReview: true }]), lead);
  const id = (await get(workId, builder)).steps[0].current;
  const make = (name: string, text: string) =>
    ({ name, text: "Compare both versions", kind: "file", artifactId: file("same.md", Buffer.from(text)).id });
  await deliver(workId, id, [make("A", "old"), make("B", "new ".repeat(15000))]);
  const a = "output:" + id + "/A", b = "output:" + id + "/B";
  const next = async () => (await get(workId, lead)).actions[0];
  expect((await get(workId)).pendingOriginals).toEqual([a, b]);
  expect((await proof(workId)).reads).toEqual([]);
  expect((await get(workId, builder)).pendingOriginals).toBeUndefined();
  expect(await next()).toMatchObject({ tool: "keelbay_work_open", arguments: { workId, attemptId: id, ref: a } });
  await open(workId, id, a, "user");
  expect((await get(workId)).pendingOriginals).toEqual([b]);
  expect((await next()).arguments.ref).toBe(a);
  await open(workId, id, a, lead);
  const page = await open(workId, id, b, lead);
  expect(page.nextOffset).toBeTruthy();
  await restart();
  expect((await next()).arguments.ref).toBe(b);
  await open(workId, id, b, lead, page.nextOffset);
  const review = await next();
  expect(review.tool).toBe("keelbay_work_review");
  await call("work_review", { ...review.arguments, verdict: "approve", reason: "Both versions checked" }, lead);
  expect((await next()).tool).toBe("keelbay_work_accept");
  expect((await get(workId)).pendingOriginals).toEqual([b]);
  await open(workId, id, b, "user", page.nextOffset);
  expect((await get(workId)).pendingOriginals).toEqual([b]);
  await open(workId, id, b, "user");
  expect((await get(workId)).pendingOriginals).toBeUndefined();
});

it("requires the named originals before settlement, survives restart and never credits a caption as a file", async () => {
  const originals = [
    { name: "change", kind: "patch" },
    { name: "data", kind: "file" },
  ];
  const step = { ...build, produces: [...originals, "notes"] };
  const { workId } = await define([step, consume("change", reviewer), consume("data", lead)]);
  const current = async () => (await get(workId, builder)).steps[0];
  const { current: id, submission } = await current();
  expect(submission.requiredItems).toEqual(step.produces);
  const dispatch = rt.bus.contextSnapshots.get((await current()).delivery.id)!.query;
  expect(dispatch).toContain("change (patch)");
  expect(dispatch).toContain("data (file)");
  const bytes = Buffer.from(
    "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-export const v=1\n+export const v=2\n",
  );
  const patch = {
    name: "change",
    text: "Edit",
    kind: "patch",
    artifactId: file("x.patch", bytes).id,
    patch: { files: ["x.ts"], base: "a".repeat(40), repository: "example" },
  };
  const data = { name: "data", text: "File", kind: "artifact", artifactId: file("rows.csv", Buffer.from("v\n2")).id };
  const notes = item("notes", "Rationale");
  for (const change of [item("change", bytes.toString()), { ...data, name: "change" }]) {
    await expect(deliver(workId, id, [data, notes, change])).rejects.toThrow("patch_original_required: change");
  }
  await expect(deliver(workId, id, [patch, notes, item("data", "rows.csv")])).rejects.toThrow(
    "file_original_required: data",
  );
  await expect(deliver(workId, id, [patch, data, data])).rejects.toThrow("missing_output");
  await expect(
    deliver(workId, id, [{ ...patch, patch: { ...patch.patch, files: ["wrong.ts"] } }, data, notes]),
  ).rejects.toThrow("patch_manifest_mismatch");
  rt.persist();
  await restart();
  expect((await current()).submission.arguments).toEqual(submission.arguments);
  expect((await current()).attempt.items).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(1);
  expect((await proof(workId)).acceptances).toEqual([]);
  const items = [notes, data, patch];
  await deliver(workId, id, items);
  expect((await deliver(workId, id, items)).replayed).toBe(true);
  await expect(deliver(workId, id, [notes, data, item("change", "done")])).rejects.toThrow("idempotency_conflict");
  const after = await get(workId);
  expect(rt.bus.deliveries).toHaveLength(3);
  expect(after.steps.slice(1).map((s: any) => s.attempt.inputs[0].name)).toEqual(["change", "data"]);
  expect(after.pendingOriginals.sort()).toEqual(["output:" + id + "/change", "output:" + id + "/data"]);
  const review = (await get(workId, reviewer)).steps[0].attempt;
  const ref = review.inputs[0].ref;
  await expect(deliver(workId, review.id, [item("feedback", "blind")], reviewer, [ref])).rejects.toThrow(
    "original_not_read",
  );
  expect(Buffer.from((await open(workId, review.id, ref)).contentBase64, "base64")).toEqual(bytes);
  await deliver(workId, review.id, [item("feedback", "checked")], reviewer, [ref]);
});

it("pins original requirements across edits, retains independent work and rejects incompatible verification", async () => {
  const output = { name: "A", kind: "file" };
  const typed = { ...build, produces: [output] };
  const jsonCheck = { item: "A", check: { kind: "json" } };
  await expect(define([{ ...typed, produces: ["A", output] }])).rejects.toThrow("duplicate_output");
  await expect(define([{ ...typed, checks: [jsonCheck] }])).rejects.toThrow("incompatible_output_check");
  await expect(define([typed, consume("A", lead, { kind: "report" })])).rejects.toThrow("incompatible_output_check");
  expect(rt.bus.deliveries).toEqual([]);
  const other = { ...build, id: "unchanged", assignee: lead, produces: ["note"] };
  const { workId } = await define([{ ...build, produces: ["A"] }, other]);
  const [a, b] = (await get(workId)).steps;
  await deliver(workId, a.current, [item("A", "legacy text")]);
  await deliver(workId, b.current, [item("note", "keep")], lead);
  await call("plan_set", { ...base(workId, "require-file"), mode: "edit", roomId, autoDispatch: true, steps: [typed] });
  const next = await get(workId);
  expect(next.steps[1].current).toBe(b.current);
  expect(next.steps[0].current).not.toBe(a.current);
  await expect(deliver(workId, next.steps[0].current, [item("A", "legacy text")])).rejects.toThrow(
    "file_original_required",
  );
  await call("plan_set", {
    ...base(workId, "append", 2),
    mode: "edit",
    roomId,
    autoDispatch: true,
    steps: [consume("A", reviewer)],
  });
  const extended = await get(workId);
  expect(extended.steps[0].produces).toEqual([output]);
  expect(extended.steps[0].current).toBe(next.steps[0].current);
  expect(extended.steps[1].current).toBe(b.current);
  expect(extended.steps[2].status).toBe("waiting");
});

it("keeps typed objections bound to their original when the owner edits the plan", async () => {
  const step = { ...build, produces: [{ name: "A", kind: "file" }] };
  const { workId } = await define([step, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const signed = file("amount.txt", Buffer.from("8.95"));
  await deliver(workId, a, [{ name: "A", text: "Signed amount", kind: "file", artifactId: signed.id }]);
  const b = (await get(workId, reviewer)).steps[0].attempt;
  const { ref } = b.inputs[0];
  await open(workId, b.id, ref);
  await call(
    "work_submit",
    {
      ...request(workId, b.id, [item("feedback", "Incorrect")], [ref]),
      changeRequests: [{ ref, reason: "I get 8.94" }],
    },
    reviewer,
  );
  await expect(
    call("plan_set", {
      ...base(workId, "remove-review"),
      mode: "edit",
      roomId,
      autoDispatch: true,
      steps: [],
      remove: ["useA"],
    }),
  ).rejects.toThrow("unresolved_change_request");
  const after = await get(workId);
  expect(after.revision).toBe(1);
  expect(after.state).toBe("blocked");
  expect(after.steps[1].attempt.changeRequests[0].ref).toBe(ref);
});

it("rechecks upload availability on a waiting step without invalidating a completed independent original", async () => {
  const original = { ...build, produces: [{ name: "A", kind: "file" }] };
  const other = { ...original, id: "second", dependsOn: ["build"] };
  const { workId } = await define([original, other]);
  const a = (await get(workId)).steps[0].current;
  const signed = file("original.txt", Buffer.from("Complete"));
  // Only the next assignment is restricted. A successfully dispatched worker
  // may still submit a file it already owns.
  expect(rt.bus.setNativeResume(builder, 1, 0, true)).toBeTruthy();
  await deliver(workId, a, [{ name: "A", text: "Signed", kind: "file", artifactId: signed.id }]);
  const blocked = await get(workId);
  expect(blocked.steps[0].status).toBe("delivered");
  expect(blocked.steps[1]).toMatchObject({ status: "permission_changed", uploadUnavailable: true });
  expect(blocked.steps[1].current).toBeUndefined();
  await expect(call("work_dispatch", { ...base(workId, "launch"), stepId: "second" })).rejects.toThrow(
    "upload_unavailable",
  );
  expect(rt.bus.deliveries).toHaveLength(1);
  rt.persist();
  await restart();
  expect((await get(workId)).steps[1].uploadUnavailable).toBe(true);
  expect(rt.bus.setNativeResume(builder, 1, 1, false)).toBeTruthy();
  await rt.modules.tick();
  const resumed = await get(workId);
  expect(resumed.steps[1].uploadUnavailable).toBeUndefined();
  expect(resumed.steps[1].status).toBe("assignment_sent");
  expect(resumed.steps[0].current).toBe(a);
  expect(rt.bus.deliveries).toHaveLength(2);
});

async function roomFiles() {
  const body = Buffer.from("编号,金额\n" + "T110,55.00\n".repeat(1600) + "A17,109.00\n");
  const upload = (content: Buffer) =>
    storeArtifact(rt, { conversationId: roomId, name: "账本.csv", mime: "text/csv", content });
  const hidden = upload(Buffer.from("Private draft"));
  const selected = upload(body);
  const previous = upload(Buffer.from("A17,999.99"));
  const { message } = await rt.bus.send({
    conversationId: roomId,
    senderId: "user",
    target: { kind: "participant", id: "user" },
    source: "user",
    text: "Check the A17 amount",
    artifactIds: [previous.id, selected.id],
    idempotencyKey: "ledger",
  });
  const post = { messageId: message.id, revision: message.revision };
  const source = { ...post, artifactId: selected.id };
  const input = {
    roomId,
    objective: "Verify the ledger",
    assignee: builder,
    effect: "local",
    requiredItems: ["amount"],
    inputs: [source],
    idempotencyKey: "ledger-work",
  };
  return { body, selected, previous, hidden, post, source, input };
}

it("pins only the selected message attachment and keeps worker reads separate from approval through restart", async () => {
  const { body, selected, previous, source, input } = await roomFiles();
  const { workId } = await call("work_start", { ...input, effect: "external" });
  const approval = (await get(workId)).steps[0].release;
  const [item] = approval.inputs;
  expect(item.file.name).toBe("账本.csv");
  expect(item.file.version).toBe(selected.version);
  expect(item.attachment).toEqual({ messageId: source.messageId, revision: source.revision });
  expect(item.contentHash).toBe(sha(body));
  expect(JSON.stringify(approval)).not.toContain(previous.id);
  const review = item.reviewSource;
  const dispatch = () =>
    call("work_dispatch", {
      ...base(workId, "approval"),
      stepId: "s1",
      reviewedInputDigest: approval.digest,
      reason: "Read it",
    });
  await expect(dispatch()).rejects.toThrow("original_not_read");
  await expect(call("work_open", review, builder)).rejects.toThrow("unavailable");
  await expect(call("work_open", { ...review, reviewedInputDigest: "0".repeat(64) })).rejects.toThrow("unavailable");
  expect((await proof(workId)).reads).toHaveLength(0);
  const read = (offset: number) => call("work_open", { ...review, format: "text", offset });
  const first = await read(0);
  expect(first.nextOffset).toBeGreaterThan(0);
  await expect(dispatch()).rejects.toThrow("original_not_read");
  rt.persist();
  await restart();
  let text = first.text,
    offset = first.nextOffset;
  while (offset !== null) {
    const page = await read(offset);
    text += page.text;
    offset = page.nextOffset;
  }
  expect(text).toBe(body.toString());
  expect((await proof(workId)).reads.every((r: any) => !r.attemptId && r.actor === "user")).toBe(true);
  expect(rt.bus.deliveries).toHaveLength(0);
  const { attemptId } = await dispatch();
  await expect(read(0)).rejects.toThrow("unavailable");
  const worker = (await get(workId, builder)).steps[0];
  expect(worker.submission.next).toBe("keelbay_work_open");
  expect(worker.attempt.inputs[0].ref).toBe(item.ref);
  expect(worker.attempt.inputs[0].reviewSource).toBeUndefined();
  const result = [{ name: "amount", text: "109.00" }];
  await expect(deliver(workId, attemptId, result, builder, [item.ref])).rejects.toThrow("original_not_read");
  const page = await open(workId, attemptId, item.ref, builder);
  expect(Buffer.from(page.contentBase64, "base64")).toEqual(body);
  expect(page.submission.arguments.consumed).toEqual([item.ref]);
  await deliver(workId, attemptId, result, builder, [item.ref]);
  await get(workId);
  await call("work_accept", { ...base(workId, "accept"), attemptIds: [attemptId], note: "Checked" });
  expect((await get(workId)).state).toBe("completed");
  await rt.bus.reviseMessage({ messageId: source.messageId, actorId: "user", text: "Corrected ledger request" });
  await restart();
  const w = await get(workId);
  expect(w.acceptances[0].status).toBe("invalidated");
  await expect(open(workId, attemptId, item.ref, builder)).rejects.toThrow("unavailable");
  expect(rt.bus.deliveries).toHaveLength(1);
});

it("rejects attachment substitution, stale versions and duplicates before work exists; text alone stays inline", async () => {
  const { source, hidden, post, input, selected } = await roomFiles();
  for (const forged of [
    { ...source, artifactId: hidden.id },
    { ...source, revision: 2 },
    { ...source, messageId: "unknown" },
  ])
    await expect(call("work_start", { ...input, inputs: [forged] })).rejects.toThrow("attachment_unavailable");
  await expect(call("work_start", { ...input, inputs: [source, source] })).rejects.toThrow("duplicate_input");
  expect(await call("work_list", { roomId })).toEqual([]);
  expect(rt.bus.deliveries).toHaveLength(0);
  const { workId } = await call("work_start", { ...input, inputs: [post] });
  const worker = (await get(workId, builder)).steps[0];
  expect(worker.attempt.inputs).toEqual([
    { ref: "message:" + post.messageId + "@1", name: "message", text: "Check the A17 amount" },
  ]);
  expect(worker.submission.next).toBe("keelbay_work_submit");
  const next = await define([{ ...build, sources: [post, source] }]);
  const a = (await get(next.workId, builder)).steps[0].attempt;
  expect(a.inputs.map((x: any) => x.artifactId)).toEqual([undefined, selected.id]);
  const before = await call(
    "work_open",
    { workId: next.workId, attemptId: a.id, ref: a.inputs[1].ref, format: "text" },
    builder,
  );
  await rt.bus.reviseMessage({ messageId: post.messageId, text: "Recheck 109", actorId: "user" });
  await expect(open(next.workId, a.id, a.inputs[1].ref, builder, before.nextOffset)).rejects.toThrow("unavailable");
  expect((await proof(next.workId)).reads.filter((r: any) => r.via === "work_open")).toHaveLength(1);
});

it.each(["s_lead", "s_builder"])(
  "denies attachment history to a rejoined %s even if the same file is shared again",
  async (rejoining) => {
    const { source, input, selected } = await roomFiles();
    const membership = { conversationId: roomId, participantId: rejoining === lead ? "p_lead" : "p_builder" };
    await rt.bus.leaveRoom(membership);
    await rt.bus.joinRoom(membership);
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
    const { message } = await rt.bus.send({
      conversationId: roomId,
      senderId: "user",
      target: { kind: "participant", id: "user" },
      source: "user",
      text: "A separate share",
      artifactIds: [selected.id],
      idempotencyKey: "newer",
    });
    expect(rt.modules.artifactAccess(rejoining, selected.id, roomId)).toEqual([]);
    await expect(call("work_start", input, lead)).rejects.toThrow("attachment_unavailable");
    expect(rt.bus.deliveries).toHaveLength(0);
    const next = await call("work_start", { ...input, inputs: [{ ...source, messageId: message.id }] }, lead);
    const agent = (await get(next.workId, builder)).steps[0];
    expect(agent.attempt.inputs[0].attachment.messageId).toBe(message.id);
    expect(agent.submission.next).toBe("keelbay_work_open");
    expect(rt.bus.deliveries).toHaveLength(1);
  },
);

it("retires an attachment approval on edit before any attempt and refuses the rest of the old preview", async () => {
  const { input, source } = await roomFiles();
  const { workId } = await call("work_start", { ...input, effect: "unknown" });
  const step = (await get(workId)).steps[0];
  const args = step.release.inputs[0].reviewSource;
  const first = await call("work_open", { ...args, format: "text" });
  expect(first.nextOffset).toBe(8192);
  await rt.bus.reviseMessage({ messageId: source.messageId, text: "New evidence needed", actorId: "user" });
  await expect(call("work_open", { ...args, offset: first.nextOffset })).rejects.toThrow("unavailable");
  const current = await get(workId);
  expect(current.steps[0].release).toBeUndefined();
  expect(current.steps[0].status).toBe("stale");
  expect(current.state).toBe("blocked");
  await restart();
  expect((await get(workId)).state).toBe("blocked");
  expect(rt.bus.deliveries).toHaveLength(0);
  expect((await proof(workId)).reads).toHaveLength(1);
});

it("rechecks the exact room attachment after waiting to dispatch, even with another intact version", async () => {
  const { input, selected } = await roomFiles();
  await rt.bus.reportExecution(builder, "running");
  const { workId } = await call("work_start", input);
  expect((await get(workId)).steps[0].status).toBe("queued");
  writeFileSync(selected.storageKey, "wrong");
  const inject = vi.spyOn(rt.inbox, "inject");
  await rt.bus.markSessionReady(builder);
  expect(inject).not.toHaveBeenCalled();
  expect((await get(workId)).steps[0].delivery).toMatchObject({ state: "held", reason: "missing_input" });
  expect((await get(workId, builder)).steps[0].attempt).toBeUndefined();
});

it.each(["caption", "definition"])("preserves only equivalent reviews after a file %s changes", async (change) => {
  const audit = consume("data", reviewer);
  const { workId } = await define([
    { ...build, produces: [{ name: "data", kind: "file" }, "definition"] },
    { ...audit, inputs: [...audit.inputs, { stepId: "build", item: "definition" }] },
    { ...consume("data", lead), id: "count", title: "Count rows" },
  ]);
  const data = { name: "data", kind: "file", artifactId: file("ledger.csv", Buffer.from("amount\n1275\n")).id };
  const first = (await get(workId)).steps[0].current;
  const unit = item("definition", "Amount is in cents");
  await deliver(workId, first, [{ ...data, text: "Ledger" }, unit]);
  const review = (await get(workId, reviewer)).steps[0];
  const count = (await get(workId, lead)).steps[0];
  const query = rt.bus.contextSnapshots.get(review.delivery.id)!.query;
  expect(review.attempt.inputs[1]).toMatchObject(unit);
  for (const [actor, step, answer] of [[reviewer, review, "12.75"], [lead, count, "1 row"]] as const) {
    const a = step.attempt;
    const page = await open(workId, a.id, a.inputs[0].ref, actor);
    await deliver(workId, a.id, [item("feedback", answer)], actor, page.submission.arguments.consumed);
  }
  const repair = await redo(workId, first);
  await deliver(workId, repair.attemptId, [
    { ...data, text: change === "caption" ? "December ledger" : "Ledger" },
    change === "definition" ? item("definition", "Amount is in dollars") : unit,
  ]);
  await restart();
  const w = await get(workId);
  expect(w.steps[2].current).toBe(count.current);
  expect(w.steps[2].attempt.consumption.refs).toEqual([count.attempt.inputs[0].ref]);
  expect(w.reuse.map((entry: { state: string }) => entry.state)).toEqual([
    change === "caption" ? "valid" : "stale", "valid",
  ]);
  if (change === "caption") expect(w.steps[1].current).toBe(review.current);
  else {
    expect(w.steps[1].current).not.toBe(review.current);
    const step = (await get(workId, reviewer)).steps[0];
    expect(step.attempt.inputs[1].text).toBe("Amount is in dollars");
    expect(step.submission.next).toBe("keelbay_work_open");
    await expect(deliver(workId, step.current, [item("feedback", "1275")], reviewer,
      step.attempt.inputs.map((e: { ref: string }) => e.ref))).rejects.toThrow("original_not_read");
  }
  expect(query).toContain("For file inputs, text is only a caption");
  expect(query).toContain("For inputs without a file");
});

it("requires a complete binary publication in either direction before review and permits a corrected retry", async () => {
  const step = { ...build, produces: [{ name: "A", kind: "patch" }] };
  const { workId } = await define([step, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const index = "index " + "0".repeat(40) + "..35a9862b74db28c48812a0113377049331f29b4c\n";
  const binary = "diff --git a/asset b/asset\nnew file mode 100644\n" + index +
    "GIT binary patch\nliteral 4\nLcmZQzVrB&Z02KfW\n\nliteral 0\nHcmV?d00001\n\n";
  const text = "diff --git a/unit b/unit\n--- a/unit\n+++ b/unit\n@@ -1 +1 @@\n-cents\n+yuan\n";
  const full = binary + text;
  const send = (bytes: string) => deliver(workId, a, [{
    name: "A", kind: "patch", text: "Update units and asset",
    patch: { base: "7".repeat(40), repository: "demo", files: ["asset", "unit"] },
    artifactId: file("mixed.patch", Buffer.from(bytes)).id,
  }]);
  for (const broken of [
    full.slice(0, -1), full.replace(index, ""), full.replace("35a986", "35a985"),
    full.replace("literal 4", "delta 4"), full.replace("LcmZQz", "LcmZQy"),
    full.replace("literal 4", "literal 5"), full.replace("HcmV?d", "HcmV?e"),
  ]) await expect(send(broken)).rejects.toThrow("patch_manifest_mismatch");
  await expect(send(full.replace("literal 4", "literal 16777217"))).rejects.toThrow("publication_too_large");
  await restart();
  expect((await get(workId)).steps[1].current).toBeUndefined();
  expect(rt.bus.deliveries).toHaveLength(1);
  await send(full);
  const review = (await get(workId, reviewer)).steps[0];
  const page = await call("work_open", review.submission.arguments, reviewer);
  const bytes = Buffer.from(page.contentBase64, "base64");
  expect(bytes.toString()).toBe(full);
  writeFileSync(join(dir, "unit"), "cents\n");
  execFileSync("git", ["apply", "-"], {
    cwd: dir, input: bytes,
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: tmpdir() },
  });
  expect(readFileSync(join(dir, "unit"), "utf8")).toBe("yuan\n");
  expect(readFileSync(join(dir, "asset"))).toEqual(Buffer.from([0, 2, 3, 5]));
  await call("work_submit", { ...page.submission.arguments, items: [item("feedback", "Applied")] }, reviewer);
  expect((await get(workId)).state).toBe("awaiting_acceptance");
});

it("checks delta instructions with the original Git file, including short base85 lines", async () => {
  const requiredItems = [{ name: "asset", kind: "patch" }];
  const { workId, attemptId } = await call("work_start", {
    roomId, effect: "local", objective: "Update binary", assignee: builder, requiredItems, idempotencyKey: "binary",
  });
  const header = "diff --git a/binary b/binary\n" +
    "index 787846f855db45932030782c1fac1cf6c684a6ef..73876c23bddedf3f8ef97e0a52fa34e02f3c26c9 100644\n" +
    "GIT binary patch\n";
  const reverse = "literal 7\nOc${NkWMXDv-~<2wH~<s?\n\n";
  const send = (delta: string) => deliver(workId, attemptId, [{
    name: "asset", kind: "patch", text: "Update the last byte",
    patch: { base: "b".repeat(40), repository: "sample", files: ["binary"] },
    artifactId: file("asset.patch", Buffer.from(header + delta + reverse)).id,
  }]);
  // A valid compressed stream containing a reserved zero opcode.
  await expect(send("delta 3\nKc${NrX8-^ICIAlr\n\n")).rejects.toThrow("patch_manifest_mismatch");
  await restart();
  expect((await get(workId)).steps[0].current).toBe(attemptId);
  await send("delta 6\nDc${Nr\nDpTNe*\nD1porE\nB0I&c6\n\n");
  const original = (await get(workId)).steps[0].attempt.items[0];
  const page = await open(workId, attemptId, original.ref, "user");
  writeFileSync(join(dir, "binary"), Buffer.from([0, 1, 2, 3, 4, 0, 9]));
  execFileSync("git", ["apply", "-"], {
    cwd: dir, input: Buffer.from(page.contentBase64, "base64"),
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: tmpdir() },
  });
  expect(readFileSync(join(dir, "binary"))).toEqual(Buffer.from([0, 1, 2, 3, 4, 0, 10]));
});

const scopedReview = {
  ...consume("A", reviewer), requireInputReview: true,
  inputs: [{ stepId: build.id, item: "A", review: "quoted" }, { stepId: build.id, item: "B" }],
};
const feedback = [item("feedback", "See the original.")];

it("ties a quotation to complete UTF-8 bytes across pages, never the caption, normalization or a reference", async () => {
  const { workId } = await define([build, { ...scopedReview, requireInputReview: undefined }]);
  expect((await get(workId)).steps[1].requireInputReview).toBe(true);
  const quote = " X=é\r\n🍁\0甲 ";
  const bytes = Buffer.from("a".repeat(8189) + quote + "tail");
  await deliver(workId, (await get(workId)).steps[0].current, [
    { name: "A", kind: "file", text: "caption", artifactId: file("v2.txt", bytes).id }, item("B", "historical"),
  ]);
  const { current, submission, attempt } = (await get(workId, reviewer)).steps[0];
  const [a, b] = attempt.inputs;
  const targets = [{ stepId: build.id, name: "A", ref: a.ref, quoteRequired: true }];
  expect(submission.reviewTargets).toEqual(targets);
  const body = request(workId, current, feedback, [a.ref, b.ref]);
  const send = (passage?: string, ref = a.ref) => call("work_submit", {
    ...body, changeRequests: [{ ref, reason: "Check this value", quote: passage }],
  }, reviewer);
  const page = (offset: number) => call("work_open", {
    workId, attemptId: current, ref: a.ref, format: "text", offset,
  }, reviewer);
  const first = await page(0);
  expect(first.nextOffset).toBeTruthy();
  for (const passage of [quote, "not present"]) await expect(send(passage)).rejects.toThrow("original_not_read");
  expect((await page(first.nextOffset)).submission.reviewTargets).toEqual(targets);
  await expect(send("historical", b.ref)).rejects.toThrow("invalid_change_target");
  await expect(send()).rejects.toThrow("review_quote_required");
  for (const wrong of ["historical", "caption", "  ", quote.normalize("NFD"), quote.replace("\r", ""), quote + " "])
    await expect(send(wrong)).rejects.toThrow("review_quote_not_found");
  expect((await get(workId)).steps[1].attempt.items).toBeUndefined();
  await send(quote);
  await restart();
  expect((await send(quote)).replayed).toBe(true);
  const saved = await get(workId);
  expect(saved.rule.version).toBe(4);
  expect(saved.steps[1].attempt.changeRequests[0].quote).toBe(quote);
  expect(saved.steps[0].correction.issues).toHaveLength(1);
  expect(JSON.stringify(await proof(workId))).not.toContain("🍁");
  expect(rt.bus.deliveries).toHaveLength(2);
});

it("distinguishes same-name outputs by producer and keeps omissions and evidence gaps expressible", async () => {
  const archive = { ...build, id: "archive", assignee: lead, produces: ["A"] };
  const step = { ...scopedReview, inputs: [
    { stepId: archive.id, item: "A" }, { stepId: build.id, item: "A", review: "target" },
    { stepId: build.id, item: "B", review: "quoted" },
  ] };
  const { workId } = await define([build, archive, step]);
  const [writer, old] = (await get(workId)).steps;
  await deliver(workId, writer.current, [item("A", "Incomplete"), item("B", "Current")]);
  await deliver(workId, old.current, [item("A", "Reference")], lead);
  const { submission } = (await get(workId, reviewer)).steps[0];
  const [historical, ref, other] = submission.arguments.consumed;
  expect(submission.reviewTargets).toEqual([
    { name: "A", ref, stepId: "build", quoteRequired: false },
    { name: "B", ref: other, stepId: "build", quoteRequired: true },
  ]);
  const body = { ...submission.arguments, items: feedback };
  const send = (changes: object[]) => call("work_submit", { ...body, changeRequests: changes }, reviewer);
  await expect(send([{ ref: historical, reason: "Missing section" }])).rejects.toThrow("invalid_change_target");
  await expect(send([{ ref, quote: "Reference", reason: "Wrong version" }])).rejects.toThrow("review_quote_not_found");
  await expect(call("work_submit", { ...body, consumed: [ref, other], changeRequests: [] }, reviewer))
    .rejects.toThrow("missing_input");
  await send([{ ref, reason: "Missing section" }, { ref: other, reason: "Fix title", quote: "Current" }]);
  const edit = (replacement: object, revision: number) => call("plan_set", {
    ...graph([replacement]), ...base(workId, "edit-" + revision, revision), mode: "edit",
  });
  const revised = { ...step, title: "Reconsider" };
  await edit(revised, 1);
  await restart();
  for (const index of [1, 2]) {
    const inputs = step.inputs.map((i, n) => n === index ? { ...i, review: undefined } : i);
    await expect(edit({ ...revised, inputs }, 2)).rejects.toThrow("unresolved_change_request");
  }
  const next = (await get(workId, reviewer)).steps[0].submission;
  await call("work_submit", { ...next.arguments, items: feedback, reviewGap: "Need an independent record" }, reviewer);
  const weaker = step.inputs.map(i => i.review ? { ...i, review: "target" } : i);
  await expect(edit({ ...step, inputs: weaker }, 2)).rejects.toThrow("review_incomplete");
  await edit(step, 2);
  expect((await get(workId)).rule.version).toBe(4);
});

it("keeps the previous verdict historical on a change of scope and checks only current bytes after a retry", async () => {
  const { workId } = await define([build, scopedReview]);
  const writer = (await get(workId)).steps[0].current;
  await deliver(workId, writer, [item("A", "639871"), item("B", "639871")]);
  const before = (await get(workId, reviewer)).steps[0];
  const clear = { ...before.submission.arguments, items: feedback, changeRequests: [] };
  await call("work_submit", clear, reviewer);
  await call("plan_set", {
    ...graph([{ ...scopedReview, inputs: scopedReview.inputs.map(i =>
      ({ ...i, review: i.item === "B" ? "quoted" : undefined })) }]),
    ...base(workId, "scope"), mode: "edit",
  });
  const changed = (await get(workId)).steps[1];
  expect(changed).toMatchObject({ status: "needs_recheck", recheck: before.current });
  await expect(call("work_submit", clear, reviewer)).rejects.toThrow("unavailable");
  await call("work_dispatch", {
    ...base(workId, "revise", 2), stepId: build.id, retryOf: writer, reason: "New original",
  });
  const retry = (await get(workId)).steps[0].current;
  await deliver(workId, retry, [item("A", "639871"), item("B", "639817")]);
  expect((await get(workId)).steps[1].recheck).toBe(before.current);
  await call("work_dispatch", {
    ...base(workId, "recheck", 2), stepId: scopedReview.id, retryOf: before.current, reason: "New subject",
  });
  const next = (await get(workId, reviewer)).steps[0].submission;
  const ref = next.reviewTargets[0].ref;
  expect(next.arguments.consumed).not.toContain(before.submission.arguments.consumed[1]);
  await expect(call("work_submit", { ...next.arguments, items: feedback,
    changeRequests: [{ ref, reason: "Earlier value", quote: "639871" }] }, reviewer))
    .rejects.toThrow("review_quote_not_found");
  await call("work_submit", { ...next.arguments, items: feedback, changeRequests: [] }, reviewer);
  expect((await get(workId)).state).toBe("awaiting_acceptance");
});

it("keeps the numeric check available when the last file is prose without adding it to ordinary prose", async () => {
  const decision = {
    ...consume("A", reviewer), requireInputReview: true,
    inputs: ["A", "B"].map(item => ({ stepId: build.id, item })),
  };
  const { workId } = await define([build, decision]);
  const attempt = (await get(workId)).steps[0].current;
  const outputs = (name: string) => [name, "source.md"].map((filename, i) => ({
    name: i ? "B" : "A", kind: "file", text: "Evidence",
    artifactId: file(filename, Buffer.from(i ? "Use decimal amounts" : "name,amount\nA,4.50")).id,
  }));
  const check = async (name: string, id: string) => {
    await deliver(workId, id, outputs(name));
    const step = (await get(workId, reviewer)).steps[0];
    const read = (ref: string) => call("work_open", { workId, attemptId: step.current, ref, format: "text" }, reviewer);
    const [a, b] = step.attempt.inputs;
    const page = await read(a.ref);
    expect(page.submission.instruction).not.toContain("table.summary");
    const last = await read(b.ref);
    expect(last.tables).toBeUndefined();
    expect(last.submission.instruction).toEqual((await get(workId, reviewer)).steps[0].submission.instruction);
    return last.submission.instruction;
  };
  expect(await check("entries.csv", attempt)).toContain("table.summary");
  const next = await redo(workId, attempt);
  expect(await check("details.txt", next.attemptId)).not.toContain("table.summary");
});

it("summarizes all authorized records after coverage, retains row evidence and observes replacement", async () => {
  const { input, selected, source } = await roomFiles();
  const { workId } = await call("work_start", input);
  const args = (await get(workId, builder)).steps[0].submission.arguments;
  const table = { columns: ["金额"], summary: { groupBy: ["编号"] } };
  const project = (actor = builder, extra = {}) =>
    call("work_open", { ...args, table: { ...table, ...extra } }, actor);
  const page = (offset: number) => call("work_open", { ...args, offset, format: "text" }, builder);
  await page(selected.byteSize - 1);
  await expect(project()).rejects.toThrow("original_not_read");
  let part = await page(0);
  while (part.nextOffset !== null) part = await page(part.nextOffset);
  await restart();
  const where = [{ column: "编号", values: ["A17"] }];
  await expect(project("user", { where })).rejects.toThrow("original_not_read");
  await expect(project(reviewer, { where })).rejects.toThrow("unavailable");
  await expect(project("user")).rejects.toThrow("original_not_read");
  await expect(project(reviewer)).rejects.toThrow("unavailable");
  const before = (await proof(workId)).reads;
  const result = await project();
  expect(result).toMatchObject({ ref: args.ref, contentHash: part.contentHash,
    table: { totalRows: 1601, summary: { groupBy: ["编号"], groups: [
      { key: ["T110"], count: 1600, values: [{ sum: "88000.00", max: { row: 1, ties: 1600 } }] },
      { key: ["A17"], count: 1, values: [{ sum: "109.00", max: { row: 1601 } }] },
    ] } } });
  expect(result.table.rows).toBeUndefined();
  expect(result.submission).toBeUndefined();
  const subset = await project(builder, { where });
  expect(subset.table).toMatchObject({ where, totalRows: 1601, matchedRows: 1,
    summary: { groups: [{ key: ["A17"], count: 1, values: [{ sum: "109.00", min: { row: 1601 } }] }] } });
  const all = await project(builder, { summary: {} });
  expect(all.table.summary.groups[0].values[0].sum).toBe("88109.00");
  const titled = await project(builder, { summary: { labels: ["编号"] } });
  expect(titled.table.summary.groups[0].values).toEqual([{
    column: "金额", sum: "88109.00",
    min: { value: "55.00", row: 1, ties: 1600, labels: [{ column: "编号", value: "T110" }] },
    max: { value: "109.00", row: 1601, ties: 1, labels: [{ column: "编号", value: "A17" }] },
  }]);
  for (const labels of [["unknown"], ["编号", "编号"]])
    await expect(project(builder, { summary: { labels } })).rejects.toThrow("invalid_columns");
  await expect(project(builder, { fromRow: 2 })).rejects.toThrow("invalid_table_request");
  for (const groupBy of [["unknown"], ["编号", "编号"]])
    await expect(project(builder, { summary: { groupBy } })).rejects.toThrow("invalid_columns");
  expect((await proof(workId)).reads).toEqual(before);
  await rt.bus.reviseMessage({ messageId: source.messageId, actorId: "user", text: "New instructions" });
  await expect(project()).rejects.toThrow("unavailable");
  await expect(project(builder, { where })).rejects.toThrow("unavailable");
  await expect(project(builder, { summary: { labels: ["编号"] } })).rejects.toThrow("unavailable");
});

it("projects exact columns only after the bound reader opened every byte, without crediting an extra read", async () => {
  const { input, selected, source } = await roomFiles();
  const { workId } = await call("work_start", input);
  const { submission } = (await get(workId, builder)).steps[0];
  const args = submission.arguments;
  const project = (fromRow = 1, actor = builder) =>
    call("work_open", { ...args, table: { columns: ["金额", "编号"], fromRow } }, actor);
  const read = (offset: number) => call("work_open", { ...args, offset, format: "text" }, builder);
  expect((await read(selected.byteSize - 1)).tables).toBeUndefined();
  await expect(project()).rejects.toThrow("original_not_read");
  let raw = await read(0);
  await expect(project()).rejects.toThrow("original_not_read");
  while (raw.nextOffset !== null) raw = await read(raw.nextOffset);
  expect(raw.tables.blocks).toBe(1);
  await expect(project(1, "user")).rejects.toThrow("original_not_read");
  await expect(project(1, reviewer)).rejects.toThrow("unavailable");
  await restart();
  const before = (await proof(workId)).reads;
  const rows = [];
  let fromRow: number | null = 1;
  while (fromRow) {
    const page = await project(fromRow);
    expect(page.contentHash).toBe(raw.contentHash);
    expect(page.ref).toBe(args.ref);
    expect(page.table).toMatchObject({ fromRow: rows.length + 1, totalRows: 1601, columns: ["金额", "编号"] });
    expect(page.table.rows.length).toBeLessThanOrEqual(64);
    expect(page.submission).toBeUndefined();
    rows.push(...page.table.rows);
    fromRow = page.table.nextRow;
  }
  expect(rows).toHaveLength(1601);
  expect(rows[1600]).toEqual(["109.00", "A17"]);
  expect((await proof(workId)).reads).toEqual(before);
  await expect(project(1602)).rejects.toThrow("invalid_row");
  await rt.bus.reviseMessage({ messageId: source.messageId, actorId: "user", text: "Use the revised source" });
  await expect(project()).rejects.toThrow("unavailable");
});

it("keeps report blocks separate, rejects malformed data and never substitutes a caption or a new attempt", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const csv = (s: string) => "~~~csv\n" + s + "\n~~~";
  const doc = [
    "~~~~md\n" + csv("A,B\nold,0") + "\n~~~~",
    csv("X,X\n1,2"),
    csv('ID,note,cost\n001,"a,b\nc",1.00000000000001\n002,=SUM(A1),0'),
    csv("x,y\n1"), csv('x,y\n"unclosed,1'), csv("x,y\n0," + "中".repeat(3200)),
    "~~~tsv\nA\tB\n9\t07\n~~~",
  ].join("\n");
  const f = file("audit.md", Buffer.from(doc));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "old,0", artifactId: f.id }]);
  const { submission } = (await get(workId, reviewer)).steps[0];
  const args = submission.arguments;
  const project = (block: number, columns: string[], extra = {}) =>
    call("work_open", { ...args, table: { block, columns }, ...extra }, reviewer);
  let page = await call("work_open", { ...args, format: "text" }, reviewer);
  while (page.nextOffset !== null) page = await call("work_open", { ...args, format: "text", offset: page.nextOffset }, reviewer);
  expect(page.tables.blocks).toBe(6);
  await expect(project(1, ["X"])).rejects.toThrow("ambiguous_headers");
  expect((await project(2, ["cost", "ID", "note"])).table.rows).toEqual([
    ["1.00000000000001", "001", "a,b\nc"], ["0", "002", "=SUM(A1)"],
  ]);
  await expect(project(2, ["ID", "ID"])).rejects.toThrow("invalid_columns");
  await expect(project(2, ["id"])).rejects.toThrow("invalid_columns");
  await expect(project(2, ["ID"], { offset: 0 })).rejects.toThrow("invalid_table_request");
  for (const block of [3, 4]) await expect(project(block, ["x"])).rejects.toThrow("invalid_table");
  const extremes = (block: number, column: string, labels: string[]) =>
    call("work_open", { ...args, table: { block, columns: [column], summary: { labels } } }, reviewer);
  const costs = (await extremes(2, "cost", ["ID", "note"])).table.summary.groups[0].values[0];
  expect(costs.max.labels).toEqual([{ column: "ID", value: "001" }, { column: "note", value: "a,b\nc" }]);
  expect(costs.min.labels[1]).toEqual({ column: "note", value: "=SUM(A1)" });
  await expect(extremes(5, "x", ["y"])).rejects.toThrow("summary_too_large");
  expect((await extremes(5, "x", [])).table.summary.groups[0].values[0].sum).toBe("0");
  expect((await extremes(6, "A", ["B"])).table.summary.groups[0].values[0].min.labels[0].value).toBe("07");
  await expect(project(5, ["y"])).rejects.toThrow("table_row_too_large");
  expect((await project(5, ["x"])).table.rows).toEqual([["0"]]);
  expect((await project(6, ["B"])).table.rows).toEqual([["07"]]);
  await expect(call("work_open", { ...args, table: { block: 6, columns: ["B"], delimiter: "," } }, reviewer)).rejects.toThrow("invalid_table_request");
  await expect(project(7, ["B"])).rejects.toThrow("unknown_table");
  await redo(workId, a);
  await expect(project(6, ["B"])).rejects.toThrow("unavailable");
});

it("preserves explicit empty fields and row positions across delimiters, blank lines and pages", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const values = Array.from({ length: 63 }, (_, i) => "00" + i);
  const data = [" id ", ...values, "", '""', "", '"a,b', 'c"', '"a""b"', ""].join("\r\n");
  const f = file("ids.csv", Buffer.from("\uFEFF" + data));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "ids", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const project = (columns: string[], fromRow = 1) =>
    call("work_open", { ...args, table: { columns, fromRow } }, reviewer);
  await expect(project(["id"])).rejects.toThrow("original_not_read");
  const page = await call("work_open", { ...args, format: "text" }, reviewer);
  const reads = (await proof(workId)).reads;
  const first = await project([" id "]);
  expect(first.contentHash).toBe(page.contentHash);
  expect(first.table.headerAliases).toBeUndefined();
  expect(first.table).toMatchObject({ totalRows: 66, nextRow: 65, rows: [...values.map(s => [s]), [""]] });
  await expect(project(["id", " id "])).rejects.toThrow("invalid_columns");
  await expect(project([" id"])).rejects.toThrow("invalid_columns");
  await restart();
  const last = await project(["id"], first.table.nextRow);
  expect(last.table.headerAliases).toEqual([{ selector: "id", original: " id ", position: 1 }]);
  expect(last.table).toMatchObject({ fromRow: 65, nextRow: null, rows: [["a,b\r\nc"], ['a"b']] });
  expect((await proof(workId)).reads).toEqual(reads);
});

it.each([
  ["ids.csv", "id\n001\n002\n", [["001"], ["002"]]],
  ["ids.csv", "id;code\n\n001;x\n002;y\n", [["001"], ["002"]]],
  ["ids.tsv", 'id\nA\n""\nB\n', [["A"], [""], ["B"]]],
  ["ids.md", '~~~csv\nid\nA\n""\nB\n~~~', [["A"], [""], ["B"]]],
  ["ids.csv", 'id\nA\n"unfinished', "invalid_table"],
  ["ids.tsv", 'id\tvalue\na\t1\n""\n', "invalid_table"],
  ["ids.csv", 'id, id \nA,B\n', "ambiguous_headers"],
  ["ids.csv", '""\nA\nB', "ambiguous_headers"],
] as const)("checks the original record structure in %s (%#)", async (name, text, expected) => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const f = file(name, Buffer.from(text));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "ids", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  await call("work_open", { ...args, format: "text" }, reviewer);
  const request = call("work_open", { ...args, table: { columns: ["id"] } }, reviewer);
  if (typeof expected === "string") await expect(request).rejects.toThrow(expected);
  else expect((await request).table.rows).toEqual(expected);
});

it("explains oversized tables only after the attempt has read the whole original", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const attempt = (await get(workId)).steps[0].current;
  const f = file("many.csv", Buffer.from("id,amount\n" + "A,1\n".repeat(65_536)));
  await deliver(workId, attempt, [{ name: "A", kind: "artifact", text: "total", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const open = (offset: number) => call("work_open", { ...args, format: "text", offset }, reviewer);
  expect((await open(f.byteSize - 1)).tables).toBeUndefined();
  let page = await open(0);
  while (page.nextOffset !== null) page = await open(page.nextOffset);
  expect(page.tables).toMatchObject({ blocks: 0, maxBytes: 256 * 1024 });
  expect(page.submission.instruction).not.toContain("table.summary");
  await expect(call("work_open", { ...args, table: { columns: ["id"] } }, reviewer)).rejects.toThrow("table_unavailable");
});

it("shows original names for trimmed summary selectors, including labels, within the header bound", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const source = " key , amount ,  owner  ,note" + " ".repeat(9000) + "\nA,4.50,M,17";
  const f = file("sheet.csv", Buffer.from(source));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "sheet", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const open = (offset: number) => call("work_open", { ...args, format: "text", offset }, reviewer);
  const first = await open(0);
  const request = { columns: ["amount", "note"], summary: { groupBy: ["key"], labels: ["owner"] } };
  const read = () => call("work_open", { ...args, table: request }, reviewer);
  await expect(read()).rejects.toThrow("original_not_read");
  await open(first.nextOffset);
  const { table } = await read();
  expect(table.columns).toEqual(request.columns);
  expect(table.headerAliases).toEqual([
    { selector: "amount", position: 2, original: " amount " }, { selector: "note", position: 4 },
    { selector: "key", position: 1, original: " key " }, { selector: "owner", position: 3, original: "  owner  " },
  ]);
  expect(table.summary.groups[0].values[0].max.labels).toEqual([{ column: "owner", value: "M" }]);
});

it("uses the same exact filters for sparse row pages and summaries after a restart", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const rows = Array.from({ length: 141 }, (_, i) => [i % 2 ? "A" : "a", "J" + i, i % 3 ? "x" : "y", "1.01"]);
  const text = " cohort ,id,stage,ms\n" + rows.map(r => r.join(",")).join("\n") + "\nA,P9,x,9.00\nA,JZ,z,4";
  const f = file("run.csv", Buffer.from(text));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "data", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const where = [{ column: "cohort", values: ["A"] }, { column: "id", match: "prefix", values: ["J"] },
    { column: "stage", values: ["x", "y"] }];
  const read = (extra = {}) => call("work_open", { ...args, table: { columns: ["ms"], where, ...extra } }, reviewer);
  await expect(read()).rejects.toThrow("original_not_read");
  await call("work_open", { ...args, format: "text" }, reviewer);
  const before = (await proof(workId)).reads;
  const first = await read();
  expect(first.table).toMatchObject({ totalRows: 143, matchedRows: 70, fromRow: 1, nextRow: 130, where,
    headerAliases: [{ selector: "cohort", original: " cohort ", position: 1 }] });
  expect(first.table.rowNumbers).toEqual(Array.from({ length: 64 }, (_, i) => 2 * i + 2));
  await restart();
  const last = await read({ fromRow: first.table.nextRow });
  expect(last.table.rowNumbers).toEqual([130, 132, 134, 136, 138, 140]);
  expect(last.table.nextRow).toBeNull();
  expect(last.table.rows).toHaveLength(6);
  expect((await read({ fromRow: 142 })).table).toMatchObject({ matchedRows: 70, rows: [], rowNumbers: [], nextRow: null });
  const total = await read({ summary: { labels: ["id"] } });
  expect(total.table).toMatchObject({ matchedRows: 70, totalRows: 143, summary: { groups: [
    { count: 70, values: [{ sum: "70.70", max: { row: 2, ties: 70, labels: [{ column: "id", value: "J1" }] } }] },
  ] } });
  expect(total.table.rows).toBeUndefined();
  expect((await read({ fromRow: 2, columns: ["id"] })).table.rows[0][0]).toBe("J1");
  const none = [{ column: "stage", values: [""] }];
  expect((await read({ where: none, summary: {} })).table).toMatchObject({ matchedRows: 0, summary: { groups: [] } });
  for (const bad of [
    [{ column: "unknown", values: ["x"] }], [where[0], { column: " cohort ", values: ["A"] }],
  ]) await expect(read({ where: bad })).rejects.toThrow("invalid_columns");
  await expect(read({ where: [{ column: "id", match: "prefix", values: [""] }] })).rejects.toThrow("empty_prefix");
  for (const bad of [[], [{ column: "id", values: [] }], [{ column: "id", values: [1] }],
    [{ column: "id", values: ["x"], match: "regex" }], [{ column: "id", values: ["x".repeat(129)] }],
    [{ column: "id", values: Array(13).fill("x") }], Array(9).fill(where[0])])
    await expect(read({ where: bad })).rejects.toThrow();
  expect((await proof(workId)).reads).toEqual(before);
});

it("resumes a byte-limited filtered page at the unreturned original in a Markdown attachment", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const x = "中".repeat(1500);
  const f = file("lines.md", Buffer.from("~~~tsv\nkey\ttext\n0001\t" + x + "\n1\tother\n0001\t" + x + "\n~~~"));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "table", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const open = (extra = {}) => call("work_open", { ...args, ...extra }, reviewer);
  const table = { columns: ["text"], where: [{ column: "key", values: ["0001"] }] };
  const first = await open({ format: "text" });
  await expect(open({ table })).rejects.toThrow("original_not_read");
  await open({ format: "text", offset: first.nextOffset });
  expect((await open({ table })).table).toMatchObject({ rows: [[x]], rowNumbers: [1], nextRow: 3 });
  expect((await open({ table: { ...table, fromRow: 3 } })).table).toMatchObject({ rows: [[x]], rowNumbers: [3], nextRow: null });
});

it("reports auto-detected separators and can explicitly preserve semicolons inside a CSV value", async () => {
  const { workId } = await define([{ ...build, produces: ["A"] }, consume("A", reviewer)]);
  const a = (await get(workId)).steps[0].current;
  const f = file("accounts.csv", Buffer.from("account;status\nA17;pending\nA18;done\n"));
  await deliver(workId, a, [{ name: "A", kind: "artifact", text: "accounts", artifactId: f.id }]);
  const args = (await get(workId, reviewer)).steps[0].submission.arguments;
  const read = (columns: string[], delimiter?: string) => call("work_open", { ...args, table: { columns, delimiter } }, reviewer);
  await expect(read(["account;status"], ",")).rejects.toThrow("original_not_read");
  const page = await call("work_open", { ...args, format: "text" }, reviewer);
  expect(page.tables.instruction).toContain("delimiter");
  const before = (await proof(workId)).reads;
  const auto = await read(["account", "status"]);
  expect(auto.interpretation).toContain("non-comma");
  expect(auto.table).toMatchObject({ delimiter: ";", rows: [["A17", "pending"], ["A18", "done"]] });
  const comma = await read(["account;status"], ",");
  expect(comma.table).toMatchObject({ delimiter: ",", rows: [["A17;pending"], ["A18;done"]] });
  expect(comma.contentHash).toBe(auto.contentHash);
  await expect(read(["account"], ",")).rejects.toThrow("invalid_columns");
  expect((await proof(workId)).reads).toEqual(before);
});
