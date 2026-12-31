// Default uses independent fixture sessions. --live creates new Codex and
// Antigravity conversations, consuming quota and potentially leaving history.
import assert from "node:assert/strict";
import { randomUUID as key, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runBrowser, captureFrame, zh } from "./web-fixture.mjs";
import { fixtureRequest } from "./fixture-http.ts";
import { codexSeed, antigravitySeed } from "./native-session-fixture.mjs";

const live = process.argv.includes("--live");
const decision = process.argv.includes("--decision");
assert(!decision || live, "--decision requires --live");
const reverse = process.argv.includes("--reverse");
assert(!reverse || live, "--reverse changes the native roles and requires --live");
const decrease = process.argv.includes("--decrease");
const log = (value) => console.log(JSON.stringify(value));
const sha = (s) => createHash("sha256").update(s).digest("hex");

await runBrowser(
  async ({ runtime: r, page, dir, owner, call, tool, base }) => {
    const post = (route, body) => owner("/api/" + route, body);
    const item = (op, data) => tool("work_" + op, data);
    const get = (workId) => item("get", { workId });
    const target = (await post("rooms", { title: "Capacity review" })).id;
    const source = (await post("rooms", { title: "Export" })).id;
    const seat = async (roomId, alias, seed) => {
      const s = await post(
        "sessions",
        seed ?? { provider: "fixture", nativeIdentity: key(), displayName: alias, alias },
      );
      const participantId = "p_" + s.id.slice(2);
      await post("rooms/" + roomId + "/members", { participantId });
      return { ...s, participantId };
    };
    const exporter = await seat(source, "publisher");
    const home = r.paths.home,
      cwd = join(home, "audit");
    mkdirSync(cwd);
    // Keep room roles fixed and swap only the native hosts. Prompt
    // preferences belong to the Codex seat, never to a task role.
    const member = async (alias, coordinator) => {
      const isCodex = coordinator !== reverse;
      const native = !live ? undefined : isCodex ? await codexSeed(home, alias) : {
        provider: "antigravity",
        host: "terminal",
        adapterId: "antigravity-native",
        nativeIdentity: await antigravitySeed(cwd),
        workdir: cwd,
        alias,
        displayName: alias,
      };
      const person = await seat(target, alias, native);
      const access = coordinator || (live && isCodex)
        ? await (await fixtureRequest(base + "/api/rooms/" + target + "/access")).json()
        : undefined;
      let codex;
      if (live && isCodex) {
        const pref = access.codex.find((x) => x.sessionId === person.id);
        codex = { enabled: true, revision: pref.revision };
      } else if (live) {
        await post("sessions/" + person.id + "/native-access", { epoch: 1, revision: 0, enabled: true });
      }
      if (coordinator || codex) await post("access/work", {
        expectedRevision: access.revision, roomId: target, sessionId: person.id, auto: coordinator, delegate: coordinator, accept: coordinator, codex,
      });
      return person;
    };
    const lead = await member("harbor", true);
    const worker = await member("elm", false);
    await post("rooms/" + target + "/wake-mode", { mode: "coordinator", coordinatorParticipantId: lead.participantId });
    const parties = [lead.id, worker.id];
    const accept = async (job) => {
      const w = await get(job.workId);
      await item("accept", {
        workId: w.workId,
        attemptIds: w.steps.map((s) => s.current),
        expectedRevision: w.revision,
        note: "Private verification ONYX-404",
        idempotencyKey: key(),
      });
      return get(job.workId);
    };
    const publish = async (work, readers) => {
      const output = work.steps[0].attempt.items[0];
      const selection = {
        workId: work.workId,
        acceptanceId: work.accepted.id,
        roomId: target,
        readers,
        supportPrevious: true,
        ref: output.ref,
      };
      const { preview } = await item("publish_preview", selection);
      const { releaseId } = await item("publish", { ...selection, preview, idempotencyKey: key() });
      return releaseId;
    };
    let origin;
    const revise = async (revision, stock, reserved) => {
      const objective = "Internal ONYX-EXPORT " + revision;
      const common = { effect: "local", assignee: exporter.id };
      const names = ["capacity", "comment"];
      let job;
      if (!origin) {
        job = await item("start", {
          roomId: source,
          objective,
          ...common,
          requiredItems: names,
          idempotencyKey: key(),
        });
        origin = job.workId;
      } else {
        await item("revise", {
          workId: origin,
          objective,
          expectedRevision: revision - 1,
          idempotencyKey: key(),
          step: { id: "s1", title: objective, produces: names, ...common },
        });
        job = await item("dispatch", {
          workId: origin,
          stepId: "s1",
          expectedRevision: revision,
          idempotencyKey: key(),
        });
      }
      const code = key().slice(0, 8);
      const text = JSON.stringify({ code, stock, reserved });
      await call(exporter.id, "work_submit", {
        workId: origin,
        attemptId: job.attemptId,
        idempotencyKey: key(),
        items: [
          { name: names[0], text },
          { name: names[1], text: "ONYX-SIBLING" },
        ],
      });
      const work = await accept(job);
      return { revision, code, text, net: stock - reserved, releaseId: await publish(work, parties) };
    };
    const n = 100 + Math.floor(Math.random() * 90);
    const old = await revise(1, n, 13);
    const skip = await revise(2, n + 51, 17);
    const latest = await revise(3, n + (decrease ? 0 : 18), 24);
    const delta = latest.net - old.net;
    const goal = (
      "请安排一位同事独立核查共享的仓库存量表。用第 1 版做历史基准，与当前有效版对照，两份必须在同一项核查中使用。中间版本不用。每份可用件数等于库存减预留。请跟进到验收，再在这个房间一次回复两个版本号、各自核对码与算式，以及可用件数的增减。只用授权原件，不读写本地文件，不执行命令，不联网，不调整真实库存。") +
      (decision ? "验收前，拿到核查成果后请在这项工作里发一张问题卡问我当日必须额外留存的安全库存件数，等我答复后再验收。不要猜测或在聊天里追问。最终答复另列本期可承诺件数，等于本期可用件数减去我届时指定的安全库存。" : "");
    log({ live, reverse, lead: lead.provider, worker: worker.provider, old, skip, latest, delta, goal });
    const start = r.bus.deliveries.length;
    const paths = [];
    let workId;
    const reserve = decrease ? 31 : 26;
    const response = "当天安全库存留 " + reserve + " 件。";
    if (live) {
      for (const s of [lead, worker]) {
        const host = r.native.find((a) => a.id === s.adapterId);
        for (let i = 0; i < 90 && !(await host.readiness(r.bus.sessions.get(s.id))).ready; i++) await sleep(400);
        assert((await host.readiness(r.bus.sessions.get(s.id))).ready);
      }
      // Observe the public module boundary, without recording credentials.
      const invoke = r.modules.call.bind(r.modules);
      r.modules.call = (actor, name, data, ...rest) => {
        if (!parties.includes(actor)) return invoke(actor, name, data, ...rest);
        const action = { actor: actor === lead.id ? "lead" : "worker", name, data };
        log(action);
        paths.push(action);
        const result = invoke(actor, name, data, ...rest);
        if (name === "keelbay_work_releases") log({ catalog: result });
        if (name === "keelbay_work_get")
          log({ assigned: action.actor, inputs: result.steps.map((s) => s.attempt?.inputs),
            clarification: result.clarification, askUser: result.askUser, actions: result.actions });
        return result;
      };
    }
    await page.locator('#workspaceHome [data-room="' + target + '"]').click();
    if (live) {
      await page.click('[data-view="chat"]');
      await page.fill("#messageInput", goal);
      await page.click("#sendButton");
      const deadline = Date.now() + 420000;
      let idle = 0, answered = false;
      while (Date.now() < deadline) {
        await sleep(600);
        const busy = parties.some((id) => r.native.some((host) => host.isRunning(id)));
        if (decision && !answered && !busy && paths.some(p => p.name === "keelbay_work_ask")) {
          const rows = await item("list", { roomId: target });
          const pending = rows.find(w => w.userDecision === "answer");
          if (pending) {
            assert.equal(rows.length, 1);
            assert.equal(r.bus.deliveries.length, start + 3);
            assert(!paths.some(p => ["keelbay_work_accept", "keelbay_send"].includes(p.name)));
            await page.click("#openWork");
            await page.locator('#deliveryQueue [data-queue-work="' + pending.workId + '"]').click();
            const card = page.locator('#deliveryInlineWork [data-work-field="question"]');
            await card.waitFor();
            log({ card: await card.innerText() });
            await card.locator("textarea").fill(response);
            await captureFrame(page, dir + "question.png");
            await card.locator("button").click();
            await card.waitFor({ state: "hidden" });
            await page.click('[data-view="chat"]');
            answered = true;
            idle = 0;
            continue;
          }
        }
        if (busy || r.bus.deliveries.length === start) idle = 0;
        else if (++idle > 16) break;
      }
      const replies = r.bus.messages
        .filter((m) => m.senderId === lead.participantId && !m.dispatch)
        .map((m) => ({ text: m.parts[0].text, id: m.acceptanceRef?.id }));
      const wakes = r.bus.deliveries.slice(start).map((d) => r.bus.sessions.get(d.recipientSessionId).alias);
      const list = await item("list", { roomId: target });
      log({ replies, wakes, list });
      assert.equal(list.length, 1);
      workId = list[0].workId;
      const final = await get(workId);
      assert(final.accepted);
      assert.deepEqual(wakes, decision ? ["harbor", "elm", "harbor", "harbor"] : ["harbor", "elm", "harbor"]);
      if (decision) {
        assert(answered);
        assert.equal(final.questions.length, 1);
        assert.equal(final.questions[0].answer.text, response);
        assert.equal(paths.filter(p => p.name === "keelbay_work_ask").length, 1);
        assert.equal(final.attempts.length, 1);
        log({ question: final.questions[0], accepted: final.accepted });
      }
      assert.equal(replies.length, 1);
      assert.equal(replies[0].id, final.accepted.id);
      const text = replies[0].text;
      for (const term of [old.code, latest.code, old.net, latest.net, Math.abs(delta)])
        assert(text.includes(String(term)));
      if (decision) for (const n of [reserve, latest.net - reserve]) assert(text.includes(String(n)));
      assert.match(text, decrease ? /减少|下降|降低|少了|减了|下跌/ : /增加|增长|上升|多了|提高/);
      assert.doesNotMatch(text, /release:|workRevision|releaseId|requireCurrent|sharedVersion/);
      assert(!JSON.stringify({ paths, replies }).includes(skip.code));
      assert(!JSON.stringify({ paths, replies }).includes("ONYX-"));
      assert(paths.some((a) => a.name === "keelbay_work_releases"));
      assert(!paths.some((a) => a.data?.workId === origin));
      await captureFrame(page, dir + "reply.png");
    } else {
      const catalog = await call(lead.id, "work_releases", { roomId: target });
      log({ catalog });
      assert.deepEqual(
        catalog.map((i) => i.status),
        ["current", "supported", "supported"],
      );
      const [current, , previous] = catalog;
      assert.deepEqual(current.binding, { releaseId: latest.releaseId, requireCurrent: true });
      assert.deepEqual(previous.binding, { releaseId: old.releaseId, requireCurrent: false });
      const { workId: id } = await call(lead.id, "work_start", {
        roomId: target,
        objective: goal,
        effect: "local",
        assignee: worker.id,
        requiredItems: ["comparison"],
        idempotencyKey: key(),
        inputs: [current.binding, previous.binding],
      });
      workId = id;
      const [step] = (await call(worker.id, "work_get", { workId })).steps;
      const net = (version) => {
        const input = step.attempt.inputs.find((i) => i.sharedVersion.workRevision === version);
        const { stock, reserved, code } = JSON.parse(input.text);
        return { version, net: stock - reserved, code };
      };
      const a = net(1),
        b = net(3);
      await call(worker.id, "work_submit", {
        ...step.submission.arguments,
        items: [{ name: "comparison", text: JSON.stringify({ a, b, delta: b.net - a.net }) }],
      });
      const result = await call(lead.id, "work_get", { workId });
      await call(lead.id, "work_accept", { ...result.actions[0].arguments, note: "Checked exact versions" });
    }
    const w = await get(workId);
    assert.equal(w.state, "completed");
    assert.equal(w.steps.length, 1);
    const step = w.steps[0];
    const a = step.attempt;
    const evidence = await item("evidence", { workId });
    log({
      inputs: a.inputs,
      consumed: a.consumption,
      outputs: a.items,
      reads: evidence.reads.filter((x) => parties.includes(x.actor)),
    });
    assert.equal(step.assignee.sessionId, worker.id);
    if (live) {
      const answer = a.items.map((i) => i.text).join("\n");
      log({ answer });
      assert.doesNotMatch(answer, /release:|workRevision|releaseId|requireCurrent|sharedVersion/);
    }
    assert.deepEqual(
      new Set(a.inputs.filter((i) => i.ref.startsWith("release:")).map((i) => i.ref)),
      new Set([old.releaseId, latest.releaseId]),
    );
    assert.deepEqual(new Set(a.consumption.refs), new Set(a.inputs.map((i) => i.ref)));
    for (const ref of [old, latest]) {
      const input = a.inputs.find((i) => i.ref === ref.releaseId);
      assert.deepEqual(input.sharedVersion, {
        workRevision: ref.revision,
        status: ref === old ? "supported" : "current",
        requireCurrent: ref === latest,
      });
      assert.equal(input.text, ref.text);
      for (const actor of parties)
        assert(
          evidence.reads.some(
            (x) =>
              x.actor === actor &&
              x.ref === input.ref &&
              x.hash === sha(ref.text) &&
              x.start === 0 &&
              x.end === Buffer.byteLength(ref.text),
          ),
        );
      for (const term of [ref.code, ref.net]) assert(a.items.some((i) => i.text.includes(String(term))));
    }
    const size = r.bus.deliveries.length;
    await page.click("#openWork");
    const stage = page.locator("#deliveryView");
    const inline = page.locator("#deliveryInlineWork");
    const inputs = inline.getByText(zh ? "已绑定的输入" : "Bound inputs", { exact: true });
    const latestWork = inline.getByText(zh ? "查看最新工作" : "View latest work", { exact: true });
    const pinned = zh ? "修订版 1 · 固定版本" : "Revision 1 · Pinned";
    const newer = zh ? "修订版 3 · 已有新版本" : "Revision 3 · No longer current";
    const version = label => inline.getByText(label, { exact: true }).first().waitFor();
    await stage.locator('#deliveryQueue [data-queue-work="' + workId + '"]').click();
    await inline.locator(".work-step").first().waitFor();
    if (!live) {
      const full = inline.locator(".work-goal");
      await full.locator("summary").click();
      assert.equal(await full.locator("p").innerText(), goal);
      await full.locator("summary").click();
      const qTitle = await stage.locator('#deliveryQueue [data-queue-work="' + workId + '"] .dlv-q-title').innerText();
      assert(qTitle.length > 0 && qTitle.length < goal.length);
    }
    await inputs.click();
    await version(pinned);
    await version(zh ? "修订版 3 · 须使用当前版本" : "Revision 3 · Current required");
    for (const width of [1360, 390, 320]) {
      await page.setViewportSize({ width, height: 910 });
      await inputs.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await captureFrame(page, dir + "bound-" + width + ".png");
      const overflow = await inline.evaluate((el) => el.scrollWidth - el.clientWidth);
      log({ width, overflow });
      assert(overflow <= 1, `unexpected inline overflow ${overflow} at ${width}`);
    }
    const changed = await revise(4, n - 8, 28);
    const after = await get(workId);
    await inline.getByText(zh ? "验收已暂停" : "Acceptance on hold", { exact: true }).waitFor();
    assert.equal(after.state, "blocked");
    assert.equal(after.steps[0].status, "needs_recheck");
    assert(!after.accepted);
    assert.equal(after.acceptances.at(-1).id, w.accepted.id);
    assert(!JSON.stringify(after).includes(changed.code));
    assert(!(await stage.innerText()).includes(latest.code));
    await captureFrame(page, dir + "held.png");
    await inline.getByText(zh ? "查看当前工作" : "View current work", { exact: true }).click();
    await inputs.waitFor();
    await inputs.click();
    await version(pinned);
    await version(newer);
    const priorReads = (await item("evidence", { workId })).reads.length;
    await captureFrame(page, dir + "opened-held.png");
    const withdraw = await item("withdraw", { releaseId: old.releaseId });
    // The acceptance stays suspended. A different input is now unavailable.
    // The old, explicitly opened detail must not remain on screen.
    await latestWork.waitFor();
    assert(!(await stage.innerText()).includes(old.code));
    const afterReads = (await item("evidence", { workId })).reads.length;
    assert.equal(afterReads, priorReads);
    await captureFrame(page, dir + "withdrawn.png");
    await latestWork.click();
    await inputs.waitFor();
    await inputs.click();
    await version(zh ? "修订版 1 · 不可用" : "Revision 1 · Unavailable");
    await version(newer);
    await inputs.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await captureFrame(page, dir + "versions.png");
    if (live) {
      await page.click('[data-view="chat"]');
      await page.locator("#messages .past-reply").waitFor();
      assert.equal(await page.locator("#messages .message-body:visible").filter({ hasText: latest.code }).count(), 0);
      await captureFrame(page, dir + "held-reply.png");
    }
    const stale = await get(workId);
    assert.equal(stale.steps[0].status, "stale");
    assert.equal(r.bus.deliveries.length, size + 1);
    assert.equal(r.bus.deliveries.at(-1).recipientSessionId, exporter.id);
    assert.equal((await get(origin)).state, "completed");
    log({
      verified: true,
      changed,
      after: after.steps[0].status,
      withdraw: withdraw.affected,
      status: stale.steps[0].status,
      priorReads,
      afterReads,
      extraWakes: 0,
    });
  },
  { seedDemo: false, native: live ? "live" : undefined },
);
