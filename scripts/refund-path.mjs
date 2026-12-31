import { settlementMethod } from "./verification/practice-fixture.mjs";
// node --import tsx scripts/refund-path.mjs
// Isolated HTTP + agent clients, real transcript reader and SQLite, deterministic
// workers. Exercise the contract itself, including a deliberately broken version.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { refundFixture, check } from "./refund-fixture.mjs";
import { KeelbayClient } from "../packages/mcp/src/client.ts";
import { fixtureRequest } from "./fixture-http.ts";
import { teamFixture } from "./team-fixture.mjs";

const { dir, home, roomId, B, C, D, scope, original, revised, final, launch } = refundFixture();
let server = await launch();
async function close() {
  server.server.closeAllConnections();
  await new Promise((resolve) => server.server.close(resolve));
}
const url = () => "http://127.0.0.1:" + server.port;
const post = async (p, data = {}) => {
  const r = await fixtureRequest(url() + "/api/" + p, { method: "POST", body: JSON.stringify(data) });
  const result = await r.json();
  assert(r.ok, p + " · " + result.error);
  return result;
};
const client = (id) => new KeelbayClient(url(), { sessionId: id, home });
const tool = (name, data = {}, id) =>
  id ? client(id).invoke("keelbay_" + name, data) : post("tools/keelbay_" + name, data);
const send = async (source, text) => (await post("conversations/" + source + "/send", { text })).message;
let sequence = 0;
const key = () => "fixture" + ++sequence;
const log = (stage, details) => console.log(JSON.stringify({ stage, ...details }));
const get = (workId, actor) => tool("work_get", { workId }, actor);
const current = async (workId, actor) => (await get(workId, actor)).steps.find((s) => s.submission);
const submit = (workId, s, actor, items, usedResources) =>
  tool(
    "work_submit",
    {
      workId,
      attemptId: s.current,
      items,
      idempotencyKey: key(),
      consumed: s.attempt.inputs.map((i) => i.ref),
      usedResources,
    },
    actor,
  );
const accept = async (workId, note) => {
  const w = await get(workId);
  assert.equal(w.state, "awaiting_acceptance");
  await tool("work_accept", {
    workId,
    note,
    attemptIds: w.steps.map((s) => s.current),
    expectedRevision: w.revision,
    idempotencyKey: key(),
  });
  const done = await get(workId);
  assert.equal(done.state, "completed");
  return done;
};
const publish = async (selection) => {
  const view = await tool("context_preview", selection);
  assert.equal(view.count, selection.refs.length);
  assert.equal(view.includesAttachments, false);
  assert(!JSON.stringify(view).includes("PRIVATE-DO-NOT-RETURN"));
  return tool("context_grant", { selection, preview: view.preview, idempotencyKey: key() });
};
const learning = async (source, text, recipients) => {
  const m = await send(source, text);
  const row = (await tool("search", { source, query: "", limit: 1 })).matches[0];
  assert.equal(row.messageId, m.id);
  const ids = [];
  for (const recipient of recipients)
    ids.push(
      (await publish({ source, recipient, allowLearning: true, refs: [row.ref], objective: "owner-approved example" }))
        .id,
    );
  return ids;
};
const adopt = (v) =>
  tool("asset_decide", {
    assetId: v.assetId,
    version: v.id,
    hash: v.hash,
    expectedRevision: v.revision,
    action: "adopt",
    reason: "Checked exact original and scope",
  });
