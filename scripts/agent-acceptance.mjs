// Paired production Web, separate session clients, synthetic records, no model calls.
import { settlementMethod } from "./verification/practice-fixture.mjs";
import assert from "node:assert/strict";
import { connectSession } from "./stdio-session.mjs";
import { captureFrame, runBrowser, zh } from "./web-fixture.mjs";
await runBrowser(async ({ page, ui, dir, tool, owner, base, runtime }) => {
  const builder = "s_builder",
    reviewer = "s_reviewer",
    lead = "s_lead",
    roomId = "room_dev";
  const source = (await owner("/api/rooms", { title: "Finance decisions" })).id;
  const send = async (text) => (await owner("/api/conversations/" + source + "/send", { text })).message;
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual"],
    dailySteps: 24,
    idleSeconds: 1,
    paused: false,
  });
  const record = async (text) => {
    const m = await send(text);
    return (await tool("search", { source, query: "", limit: 30 })).matches.find((match) => match.messageId === m.id)
      .ref;
  };
  const grant = async (ref, recipient, objective) => {
    const selection = { refs: [ref], recipient, objective, allowLearning: true };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: crypto.randomUUID() })).id;
  };
  const adopt = (v) =>
    tool("asset_decide", {
      assetId: v.assetId,
      version: v.id,
      expectedRevision: v.revision,
      hash: v.hash,
      action: "adopt",
      reason: "Checked the original and current conditions",
    });
  const scope = { kind: "workspace" },
    topic = "refund";
  await send("Unrelated private note · Fern-602");
  const rule = "Convert integer cents to CNY and show two decimals.\r\nReview\0\0Source · 中文\n<Decision>";
  const original = await record(rule);
  const from = await grant(original, builder, "Currency precision");
  const v = await tool("memory_propose", { grants: [from], scope, topic, kind: "decision", content: rule });
  await adopt(v);
  const cases = async (actor, n) => {
    const grants = [];
    for (const [amount, expected, protect] of [
      [n + ".10", "pass", true],
      [n + ".1", "flag", false],
      [n * 100, "flag", false],
    ]) {
      const draft = JSON.stringify({ amount });
      const ref = await record(JSON.stringify({ draft, expected, protected: protect }));
      grants.push(await grant(ref, actor, amount + " · " + expected));
    }
    return grants;
  };
  const idle = async () => {
    for (let i = 0; i < 3; i++) {
      runtime.modules.lastForeground = 0;
      await runtime.modules.tick();
    }
  };
  const skill = await tool("individual_propose", {
    scope,
    topic,
    grants: [from],
    method: settlementMethod(),
  });
  await tool("individual_evaluate", { version: skill.id, hash: skill.hash, grants: await cases(builder, 3) });
  await idle();
  await adopt(skill);
  const samples = await cases(lead, 8);
  const open = async (loc) => {
    await loc.click();
    await ui.locator("#contextBody:not([inert])").waitFor();
    assert.equal(await ui.locator("#contextError").innerText(), "");
  };
  const click = (a) => open(ui.locator('[data-agent="' + a + '"]').first());
  const choose = async (id) => {
    await ui.locator("[name=session]").selectOption(id);
    await ui.locator("#contextBody:not([inert])").waitFor();
    assert.equal(await ui.locator("[name=session]").inputValue(), id);
  };
  const shot = async (name, width) => {
    await page.setViewportSize({ width, height: width < 400 ? 844 : 940 });
    await ui.evaluate((e) => (e.scrollTop = 0));
    const layout = await ui.evaluate((e) => ({
      width: e.clientWidth,
      height: e.clientHeight,
      overflow: e.scrollWidth - e.clientWidth,
      inner: e.innerText,
    }));
    assert(layout.overflow <= 1);
    assert(!layout.inner.includes("Fern-602") && !layout.inner.includes(v.id) && !layout.inner.includes("s_builder"));
    if (name === "original") {
      assert(layout.inner.includes(zh ? "断开智能体后授权仍然有效" : "including after disconnecting"));
      assert(layout.inner.includes(zh ? "撤销授权" : "revoke it in Handoffs"));
    }
    if (name === "permissions") assert(layout.inner.includes(zh ? "需要授权" : "Needs access"));
    if (name === "active") assert(layout.inner.includes(zh ? "保留两位小数" : "Two decimal places"));
    if (name === "fork") assert(layout.inner.includes("Independent reviewer"));
    console.log(JSON.stringify({ name, ...layout }));
    await captureFrame(page, dir + name + ".png");
  };
  const clients = [];
  try {
    const sessions = new Map();
    for (const id of [builder, lead, reviewer]) {
      const { client, names } = await connectSession(clients, id, runtime, base);
      assert(!names.some((n) => n.startsWith("keelbay_agent_") || n === "keelbay_access_history"));
      for (const name of ["memory_search", "work_get", "read", "individual_review"])
        assert(names.includes("keelbay_" + name));
      sessions.set(id, client);
    }
    const call = async (actor, name, args) => {
      const response = await sessions.get(actor).callTool({ name: "keelbay_" + name, arguments: args });
      const text = response.content[0].text;
      assert(!response.isError, text);
      return JSON.parse(text);
    };
    const lookup = async (actor) => (await call(actor, "memory_search", { roomId, query: "refund" })).entries;
    await page.click("#openContext");
    await open(ui.locator("[data-tab=agents]"));
    await choose(builder);
    await click("new");
    assert((await ui.locator("[data-version-content]").allTextContents()).includes(rule));
    const marker = ui.locator("[data-version-content] .record-null").first();
    assert.equal(await marker.evaluate(el => getComputedStyle(el).display), "inline");
    assert.equal(await marker.getAttribute("data-marker"), "NUL×2");
    assert.equal(await marker.getAttribute("aria-label"), zh ? "2 个空字符（U+0000）" : "2 null characters (U+0000)");
    await ui.locator("[name=name]").fill("Finance reviewer");
    for (const control of await ui.locator("[name=methods]").all()) await control.check();
    await open(ui.getByRole("button", { name: zh ? "查看" : "Review", exact: true }));
    await click("confirm");
    await choose(lead);
    await shot("continue", 1360);
    await click("follow");
    await shot("permissions", 390);
    await click("confirm");
    assert.deepEqual(await lookup(lead), []);
    await click("source");
    await shot("original", 320);
    assert.equal(await ui.locator("[data-agent-original]").textContent(), rule);
    assert.equal(await ui.locator("[data-agent-original] decision").count(), 0);
    await click("confirm");
    assert.deepEqual(await lookup(lead), []);
    await click("test");
    for (const g of samples) await ui.locator('[value="' + g + '"]').check();
    await click("confirm");
    await idle();
    await open(ui.locator("[data-tab=agents]"));
    await click("refresh");
    await shot("resume", 1360);
    await click("confirm");
    await shot("active", 390);
    const [adopted, old] = await Promise.all([lookup(lead), lookup(builder)]);
    const refused = await sessions.get(lead).callTool({ name: "keelbay_read", arguments: { ref: old[0].refs[0] } });
    assert(refused.isError);
    assert(!refused.content[0].text.includes(rule));
    assert.equal(adopted[0].content, rule);
    assert.equal((await call(lead, "read", { ref: adopted[0].refs[0] })).text, rule);
    assert.equal((await call(lead, "search", { query: "Fern-602" })).matches.length, 0);
    const w = await tool("work_start", {
      assignee: lead,
      objective: "Review refund of 79079 cents",
      roomId,
      requiredItems: ["answer"],
      effect: "local",
      idempotencyKey: "calculation",
    });
    const step = (await call(lead, "work_get", { workId: w.workId })).steps[0];
    assert.deepEqual(step.resources.map((x) => x.version).sort(), [v.id, skill.id].sort());
    const check = (amount) =>
      call(lead, "individual_review", {
        version: skill.id,
        draft: JSON.stringify({ amount }),
        workId: w.workId,
        attemptId: w.attemptId,
      });
    const bad = await check(79079);
    const answer = (79079 / 100).toFixed(2);
    const good = await check(answer);
    assert.deepEqual(bad.issues, ["amount: money"]);
    assert.equal(good.verdict, "pass");
    await call(lead, "work_submit", {
      ...step.submission.arguments,
      items: [{ name: "answer", text: answer + " CNY" }],
      usedResources: [v.id, skill.id],
    });
    const read = await tool("work_get", { workId: w.workId });
    assert.equal(read.steps[0].attempt.items[0].text, "790.79 CNY");
    await tool("work_accept", {
      workId: w.workId,
      attemptIds: [w.attemptId],
      expectedRevision: 1,
      idempotencyKey: "checked",
      note: "Verified 79079 cents",
    });
    const report = await tool("individual_report", { version: skill.id });
    console.log(JSON.stringify({ bad, good, answer, activity: report.activity, observations: report.observations }));
    assert.equal(report.activity.acceptedWithCheck, 1);
    // This client checked a JSON draft, then delivered a different plain string.
    assert.deepEqual(report.activity.checkedOutputs, {passed:0, flagged:0, unconfirmed:1});
    const attribution = (await tool("work_evidence", { workId: w.workId })).attempts[0].agent;
    assert.equal(attribution.revision, 1);
    assert.equal(attribution.name, "Finance reviewer");
    console.log(JSON.stringify({ sessions: clients.length, externalModels: 0, attribution }));
    await choose(reviewer);
    await click("branch");
    await ui.locator("[name=name]").fill("Independent reviewer");
    await open(ui.getByRole("button", { name: zh ? "查看" : "Review", exact: true }));
    await click("confirm");
    await shot("fork", 320);
    assert.equal((await tool("agent_overview")).agents.length, 2);
    assert.deepEqual(await lookup(reviewer), []);
    const destination = adopted[0].refs[0].split(".")[1];
    const search = await call(lead, "search", { handoffId: destination, query: "integer cents" });
    assert.equal(search.matches.length, 1);
    const before = await tool("learning_overview");
    const audit = () => tool("work_evidence", { workId: w.workId });
    const priorReads = (await audit()).reads.length;
    const wakes = runtime.bus.deliveries.length;
    const inspect = async (type, id, width, expected) => {
      const box = ui.locator('[data-history-subject="' + type + '"][data-reference="' + id + '"]');
      await box.locator("summary").click();
      await box.getByText(zh ? "刷新历史" : "Refresh history").waitFor();
      await page.setViewportSize({ width, height: 880 });
      await box.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      const text = await box.innerText();
      const overflow = await ui.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert(overflow <= 1);
      assert.equal(await box.locator(".access-recipient").count(), expected);
      assert(!text.includes("Fern-602") && !text.includes(rule) && !text.includes(id));
      console.log(JSON.stringify({ history: type, width, overflow, text }));
      await captureFrame(page, dir + "access-" + type + width + ".png");
      return box;
    };
    await open(ui.locator("[data-tab=learning]"));
    const panel = await inspect("version", v.id, 320, 2);
    assert((await panel.innerText()).includes(zh ? "项关联工作" : "linked work item"));
    await open(ui.locator("[data-tab=grants]"));
    const grantPanel = await inspect("grant", destination, 390, 1);
    assert((await grantPanel.innerText()).includes(zh ? "1 次搜索返回" : "1 search response"));
    assert((await grantPanel.innerText()).includes(zh ? "1 页原件" : "1 original page"));
    assert((await grantPanel.innerText()).includes(zh ? "3 次资源供给" : "3 resources supplied"));
    assert((await grantPanel.innerText()).includes(zh ? "2 次检查" : "2 check runs"));
    assert.equal((await audit()).reads.length, priorReads);
    const after = await tool("learning_overview");
    assert.deepEqual(after.supplies, before.supplies);
    assert.deepEqual(after.indirect, before.indirect);
    assert.equal(runtime.bus.deliveries.length, wakes);
    const revoked = await inspect("grant", samples[0], 1360, 1);
    const original = await revoked.elementHandle();
    await ui.locator('[data-context="revoke"][value="' + samples[0] + '"]').press("Enter");
    await revoked.locator(".access-link").getByText(zh ? /受阻/ : /blocked/i).waitFor();
    await page.waitForFunction(el => el.open && el.querySelector("summary") === document.activeElement, original);
    assert(await grantPanel.evaluate(el => el.open));
    await captureFrame(page, dir + "access-revoked.png");
    assert(!(await revoked.innerText()).includes(zh ? "页原件" : "original page"));
    assert.equal((await audit()).reads.length, priorReads);
    assert.match(await revoked.innerText(), zh ? /受阻/ : /blocked/i);
    await revoked.getByText(zh ? "查看工作" : "View work", { exact: true }).click();
    await page.locator("#deliveryView").getByText("Review refund of 79079 cents", { exact: true }).first().waitFor();
    const afterReads = (await audit()).reads.length;
    assert(afterReads > priorReads);
    const work = page.locator("#deliveryInlineWork");
    await work.locator('[data-work="evidence"]').click();
    await work.getByText(zh ? /未找到相应检查记录/ : /No matching check on record for this output/).waitFor();
    await work.getByText(zh ? "Finance reviewer · 版本 1" : "Finance reviewer · Version 1").waitFor();
    await work.locator('[data-work-field="evidence"]').screenshot({ path: dir + "different.png", animations: "disabled" });
    assert.equal((await audit()).reads.length, afterReads);
    assert.equal(runtime.bus.deliveries.length, wakes);
    console.log(JSON.stringify({ historyLink: true, priorReads, afterReads, wakes: 0 }));
    const state = async () => (await tool("work_evidence", { workId: w.workId })).acceptances[0].status;
    assert.equal(await state(), "suspended");
    assert.equal((await lookup(lead))[0].version, v.id);
    console.log(JSON.stringify({ status: await state(), memoryRetained: true, privateReads: 0 }));
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
});
