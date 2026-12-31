import { storeArtifact } from "../artifacts.js";
import { it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import {
  roomId, builder, reviewer, lead, rt, call, overview, configure, get, def, grant, propose, decide,
  query, restart, individual, proposeMethod, proposalCases, evaluate, report, runJob, money,
  contrasts, previewAgent, applyAgent, createAgent, follow, asIds, approvedVersion,
} from "../../__tests__/fixtures/learning.js";

async function reviewLedger(content: Buffer) {
  await configure({ enabled: ["individual"] });
  const grantId = await grant(await def("Keep two decimals"));
  const v = await individual([grantId]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  return { ...await reviewFile(content, v.id), v, grantId };
}

async function reviewFile(content: Buffer, version: string, markdown = false, requireInputReview = false) {
  const { workId } = await call("plan_set", {
    roomId, objective: "Review refund", autoDispatch: true, idempotencyKey: "file-check",
    steps: [
      { id: "data", title: "Supply ledger", effect: "local", assignee: lead, produces: ["ledger"] },
      { id: "use", title: "Review", effect: "local", assignee: builder, produces: ["result"],
        ...(requireInputReview ? { requireInputReview: true } : {}),
        inputs: [{ stepId: "data", item: "ledger" }] },
    ],
  });
  const upload = (actor: string, bytes: Buffer) => storeArtifact(rt, {
    name: markdown ? "report.md" : "ledger.json", mime: markdown ? "text/markdown" : "application/json", content: bytes, sender: rt.bus.sessions.get(actor)!, conversationId: roomId,
  });
  const artifact = upload(lead, content);
  const first = (await call("work_get", { workId }, lead)).steps[0];
  await call("work_submit", { workId, attemptId: first.current, idempotencyKey: "upload",
    items: [{name:"ledger", text:'{"amount":"90.00"}', kind:"file", artifactId:artifact.id}] }, lead);
  const view = async () => (await call("work_get", { workId }, builder)).steps[0];
  const step = await view();
  const inputRef = step.attempt.inputs[0].ref;
  const binding = { workId, attemptId: step.current, version };
  const open = (offset: number, format = "text") => call("work_open", {
    workId, attemptId: step.current, ref: inputRef, offset, format,
  }, builder);
  const check = (args: object, actor = builder) => call("individual_review", { ...binding, ...args }, actor);
  const audit = async () => (await call("work_evidence", { workId })).attempts[1];
  return { workId, upload, artifact, view, step, inputRef, open, check, audit };
}

it("checks the same Markdown across draft, bound input and upload while matching the original bytes", async () => {
  await configure({ enabled: ["individual"] });
  const input = await contrasts([
    "\ufeff  # Evidence\nchecked\n   # Risks\nnetwork",
    "# Evidence\nok\n# Risks\n",
    "# Evidence\n# Risks\nlatency",
  ]);
  const v = await proposeMethod(input, { sections: ["evidence", "risks"] });
  const holdout = await contrasts(["## Risks\nprice\n## Evidence\nlog", "## Evidence\nreport", "## Risks\nunknown"]);
  holdout.labels[holdout.grants[0]!]!.protected = true;
  await call("individual_evaluate", { version: v.id, hash: v.hash, grants: holdout.grants, labels: holdout.labels });
  await runJob(3);
  await decide(v.id);
  const report = "## Evidence\r\nLog\r\n## Risks\r\nOne run";
  const example = "\ufeff~~~md\r\n" + report + "\r\n~~~";
  const { open, check, upload, inputRef, audit } = await reviewFile(Buffer.from(example), v.id, true);
  const page = await open(0);
  expect(page.text).toBe(example);
  for (const source of [{ draft: example }, { inputRef }, { artifactId: upload(builder, Buffer.from(example)).id }]) {
    const result = await check(source);
    expect(result.issues).toEqual(["Missing or empty section: evidence", "Missing or empty section: risks"]);
    expect(result.findings).toEqual([
      { section: "evidence", reason: "missing_heading" }, { section: "risks", reason: "missing_heading" },
    ]);
  }
  for (const prefix of ["", "  ", "\ufeff", "\ufeff   "]) {
    const draft = prefix + report;
    expect((await check({ draft })).verdict).toBe("pass");
    expect((await check({ artifactId: upload(builder, Buffer.from(draft)).id })).verdict).toBe("pass");
  }
  expect((await check({ draft: "    " + report })).verdict).toBe("flag");
  const other = upload(builder, Buffer.from(example.slice(1)));
  await call("work_submit", { ...page.submission.arguments, usedResources: [v.id],
    items: [{ name: "result", kind: "file", text: "Example", artifactId: other.id }] }, builder);
  expect((await audit()).checks).toEqual([{ version: v.id, calls: 12, unknown: 0,
    inputs: [{ ref: inputRef, verdict: "flag" }], outputs: [] }]);
});

it("separates a JSON encoding signature from invalid whitespace and from the check digest", async () => {
  const plain = '{"amount":"83.20"}';
  const { check, open, inputRef, audit, upload } = await reviewLedger(Buffer.from(plain));
  await open(0);
  const draft = "\ufeff" + plain;
  for (const source of [{ draft }, { artifactId: upload(builder, Buffer.from(draft)).id }])
    expect((await check(source)).verdict).toBe("pass");
  expect((await check({ draft: "\u00a0" + plain })).issues).toEqual(["invalid_json"]);
  expect((await audit()).checks[0].inputs).toEqual([]);
  expect((await check({ inputRef })).verdict).toBe("pass");
  expect((await audit()).checks[0].inputs).toEqual([{ ref: inputRef, verdict: "pass" }]);
});

it("advises only live, supplied checks once the worker has the full file, without declaring use", async () => {
  const { step, v, open, view } = await reviewLedger(Buffer.from("1".repeat(9000)));
  expect(step.submission.beforeSubmit).toBeUndefined();
  const page = await open(0);
  expect(page.submission).toBeUndefined();
  expect(page.nextOffset).toBeGreaterThan(0);
  const supplies = (await overview()).supplies.length;
  const last = (await open(page.nextOffset)).submission;
  expect(last.beforeSubmit).toMatchObject({
    tool: "keelbay_individual_review", checks: [{ format: "JSON", version: v.id }],
  });
  expect(last.beforeSubmit.reviewInputs).toBeUndefined();
  expect(last.arguments.usedResources).toBeUndefined();
  expect((await overview()).supplies).toHaveLength(supplies);
  expect((await view()).submission.beforeSubmit).toEqual(last.beforeSubmit);
  expect((await report(v)).activity.calls).toBe(0);
  await configure({ enabled: [] });
  expect((await open(page.nextOffset)).submission.beforeSubmit).toBeUndefined();
});

it("distinguishes checking the reviewer's report from checking the upstream original", async () => {
  await configure({ enabled: ["individual"] });
  const v = await individual([await grant(await def("Keep two decimals"))]);
  await evaluate(v, await proposalCases());
  await runJob(3);
  await decide(v.id);
  const { open, step, check, inputRef, audit, upload } = await reviewFile(Buffer.from(money("1.1")), v.id, false, true);
  expect(step.submission.beforeSubmit).toBeUndefined();
  const { submission } = await open(0);
  expect(submission.beforeSubmit.reviewInputs).toEqual([{ name: "ledger", inputRef }]);
  expect(submission.requiredDecision).toEqual({ oneOf: ["attestations", "changeRequests", "reviewGap"] });
  const draft = money("10.00");
  const answer = await check({ draft });
  expect(answer).toMatchObject({ verdict: "pass", source: { draft: true } });
  expect(JSON.stringify(answer)).not.toContain(draft);
  expect((await audit()).checks[0].inputs).toEqual([]);
  const artifactId = upload(builder, Buffer.from(draft)).id;
  expect((await check({ artifactId })).source).toEqual({ artifactId });
  expect((await audit()).checks[0].inputs).toEqual([]);
  const [target] = submission.beforeSubmit.reviewInputs;
  expect(await check({ inputRef: target.inputRef })).toMatchObject({ verdict: "flag", source: { inputRef } });
  expect((await audit()).checks[0].inputs).toEqual([{ ref: inputRef, verdict: "flag" }]);
});

it("matches a checked draft including terminal whitespace to only the same submitted bytes", async () => {
  const raw = '{"amount":"83.20"}\r\n';
  const { check, upload, open, audit, v } = await reviewLedger(Buffer.from(raw.trim()));
  expect((await check({ draft: raw })).verdict).toBe("pass");
  expect((await audit()).checks[0].inputs).toEqual([]);
  const file = upload(builder, Buffer.from(raw));
  const { submission } = await open(0);
  await call("work_submit", { ...submission.arguments, usedResources: [v.id],
    items: [{ name: "result", kind: "file", artifactId: file.id, text: "Corrected ledger" }] }, builder);
  expect((await audit()).checks[0].outputs).toMatchObject([{ verdict: "pass" }]);
});

it("checks read originals and the worker's own upload without retyping, changing reads or trusting captions", async () => {
  const raw = JSON.stringify({ note: "账".repeat(4000), amount: "83.2" }) + "\r\n";
  const { open, workId, v, step, audit, check, inputRef, upload } = await reviewLedger(Buffer.from(raw));
  await expect(check({ inputRef })).rejects.toThrow("original_not_read");
  const page = await open(0);
  await expect(check({ inputRef })).rejects.toThrow("original_not_read");
  const last = await open(page.nextOffset);
  expect(page.text + last.text).toBe(raw);
  const receipts = async () => (await call("work_evidence", { workId })).reads;
  const before = await receipts();
  expect((await report(v)).activity.calls).toBe(0);
  const negative = await check({ inputRef });
  expect(negative).toMatchObject({ verdict: "flag", issues: ["amount: money"] });
  expect(JSON.stringify(negative)).not.toContain("账");
  const fixed = upload(builder, Buffer.from(raw.replace("83.2", "83.20")));
  expect((await check({ artifactId: fixed.id })).verdict).toBe("pass");
  expect(await receipts()).toEqual(before);
  const args = { artifactId: fixed.id, name: "result", kind: "file", text: "Caption only" };
  await call("work_submit", { ...last.submission.arguments, usedResources: [v.id], items: [args] }, builder);
  await expect(check({ inputRef })).rejects.toThrow("stale_attempt");
  restart();
  expect((await audit()).checks).toEqual([{ version: v.id, calls: 2, unknown: 0,
    inputs: [{ ref: inputRef, verdict: "flag" }], outputs: [{ ref: "output:" + step.current + "/result", verdict: "pass" }] }]);
  expect((await report(v)).activity.checkedOutputs).toBeUndefined();
});

it("cannot substitute another input, uploader, binding or check source", async () => {
  const { check, inputRef, open, v, artifact, grantId, upload } = await reviewLedger(Buffer.from('{"amount":15}'));
  await open(0);
  const own = upload(builder, Buffer.from('{"amount":"15.00"}'));
  for (const args of [{}, { draft: "  " }, { draft: "\ud800" }, { draft: "ok", inputRef }, { artifactId: own.id, inputRef }, { inputRef: inputRef + "x" },
    { artifactId: artifact.id }, { inputRef, attemptId: "other" }, { inputRef, roomId: "other" }])
    await expect(check(args)).rejects.toThrow();
  await expect(check({ inputRef }, reviewer)).rejects.toThrow();
  await expect(call("individual_review", { version: v.id, roomId, artifactId: own.id }, builder)).rejects.toThrow();
  expect((await report(v)).activity.calls).toBe(0);
  await call("context_revoke", { grantId });
  await expect(check({ inputRef })).rejects.toThrow();
  await expect(check({ artifactId: own.id })).rejects.toThrow();
});

it("enforces the native turn's file access on the catalog and direct review call", async () => {
  const { upload, step, v, workId, audit } = await reviewLedger(Buffer.from("{}"));
  const artifactId = upload(builder, Buffer.from('{"amount":"45.00"}')).id;
  const tool = "keelbay_individual_review";
  const schema = (allowed?: string[]) => rt.modules.catalog(builder, allowed).tools.find(t => t.name === tool)?.inputSchema;
  expect(schema()).toHaveProperty("properties.artifactId");
  expect(schema([tool])).not.toHaveProperty("properties.artifactId");
  const allocation = rt.bus.messages.find(m => m.dispatch?.ref === step.current)!;
  const delivery = rt.bus.deliveriesForMessage(allocation.id).find(d => d.recipientSessionId === builder)!;
  const run = (allowed: string[]) => rt.modules.call(builder, tool,
    { workId, attemptId: step.current, version: v.id, artifactId }, undefined,
    { id: delivery.submissionId!, messageId: allocation.id, assignment: step.current, allowed });
  expect(() => run([tool])).toThrow("purpose_denied");
  expect((await audit()).checks ?? []).toHaveLength(0);
  expect(run([tool, "keelbay_artifact_get"])).toMatchObject({ verdict: "pass" });
  await configure({ enabled: [] });
  expect(schema()).toBeUndefined();
  expect(() => run([tool, "keelbay_artifact_get"])).toThrow();
});

it("non-UTF8 originals and changed vault bytes never yield a verdict", async () => {
  const { open, check, v, inputRef, artifact } = await reviewLedger(Buffer.from([0xff, 0x61]));
  await open(0, "base64");
  await expect(check({ inputRef })).rejects.toThrow("not_utf8");
  writeFileSync(artifact.storageKey, "XX");
  await expect(check({ inputRef })).rejects.toThrow("artifact_changed");
  expect((await report(v)).activity.calls).toBe(0);
});

it("frees a revoked topic for explicit adoption before cleanup while keeping exposed readers isolated", async () => {
  await configure();
  const owner = await grant(await def("Initial decision"));
  const old = await propose([owner]);
  await decide(old.id);
  const replacement = await propose([await grant(await def("New approval"))], { content: "Use cents" });
  await expect(decide(replacement.id)).rejects.toThrow("conflicting_asset");
  expect((await query())[0].version).toBe(old.id);
  await call("context_revoke", { grantId: owner });
  expect(await query()).toEqual([]);
  expect(await get(old.id)).toMatchObject({ supported: false, active: false });
  expect((await get(replacement.id)).conflict).toBe(false);
  await decide(replacement.id);
  expect(asIds(await query())).toEqual([replacement.id]);
  // A new approved version cannot cleanse this session's earlier exposure.
  await expect(call("work_start", {
    roomId, objective: "Check refund", assignee: builder, effect: "local",
    requiredItems: ["review"], idempotencyKey: "exposed",
  })).rejects.toThrow("incompatible_access_choose_another_session");
  restart();
  await rt.modules.tick();
  expect((await get(old.id)).redacted).toBe(true);
  expect(asIds(await query())).toEqual([replacement.id]);
});

it("frees dependent topics when the original grant ends, without overriding a reversible suspension", async () => {
  await configure();
  const ref = await grant(await def("Rate of exchange"));
  const base = await propose([ref], { topic: "rate" });
  await decide(base.id);
  const g = await grant(await def("Conversion policy"));
  const old = await propose([g], { parents: [base.id] });
  await decide(old.id);
  const next = await propose([g], { content: "Updated decision" });
  await configure({ enabled: [] });
  await configure();
  expect((await get(next.id)).conflict).toBe(true);
  await call("context_revoke", { grantId: ref });
  expect((await get(next.id)).conflict).toBe(false);
  await decide(next.id);
  expect(asIds(await query())).toEqual([next.id]);
});

it("uses the same reservation when previewing an inherited version before and after cleanup", async () => {
  await configure();
  const { v, original } = await approvedVersion();
  const a = await createAgent(v.id);
  const op = follow(a);
  await grant(original, reviewer);
  const g = await grant(await def("Local choice"), reviewer);
  const local = await propose([g]);
  await decide(local.id);
  const blocked = await previewAgent(op);
  expect(blocked.targets[0].entries[0].status).toBe("unavailable");
  await call("context_revoke", { grantId: g });
  const ready = await previewAgent(op);
  expect(ready.targets[0].entries[0].status).toBe("available");
  await expect(applyAgent(op, blocked.preview)).rejects.toThrow("preview_changed");
  await applyAgent(op, ready.preview);
  expect(asIds(await query(reviewer))).toEqual([v.id]);
  await rt.modules.tick();
  restart();
  expect(asIds(await query(reviewer))).toEqual([v.id]);
});