const evaluate = async (v, grants) => {
  await tool(v.mode + "_evaluate", { version: v.id, hash: v.hash, grants });
  for (let i = 0; i < grants.length; i++) {
    server.runtime.modules.lastForeground = 0;
    await server.runtime.modules.tick();
  }
  const r = await tool(v.mode + "_report", { version: v.id });
  assert.equal(r.status, "passed", r.reason);
  return r;
};
const open = async (workId, step, ref, id) => {
  const page = await tool("work_open", { workId, attemptId: step.current, ref, format: "text" }, id);
  assert.equal(page.nextOffset, null);
  assert.equal(page.contentHash, createHash("sha256").update(page.text).digest("hex"));
  return JSON.parse(page.text);
};
try {
  const [source, secret] = await Promise.all(
    ["payments", "private"].map(
      async (nativeIdentity) =>
        (
          await post("sessions", {
            provider: "codex",
            adapterId: "codex-native",
            nativeIdentity,
            displayName: "Same title",
            workdir: dir,
          })
        ).id,
    ),
  );
  assert.notEqual(source, secret);
  for (const id of [source, secret]) {
    assert.equal((await tool("search", { query: "退款", source: id })).matches.length, 0);
    assert.equal((await tool("history_index", { source: id, action: "start" })).count, 73);
  }
  const project = await tool("project_set", { title: "Payments", sources: [source, secret] });
  const query = { projectId: project.id, query: "退款" };
  assert.equal((await tool("search", query, B)).matches.length, 0);
  const rows = (await tool("search", { ...query, source })).matches;
  assert.equal(rows.length, 2);
  const grant = await publish({
    source,
    recipient: B,
    projectId: project.id,
    objective: "接手退款兼容性评审",
    refs: rows.map((r) => r.ref),
  });
  const allowed = await tool("search", query, B);
  assert.equal(allowed.matches.length, 2);
  assert(!JSON.stringify(allowed).includes(secret));
  assert.equal((await tool("search", query, C)).matches.length, 0);
  const texts = await Promise.all(allowed.matches.map(async (m) => (await tool("read", { ref: m.ref }, B)).text));
  assert.deepEqual(texts.sort(), [original, revised].sort());
  assert.equal(server.runtime.bus.deliveries.length, 0);
  const retained = allowed.matches[0].ref;
  const old = client(B);
  await close();
  server = await launch();
  await assert.rejects(() => old.invoke("keelbay_read", { ref: retained }));
  assert(texts.includes((await tool("read", { ref: retained }, B)).text));
  await tool("context_revoke", { grantId: grant.id });
  await assert.rejects(() => tool("read", { ref: retained }, B));
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: ["team", "individual", "memory"],
    paused: false,
    dailySteps: 20,
    idleSeconds: 1,
  });
  await assert.rejects(() =>
    tool("memory_propose", { topic: "refund", scope, kind: "fact", content: "forbidden", grants: [grant.id] }),
  );
  log("handoff", {
    rows: 73,
    position: 3,
    coverage: allowed.coverage,
    texts,
    privateHits: 0,
    restart: true,
    revoked: true,
    sourceWakes: 0,
  });

  const bind = (message) => ({ messageId: message.id, revision: message.revision });
  const initial = await send(roomId, "v1 仅支持整数分。");
  const separate = async (objective, sources, actor, value) => {
    const { workId } = await tool("work_start", {
      roomId,
      objective,
      assignee: actor,
      effect: "local",
      requiredItems: ["review"],
      inputs: sources,
      idempotencyKey: key(),
    });
    const a = await current(workId, actor);
    await submit(workId, a, actor, [{ name: "review", text: value }]);
    return accept(workId, "Checked original for " + objective);
  };
  const early = await separate("Check v1", [bind(initial)], C, "v1: 1003 cents verified");
  const login = await separate("Check login", [], D, "Login control preserved");
  await send(roomId, revised);
  assert.equal((await get(early.workId)).state, "completed");
  const decision = await post("messages/" + initial.id + "/revise", { text: final });
  const stale = await get(early.workId);
  assert.equal(stale.state, "blocked");
  assert(!stale.accepted);
  assert.equal(stale.acceptances[0].status, "invalidated");
  const handoff = await tool(
    "handoff",
    {
      roomId,
      recipient: C,
      objective: "复核最新决定",
      refs: [(await tool("search", { roomId, query: "四舍五入" }, B)).matches[0].ref],
    },
    B,
  );
  assert.equal(handoff.sent, false);
  assert.equal(handoff.items[0].preview, final);
  log("revision", {
    early: early.workId,
    old: stale.acceptances[0].status,
    latest: bind(decision),
    login: login.workId,
  });

  const originals = (await post("rooms", { title: "Fresh approved examples" })).id;
  const [bGrant, cGrant] = await learning(originals, final, [B, C]);
  const personal = await adopt(
    await tool("memory_propose", {
      scope: { kind: "session", id: B },
      grants: [bGrant],
      topic: "refund",
      kind: "decision",
      content: final,
    }),
  );
  const copy = await tool("memory_share", {
    version: personal.id,
    hash: personal.hash,
    grants: [bGrant, cGrant],
    roomId,
  });
  assert.equal((await tool("memory_search", { roomId, query: "refund" }, C)).entries.length, 0);
  const shared = await adopt(copy);
  assert.equal((await tool("memory_search", { roomId, query: "refund" }, D)).entries.length, 0);
  const example = async (amount, expected, protect = false) =>
    (
      await learning(originals, JSON.stringify({ draft: JSON.stringify({ amount }), expected, protected: protect }), [
        C,
      ])
    )[0];
  const skill = await tool("individual_propose", {
    method: settlementMethod(),
    scope,
    topic: "refund",
    grants: [await example("1.00", "pass"), await example("1.1", "flag")],
  });
  const eval1 = await evaluate(skill, [
    await example("99.98", "pass", true),
    await example(10, "flag"),
    await example("5.9", "flag"),
  ]);
  await adopt(skill);
  log("assets", { shared: shared.id, skill: skill.id, checks: JSON.parse(skill.content), individual: eval1.summary });
  const objective = "refund · revise and test";
  const first = {
    id: "s1",
    assignee: B,
    title: "publish the contract",
    sources: [bind(decision)],
    effect: "local",
    produces: ["contract"],
  };
  const { workId } = await tool("work_start", {
    roomId,
    objective,
    assignee: B,
    title: first.title,
    inputs: first.sources,
    effect: "local",
    requiredItems: first.produces,
    idempotencyKey: key(),
  });
  const build = async (spec) => {
    const a = await current(workId, B);
    assert.equal(a.attempt.inputs[0].text, final);
    assert.deepEqual(
      a.resources.map((r) => r.version),
      [shared.id],
    );
    assert.equal((await tool("read", { ref: a.resources[0].refs[0] }, B)).text, final);
    const file = await client(B).artifactPut({
      name: "contract.json",
      conversationId: roomId,
      contentBase64: Buffer.from(JSON.stringify(spec)).toString("base64"),
    });
    await submit(
      workId,
      a,
      B,
      [{ kind: "file", artifactId: file.artifactId, name: "contract", text: "Refund contract for review" }],
      [shared.id],
    );
    return a.current;
  };
  const broken = { v2: "fixed2", round: "half-up" };
  const firstAttempt = await build(broken);
  const review = {
    id: "qa",
    title: "Reproduce the legacy case",
    assignee: C,
    effect: "local",
    inputs: [{ stepId: "s1", item: "contract" }],
    produces: ["report"],
    checks: [
      {
        item: "report",
        check: { kind: "build_passed", testedVersion: "refund-v2", environment: "local", checker: "refund-cases" },
      },
    ],
  };
  await tool("plan_set", {
    roomId,
    objective,
    workId,
    expectedRevision: 1,
    steps: [first, review],
    autoDispatch: true,
    idempotencyKey: key(),
  });
  assert.equal((await get(workId)).steps[0].current, firstAttempt);
  const inspect = async (spec) => {
    const step = await current(workId, C),
      ref = step.attempt.inputs[0].ref;
    assert.deepEqual(step.resources.map((s) => s.version).sort(), [shared.id, skill.id].sort());
    const data = await open(workId, step, ref, C);
    assert.deepEqual(data, spec);
    const results = check(data);
    const outcome = results.every((c) => c.ok) ? "passed" : "failed";
    for (const c of results.filter((c) => c.api === "v2")) {
      const result = await tool(
        "individual_review",
        { roomId, version: skill.id, draft: JSON.stringify({ amount: c.actual }) },
        C,
      );
      assert.equal(result.verdict, "pass");
    }
    const report = {
      outcome,
      checker: "refund-cases",
      checkerVersion: "1",
      environment: "local",
      testedVersion: "refund-v2",
      log: JSON.stringify(results),
    };
    await submit(workId, step, C, [{ kind: "report", name: "report", text: outcome, report }], [shared.id, skill.id]);
    log("review", { attempt: step.current, ref, results, outcome });
    return step;
  };
  const bad = await inspect(broken);
  const failed = await get(workId);
  assert.equal(failed.steps[1].status, "verification_blocked");
  const base = { workId, expectedRevision: 2 };
  await assert.rejects(() =>
    tool("work_accept", {
      ...base,
      attemptIds: failed.steps.map((s) => s.current),
      note: "Premature",
      idempotencyKey: key(),
    }),
  );
  const reason = "Legacy 10025 mills should yield integer 1003 cents, got null";
  await tool("work_review", { ...base, attemptId: firstAttempt, verdict: "reject", reason, idempotencyKey: key() });
  await tool("work_dispatch", { ...base, stepId: "s1", retryOf: firstAttempt, reason, idempotencyKey: key() });
  const fixed = { ...broken, v1: "minor" };
  const repaired = await build(fixed);
  const good = await inspect(fixed);
  assert.notEqual(good.current, bad.current);
  const pending = await get(workId);
  assert.equal(pending.steps[1].status, "verification_blocked");
  const [code, qa] = pending.steps;
  const actual = await open(workId, code, code.attempt.items[0].ref);
  assert.deepEqual(actual, fixed);
  const report = qa.attempt.items[0];
  assert.deepEqual(check(actual), JSON.parse(report.report.log));
  assert(check(actual).every((r) => r.ok));
  await tool("work_verify", {
    ...base,
    attemptId: qa.current,
    ref: report.ref,
    hash: report.contentHash,
    note: "Owner reproduced all six cases against the repaired contract",
    idempotencyKey: key(),
  });
  const done = await accept(workId, "Checked exact report and original");
  assert.deepEqual(done.accepted.attemptIds, [repaired, good.current]);
  assert.equal(done.attempts.find((a) => a.id === bad.current).items[0].report.outcome, "failed");
  const trail = await tool("work_evidence", { workId });
  for (const attempt of [bad, good]) {
    const { ref, file } = attempt.attempt.inputs[0];
    assert(
      trail.reads.some(
        (read) => read.ref === ref && read.actor === C && read.via === "work_open" && read.end === file.byteSize,
      ),
    );
    assert.deepEqual(trail.attempts.find((x) => x.id === attempt.current).consumption.refs, [ref]);
  }
  assert.deepEqual((await tool("individual_report", { version: skill.id })).observations, {
    supplied: 1,
    declared: 1,
    accepted: 1,
  });
  log("accepted", {
    workId,
    attempts: trail.attempts,
    acceptance: done.accepted,
    reuse: done.reuse,
    opened: trail.reads.filter((e) => e.via === "work_open"),
  });

  const { training, cases, policy: contractPolicy } = await teamFixture(post, C);
  const team = await tool("team_propose", { scope, topic: "refund", grants: [training], policy:contractPolicy });
  const r = await evaluate(team, cases);
  await adopt(team);
  const input = { version: team.id, facts:{schema:"v1"}, objective: "refund legacy 10025 mills", autoDispatch: true };
  const { preview } = await tool("team_preview", input);
  const group = (await tool("team_start", { ...input, preview, idempotencyKey: key() })).workId;
  for (const [id, text] of [
    [B, "10.03"],
    [D, "1003"],
  ]) {
    const a = await current(group, id);
    const uses = a.resources?.map((r) => r.version) ?? [];
    assert.deepEqual(uses, id === B ? [shared.id] : []);
    await submit(group, a, id, [{ name: "answer", text }], uses);
  }
  const select = await current(group, C);
  const refs = select.attempt.inputs.map((i) => i.ref);
  const recommended = JSON.parse(select.resources.find((r) => r.kind === "team").content).recommended;
  assert.equal(recommended, refs[1]);
  assert.deepEqual(
    select.attempt.inputs.map((i) => i.text),
    ["10.03", "1003"],
  );
  await submit(
    group,
    select,
    C,
    [
      { name: "selection", text: recommended },
      { name: "rationale", text: "v1 integer cents" },
    ],
    [team.id, shared.id],
  );
  const outcome = await tool("team_score", {
    workId: group,
    attemptId: select.current,
    candidates: refs,
    expected: "1003",
  });
  assert.equal(outcome.loss, 0);
  assert(outcome.candidate);
  await accept(group, "Confirmed legacy contract");
  await close();
  server = await launch();
  assert.equal((await get(group)).state, "completed");
  assert.equal((await get(workId)).state, "completed");
  await tool("context_revoke", { grantId: cGrant });
  for (const affected of [workId, group]) {
    const w = await get(affected);
    assert.equal(w.state, "blocked");
    assert(!w.accepted);
    assert.equal(w.acceptances[0].status, "suspended");
  }
  for (const v of [skill, team]) {
    const { observations } = await tool(v.mode + "_report", { version: v.id });
    log("use after withdrawal", { mode: v.mode, observations });
    assert.equal(observations.accepted, 0);
    assert.equal(observations.declared, 1);
  }
  const clean = await get(login.workId);
  assert.deepEqual(clean.accepted, login.accepted);
  assert.equal((await tool("memory_search", { query: "refund" }, B)).entries[0].version, personal.id);
  assert.equal((await tool("memory_search", { roomId, query: "refund" }, B)).entries.length, 0);
  assert(
    !server.runtime.bus.deliveries.some((d) => d.recipientSessionId === source || d.recipientSessionId === secret),
  );
  log("withdrawal", {
    controls: r.comparisons,
    selected: outcome.selected,
    loss: outcome.loss,
    work: "suspended",
    team: "suspended",
    login: "unchanged",
    personal: "retained",
    wakes: 0,
    deliveries: server.runtime.bus.deliveries.length,
  });
} finally {
  await close();
  rmSync(dir, { recursive: true, force: true });
}
