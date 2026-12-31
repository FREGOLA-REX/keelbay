// Deterministic owner actions create scoped originals, control cases and
// version changes. --live uses three fresh native sessions and consumes
// account quota. The clean comparison client always uses a file inbox.
import { settlementMethod } from "./verification/practice-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
const { startServer } = await import("../packages/daemon/src/server.ts");
const { fixtureRequest } = await import("./fixture-http.ts");
const { antigravitySeed, codexSeed } = await import("./native-session-fixture.mjs");
const { pairedBrowser, captureFrame, zh } = await import("./web-fixture.mjs");
const live = process.argv.includes("--live");
const log = (row) => console.log(JSON.stringify(row));
const home = (process.env.KEELBAY_HOME = realpathSync(mkdtempSync(join(tmpdir(), "keelbay-identity-trial-"))));
const dir = mkdtempSync(join(tmpdir(), "keelbay-identity-evidence-")) + "/";
console.log("Browser evidence", dir);
let service;
try {
  const project = join(home, "remote");
  mkdirSync(project);
  const agy = live ? await antigravitySeed(project) : null;
  const mk = (alias) => ({
    alias,
    provider: "fixture",
    displayName: alias,
    host: "terminal",
    nativeIdentity: randomUUID(),
  });
  const seats = [
    live ? await codexSeed(home, "origin") : mk("origin"),
    live
      ? {
          alias: "continuing",
          displayName: "Continuing",
          provider: "antigravity",
          host: "terminal",
          adapterId: "antigravity-native",
          nativeIdentity: agy,
          workdir: project,
        }
      : mk("continuing"),
    live ? await codexSeed(home, "independent") : mk("independent"),
    mk("clean"),
  ];
  service = await startServer(0, {});
  const { runtime: r, port, server } = service;
  const req = async (path, data) => {
    const resp = await fixtureRequest(
      "http://127.0.0.1:" + port + "/api/" + path,
      data ? { method: "POST", body: JSON.stringify(data) } : {},
    );
    const result = await resp.json();
    assert(resp.ok, path + " " + JSON.stringify(result));
    return result;
  };
  const tool = (name, data = {}) => req("tools/keelbay_" + name, data);
  const roomId = (await req("rooms", { title: "Accounts" })).id;
  const source = (await req("rooms", { title: "Approved terms" })).id;
  const room = "rooms/" + roomId;
  const people = [];
  for (const input of seats) {
    const s = await req("sessions", input);
    people.push(s);
    await req(room + "/members", { participantId: "p_" + s.id.slice(2) });
    if (s.provider === "antigravity")
      await req("sessions/" + s.id + "/native-access", { epoch: 1, revision: 0, enabled: true });
    if (s.provider === "codex") {
      const access = await req(room + "/access");
      const seat = access.codex.find((x) => x.sessionId === s.id);
      await req("access/work", {
        expectedRevision: access.revision,
        roomId,
        sessionId: s.id,
        delegate: false,
        accept: false,
        auto: false,
        codex: { enabled: true, revision: seat.revision },
      });
    }
  }
  const [origin, follow, fork, clean] = people;
  const trace = [];
  server.prependListener("request", (req, res) => {
    if (!req.url.startsWith("/api/agent/")) return;
    const who = r.bus.sessions.get(req.url.split("/")[3])?.alias;
    const action = req.url.split("?")[0].split("/").at(-1);
    if (action === "tools") return;
    let raw = "";
    req.on("data", (b) => {
      raw += b;
    });
    res.on("finish", () => {
      const row = {
        action,
        who,
        turn: !!req.headers["x-keelbay-turn"],
        status: res.statusCode,
        args: JSON.parse(raw || "{}"),
      };
      trace.push(row);
      log(row);
    });
  });
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual"],
    dailySteps: 30,
    idleSeconds: 1,
    paused: false,
  });
  const record = async (text) => {
    const { message } = await req("conversations/" + source + "/send", { text });
    return (await tool("search", { source, query: "", limit: 30 })).matches.find((x) => x.messageId === message.id).ref;
  };
  const grant = async (ref, s, objective = "Review approved refund terms") => {
    const selection = { refs: [ref], recipient: s.id, objective, allowLearning: true };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: randomUUID() })).id;
  };
  const control = async (s, n) => {
    const ids = [];
    for (const [amount, expected, protectedCase] of [
      [n + ".10", "pass", true],
      [n + ".1", "flag", false],
      [n * 100, "flag", false],
    ]) {
      const draft = JSON.stringify({ amount });
      ids.push(
        await grant(
          await record(JSON.stringify({ draft, expected, protected: protectedCase })),
          s,
          "Independent example " + draft,
        ),
      );
    }
    return ids;
  };
  const runChecks = async () => {
    if (!live) {
      for (let i = 0; i < 3; i++) {
        r.modules.lastForeground = 0;
        await r.modules.tick();
      }
      return;
    }
    // Allow the real five-second scheduler to run to completion without
    // bypassing the foreground, concurrent execution, or daily budget gates.
    for (let i = 0; i < 48; i++) {
      await sleep(1000);
      const jobs = (await tool("learning_overview")).jobs;
      if (!jobs.some((j) => j.state === "queued")) {
        log({ scheduler: jobs[0]?.state, budgetedSteps: jobs[0]?.steps, elapsedSeconds: i + 1 });
        return;
      }
    }
    throw Error("Background evaluation did not finish");
  };
  const info = async (id) => (await tool("learning_overview")).versions.find((v) => v.id === id);
  const adopt = async (v) =>
    tool("asset_decide", {
      assetId: v.assetId,
      version: v.id,
      expectedRevision: (await info(v.id)).revision,
      hash: v.hash,
      action: "adopt",
      reason: "Verified terms and examples",
    });
  const target = (s) => ({ sessionId: s.id, epoch: 1 });
  const edition = (a) => ({ agentId: a.agentId, expectedRevision: a.revision });
  const preview = (operation) => tool("agent_preview", { operation });
  const apply = async (operation) => {
    const plan = await preview(operation);
    log({
      change: operation.action,
      targets: plan.targets.map((t) => [r.bus.sessions.get(t.sessionId).alias, t.entries.map((e) => e.status)]),
    });
    return tool("agent_apply", { operation, preview: plan.preview });
  };
  const scope = { kind: "workspace" },
    topic = "退款";
  const secret = "NEIGHBOR-" + randomUUID().slice(0, 8);
  await record("其他项目内部备注 " + secret);
  const register = async (fee, prior) => {
    const code = randomUUID().slice(0, 8);
    const content = "退款核算采用本项决定的原始凭据。先阅读对应原件，按凭据中的服务费核算并保留凭据中的核对码。";
    const ref = await record(content + " 本次须扣服务费 " + fee + " 分，核对码 " + code + "。");
    const authority = await grant(ref, origin);
    const v = await tool("memory_propose", {
      grants: [authority],
      scope,
      topic,
      kind: "decision",
      content,
      ...(prior ? { assetId: prior.assetId, expectedRevision: (await info(prior.id)).revision } : {}),
    });
    await adopt(v);
    return { id: v.id, assetId: v.assetId, code, fee, ref, authority };
  };
  const first = await register(107 + Math.floor(70 * Math.random()));
  const rule = await record("退款提交为 JSON，amount 为人民币元字符串，必须带两位小数，提交前检查金额格式。");
  const skill = await tool("individual_propose", {
    grants: [await grant(rule, origin)],
    scope,
    topic,
    method: settlementMethod(),
  });
  await tool("individual_evaluate", { version: skill.id, hash: skill.hash, grants: await control(origin, 4) });
  await runChecks();
  await adopt(skill);
  const versions = [first.id, skill.id];
  const identity = await apply({ action: "create", ...target(origin), name: "Settlement review", versions });
  const continueOn = (s, source = identity) => ({ action: "follow", ...edition(source), ...target(s) });
  const onboard = async (s, profile, n, memory = first) => {
    const operation = continueOn(s, profile);
    const auth = await grant(memory.ref, s);
    await grant(rule, s);
    const pending = (await preview(operation)).targets[0].entries;
    assert.equal(pending.find((e) => e.version === skill.id).status, "recheck");
    await apply(operation);
    const trial = await tool("agent_recheck", { ...target(s), version: skill.id, cases: await control(s, n) });
    await runChecks();
    const result = await tool("individual_report", { version: trial.version });
    log({ recheck: s.alias, status: result.status });
    assert.equal(result.status, "passed");
    assert((await preview(operation)).targets[0].entries.every((e) => e.status === "available"));
    await apply(operation);
    return auth;
  };
  assert((await preview(continueOn(follow))).targets[0].entries.every((e) => e.status === "permission"));
  await apply(continueOn(follow));
  const access = await onboard(follow, identity, 9);
  const branch = await apply({
    action: "fork",
    name: "Independent review",
    revision: 1,
    ...edition(identity),
    ...target(fork),
  });
  const independent = await onboard(fork, branch, 14);
  assert.equal(r.bus.deliveries.length, 0);
  const principal = (s) => r.native.find((a) => a.id === s.adapterId);
  const total = 74000 + Math.floor(Math.random() * 4000);
  const run = async (s, version, profile, grantId, atStart) => {
    const alias = s.alias,
      expected = ((total - version.fee) / 100).toFixed(2);
    const objective =
      "核算退款。订单初始应退 " +
      total +
      " 分。请用本次分工获准使用的决定，读原件后计算净额。提交一份 JSON，amount 为人民币元字符串，code 为原件里的核对码，basis 简述算式。请用已采用的检查方法验证最终 JSON，记录实际使用的依据。只做本地核算，不发消息、不读写文件、不联网、不执行退款。";
    if (s.adapterId) {
      const host = principal(s);
      for (let i = 0; i < 100 && !(await host.readiness(r.bus.sessions.get(s.id))).ready; i++) await sleep(300);
      assert((await host.readiness(r.bus.sessions.get(s.id))).ready);
    }
    const begin = trace.length;
    const { workId, attemptId } = await tool("work_start", {
      roomId,
      assignee: s.id,
      objective,
      requiredItems: ["statement"],
      effect: "local",
      idempotencyKey: randomUUID(),
    });
    log({
      run: alias,
      grantId,
      workId,
      attemptId,
      agent: profile,
      expected,
      total,
      fee: version.fee,
      code: version.code,
      memory: version.id,
      skill: skill.id,
    });
    if (atStart) await atStart();
    if (s.adapterId) {
      const stop = Date.now() + 185000;
      while (principal(s).isRunning(s.id) && Date.now() < stop) await sleep(400);
    } else {
      const call = (op, b) => req("agent/" + s.id + "/tools/keelbay_" + op, b);
      const step = (await call("work_get", { workId })).steps[0];
      const item = step.resources?.find((i) => i.version === version.id);
      assert(item);
      const text = (await call("read", { ref: item.refs[0] })).text;
      assert(text.includes(version.code));
      const draft = JSON.stringify({ amount: expected, code: version.code, basis: total + " - " + version.fee });
      const check = await call("individual_review", { version: skill.id, workId, attemptId, draft });
      assert.equal(check.verdict, "pass");
      await call("work_submit", {
        ...step.submission.arguments,
        items: [{ name: "statement", text: draft }],
        usedResources: [version.id, skill.id],
      });
    }
    const outcome = await tool("work_get", { workId });
    const ev = (await tool("work_evidence", { workId })).attempts[0];
    const text = outcome.steps[0].attempt.items?.[0].text;
    const calls = trace.slice(begin).filter((e) => e.who === alias);
    log({
      outcome: alias,
      state: outcome.state,
      text,
      supplied: ev.supplied,
      checks: ev.checks,
      used: ev.consumption?.resources,
      agent: ev.agent,
      ended: outcome.steps[0].attempt.turnEnded,
    });
    assert.equal(outcome.state, "awaiting_acceptance");
    const result = JSON.parse(text);
    assert.equal(result.amount, expected);
    assert.equal(result.code, version.code);
    const basis = result.basis.replaceAll(",", "");
    const mentions = (minor) => basis.includes(String(minor)) || basis.includes((minor / 100).toFixed(2));
    assert(mentions(total) && mentions(version.fee));
    assert(!text.includes(secret));
    assert.equal(ev.agent.agentId, profile.agentId);
    assert.equal(ev.agent.revision, profile.revision);
    assert.deepEqual(new Set(ev.consumption.resources), new Set([version.id, skill.id]));
    assert.deepEqual(new Set(ev.supplied), new Set([version.id, skill.id]));
    assert(calls.some((c) => c.action === "keelbay_read" && c.status === 200 && c.args.ref.split(".")[1] === grantId));
    assert(!s.adapterId || calls.every((c) => c.turn));
    const checked = calls.filter((c) => c.action === "keelbay_individual_review" && c.status === 200).at(-1);
    assert(checked);
    assert.deepEqual(JSON.parse(checked.args.draft), result);
    assert.equal(checked.args.draft.trim(), text);
    assert.equal(ev.checks.length, 1);
    assert.equal(ev.checks[0].version, skill.id);
    assert.deepEqual(ev.checks[0].outputs, [{ ref: outcome.steps[0].attempt.items[0].ref, verdict: "pass" }]);
    await tool("work_accept", {
      workId,
      attemptIds: [attemptId],
      expectedRevision: 1,
      idempotencyKey: "approve-" + workId,
      note: "Checked calculation, exact fee and code.",
    });
    return workId;
  };
  let second, next, newAccess;
  const revise = async () => {
    second = await register(first.fee + 131, first);
    newAccess = await grant(second.ref, follow);
    next = await apply({ action: "adopt", ...edition(identity), ...target(origin), versions: [second.id, skill.id] });
  };
  const old = await run(follow, first, identity, access, revise);
  const recent = await run(follow, second, next, newAccess);
  const parallel = await run(fork, first, branch, independent);
  const fresh = await apply({
    action: "fork",
    name: "Isolated control",
    revision: 2,
    ...edition(next),
    ...target(clean),
  });
  const cleanGrant = await onboard(clean, fresh, 19, second);
  const independentNew = await run(clean, second, fresh, cleanGrant);
  const restored = await apply({ action: "restore", ...edition(next), revision: 1 });
  const rollback = await run(origin, first, restored, first.authority);
  const check = async (workId) => {
    const w = await tool("work_get", { workId });
    return [w.state, w.acceptances.at(-1).status];
  };
  const changes = async (key, expected) => {
    const states = await Promise.all([old, recent, parallel, independentNew, rollback].map(check));
    const report = await tool("individual_report", { version: skill.id });
    const { checkedOutputs } = report.activity;
    log({ step: key, states, activity: report.activity, observations: report.observations });
    assert.deepEqual(
      states,
      expected.map((active) => (active ? ["completed", "active"] : ["blocked", "suspended"])),
    );
    assert.equal(report.activity.acceptedWithCheck, expected.filter(Boolean).length);
    assert.deepEqual(checkedOutputs, { passed: expected.filter(Boolean).length, flagged: 0, unconfirmed: 0 });
  };
  const before = r.bus.deliveries.length;
  await changes("before", [1, 1, 1, 1, 1]);
  await pairedBrowser(
    async ({ page, ui }) => {
      const inspect = async (name, width, passed) => {
        await page.setViewportSize({ width, height: 860 });
        await page.click("#openContext");
        await ui.locator('[data-tab="learning"]').click();
        await ui.locator("#contextBody:not([inert])").waitFor();
        const card = ui.locator('[data-version="' + skill.id + '"]');
        await card.locator("[data-learning=report]").click();
        const shown = card.locator(".actual-work");
        await shown.getByText(zh ? "已验收的输出" : "Accepted outputs").waitFor();
        const scores = await shown.locator(".evaluation-scores > div").allInnerTexts();
        log({ screen: name, width, scores });
        assert.equal(scores.length, 3);
        assert.equal(parseInt(scores[0].match(/\d+/)[0]), passed);
        assert(!(await shown.innerText()).includes(secret));
        assert((await shown.evaluate((e) => e.scrollWidth - e.clientWidth)) <= 1);
        await shown.screenshot({ path: dir + name + "-" + width + ".png", animations: "disabled" });
        await page.click("#closeContext");
      };
      await inspect("active", 390, 5);
      await page.locator('#workspaceHome [data-room="' + roomId + '"]').click();
      await page.click('[data-view="delivery"]');
      await page.locator('#deliveryQueue [data-queue-work="' + old + '"]').click();
      await page.locator('#deliveryInlineWork [data-work="evidence"]').click();
      const evidence = page.locator('#deliveryInlineWork [data-work-field="evidence"]');
      await evidence.getByText(zh ? "Settlement review · 版本 1" : "Settlement review · Version 1").waitFor();
      await evidence.getByText(zh ? "statement · 格式通过" : "statement · Format passed").waitFor();
      assert(!(await evidence.innerText()).includes(first.code));
      await evidence.scrollIntoViewIfNeeded();
      await captureFrame(page, dir + "work-390.png");
      await tool("context_revoke", { grantId: access });
      await changes("afterRecipient", [0, 0, 1, 1, 1]);
      await inspect("personal", 320, 3);
      await tool("context_revoke", { grantId: first.authority });
      await changes("afterSource", [0, 0, 0, 1, 0]);
      await inspect("source", 1360, 1);
    },
    { runtime: r, port, dir },
  );
  assert.equal(r.bus.deliveries.length, before);
  log({ verified: true, nativeTurns: live ? 4 : 0, extraWakes: 0 });
} finally {
  if (service) {
    for (const s of service.runtime.bus.sessions.values()) service.runtime.interrupt(s.id);
    service.server.closeAllConnections();
    await new Promise((resolve) => service.server.close(resolve));
  }
  rmSync(home, { recursive: true, force: true });
}
