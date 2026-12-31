// Production Web and isolated daemon. --live codex or --live antigravity
// consumes quota in a fresh terminal conversation. Never reuse a real DM.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { captureFrame, runBrowser, zh } from "./web-fixture.mjs";
import { antigravitySeed, codexSeed } from "./native-session-fixture.mjs";

const live = process.argv.includes("--live");
const draft = process.argv.includes("--draft");
const goalOnly = process.argv.includes("--goal-only");
const phrase = process.argv.includes("--phrase");
const work = process.argv.includes("--work");
const inline = work && process.argv.includes("--inline");
assert(!phrase || (!goalOnly && !inline && !(work && live)), "Use --phrase with a personal lookup or a controlled work lookup.");
const provider = live ? process.argv[process.argv.indexOf("--live") + 1] : "fixture";
assert(!live || ["codex", "antigravity"].includes(provider));
const log = (o) => console.log(JSON.stringify(o));
await runBrowser(
  async ({ page, ui, runtime: r, owner, tool, dir, call, base }) => {
    let reader = "s_builder";
    if (live) {
      const workdir = join(r.paths.home, "new-reader");
      if (provider === "antigravity") mkdirSync(workdir);
      const seat =
        provider === "codex"
          ? await codexSeed(r.paths.home, "new-reader")
          : {
              provider,
              workdir,
              host: "terminal",
              adapterId: "antigravity-native",
              alias: "new-reader",
              displayName: "New reader",
              nativeIdentity: await antigravitySeed(workdir),
            };
      reader = (await owner("/api/sessions", seat)).id;
      if (provider === "antigravity")
        await owner("/api/sessions/" + reader + "/native-access", { epoch: 1, revision: 0, enabled: true });
    }
    const topic = "R" + randomInt(1000, 9999);
    const phraseQuery = topic + " 北岸门店交接";
    const signature = "EX-" + randomInt(100000, 999999);
    const date = "2027-05-" + randomInt(12, 28);
    const text =
      topic +
      "\n原定安排：全部门店必须在 2027-05-02 交接。\n" +
      (inline ? "General terms.  \n" : "常规门店沿用总表。另见签发例外。\n").repeat(505) +
      "\n签发例外 · 北岸门店的最终交接日为 " +
      date +
      "，签发编号 " +
      signature +
      "。\n" +
      (inline ? "See list.\n" : "常规门店沿用总表。\n").repeat(159) +
      "\n登记结束。具体门店的签发例外优先。";
    assert(text.indexOf(signature) > 8000 && text.indexOf(signature) < text.length - 800);
    const calls = [];
    // Freeze only the owner's main chat refresh during selection. A new
    // room must be available from the same catalog used to label results.
    let unblock;
    const pending = new Promise((resolve) => {
      unblock = resolve;
    });
    let delayed = 0;
    const delaySnapshot = async (route) => {
      delayed++;
      await pending;
      await route.continue().catch(() => {});
    };
    let source;
    const write = (text) => owner("/api/conversations/" + source + "/send", { text });
    let original;
    const hidden = "PRIVATE-" + randomInt(100000, 999999);

    const start = r.bus.deliveries.length;
    await tool("learning_configure", {
      expectedRevision: 0,
      enabled: ["memory"],
      paused: false,
      dailySteps: 1,
      idleSeconds: 1,
    });
    const button = (op) => ui.locator('[data-context="' + op + '"]');
    const click = async (el) => {
      await el.click();
      await ui.locator("#contextBody:not([inert])").waitFor();
    };
    const field = (key) => ui.locator('#contextForm [name="' + key + '"]');
    const shot = async (el, name, width) => {
      await page.setViewportSize({ width, height: 880 });
      await el.evaluate((e) => e.scrollIntoView({ block: "start", behavior: "instant" }));
      await captureFrame(page, dir + name + width + ".png");
      const spill = await ui.evaluate((e) =>
        Math.max(
          e.scrollWidth - e.clientWidth,
          ...[...e.querySelectorAll(".context-copy, .work-step, .learning-original")].map(
            (x) => x.scrollWidth - x.clientWidth,
          ),
        ),
      );
      log({ name, width, spill });
      assert(spill <= 1);
    };
    if (!live) {
      const { id: s } = await owner("/api/sessions", {
        provider: "codex",
        nativeIdentity: "audit-mirror",
        displayName: "Audit mirror",
      });
      const dm = r.bus.ensureDirectConversation(s).id;
      const { deliveries } = await r.bus.send({
        conversationId: dm,
        senderId: "user",
        target: { kind: "participant", id: [...r.bus.participants.values()].find((p) => p.sessionId === s).id },
        text: "Check earlier record",
        idempotencyKey: "partial",
      });
      const query = r.bus.contextSnapshots.get(deliveries[0].id).query;
      r.bus.recordNativeRead(s, "codex-native", {
        source: "/fixture",
        version: "initial",
        cursor: 12000,
        observations: [
          { nativeEventId: "L1", nativeTime: new Date().toISOString(), kind: "input", text: query },
          {
            nativeEventId: "L2",
            nativeTime: new Date().toISOString(),
            kind: "output",
            text: "Clipped evidence\n" + "history ".repeat(1030) + hidden,
          },
        ],
      });
      await page.locator('.session-row[data-session="' + s + '"]').click();
      const banner = page.locator("#messages [data-clipped]");
      await banner.waitFor();
      await banner.scrollIntoViewIfNeeded();
      await captureFrame(page, dir + "mirror.png");
      await page.click("#openContext");
      await field("source").selectOption(dm);
      await ui.locator("#contextBody:not([inert])").waitFor();
      const row = ui.locator(".context-entry").filter({ hasText: "Clipped evidence" });
      await click(row.locator('[data-context="read"]'));
      await row.locator("[data-clipped]").waitFor();
      assert(!(await row.innerText()).includes(hidden));
      await shot(row, "clipped", 390);
      await row.locator("input").check();
      await click(button("share"));
      await field("once").uncheck();
      assert.equal(await field("allowLearning").count(), 0);
      await click(button("back"));
      await click(button("clear"));

      await page.click("#closeContext");
      await page.route("**/api/snapshot", delaySnapshot);
    }
    try {
      source = (await owner("/api/rooms", { title: "Approved handovers" })).id;
      original = (await write(text)).message;
      await write(topic + " 不公开的对照 " + hidden);
      await page.click("#openContext");
      await field("source").selectOption(source);
      await ui.locator("#contextBody:not([inert])").waitFor();
      const selected = ui.locator(".context-entry").filter({ hasText: "原定安排" });
      assert.match(await selected.innerText(), /Approved handovers/);
      await selected.locator("input").check();
      if (!live) {
        for (let i = 0; i < 30 && !delayed; i++) await sleep(40);
        assert(delayed > 0);
        log({ delayed, sourceResolved: true });
      }
    } finally {
      unblock();
      if (!live) await page.unroute("**/api/snapshot", delaySnapshot);
    }
    await click(button("share"));
    await field("recipient").selectOption(reader);
    await field("objective").fill(topic + " · Store handover");
    await field("once").uncheck();
    await field("allowLearning").check();
    await click(ui.locator("#contextForm button.primary"));
    await click(button("publish"));
    await click(ui.locator('[data-tab="learning"]'));
    const proposal = ui.locator("form[data-proposal]");
    await proposal.locator('[name="grants"]').check();
    await click(proposal.locator('[data-learning="curate"]'));
    const input = proposal.locator('[name="topic"]');
    if (draft) await input.fill("My draft in progress");
    const status = () => tool("learning_overview");
    let current;
    for (let i = 0; i < 60; i++) {
      current = await status();
      if (current.jobs[0]?.state === "finished") break;
      await sleep(250);
    }
    assert.equal(current.jobs[0].state, "finished");
    assert.equal(current.spent, 1);
    assert.equal(current.versions.length, 1);
    const v = current.versions[0];
    assert(v.partialQuote && v.topic === topic && !v.qualified && !v.active && !v.content.includes(signature));
    if (draft) {
      await ui.locator("[data-job-update]").filter({ hasText: zh ? "本地建议已更新" : "suggestions updated" }).waitFor();
      assert.equal(await input.inputValue(), "My draft in progress");
      assert(await input.evaluate((el) => el === document.activeElement));
      await captureFrame(page, dir + "draft.png");
      log({ draftRetained: true, focused: true });
      await click(ui.locator('[data-learning="refresh"]'));
    }
    const card = ui.locator('[data-version="' + v.id + '"]');
    await card.waitFor();
    log({ automatic: !draft, suggestions: await ui.locator("[data-version]").count() });
    const act = (op) => card.locator('[data-learning="' + op + '"]');
    assert.equal(await act("adopt").count(), 0);
    assert.match(await card.innerText(), zh ? /已省略中间部分/ : /middle omitted/i);
    if (!live) for (const width of [320, 390, 1360]) await shot(card, "candidate", width);
    await card.locator('[name="reason"]').fill("核对签发例外后采用，保留原件引用");
    let pages = 0;
    while (await act("source").count()) {
      assert.equal(await act("adopt").count(), 0);
      assert(++pages < 6);
      await click(act("source"));
    }
    const copy = card.locator(".learning-original .context-copy");
    assert.equal(await copy.textContent(), text);
    assert.equal(await card.locator(".learning-original [role=status]").innerText(), zh ? "已加载完整原件" : "Full original loaded");
    assert.equal(pages, Math.ceil(text.length / 4096));
    assert(!(await card.innerText()).includes(hidden));
    assert.equal((await status()).supplies.length, 0);
    await shot(act("adopt"), "reviewed", 390);
    await click(act("adopt"));
    await card.locator('[data-state="current"]').waitFor();
    assert.equal(r.bus.deliveries.length - start, live ? 0 : 1);
    const grant = v.grants[0];
    log({
      provider,
      topic,
      date,
      signature,
      length: text.length,
      pages,
      signatureOffset: text.indexOf(signature),
      partialQuote: v.partialQuote,
      quoteHasAnswer: v.content.includes(signature),
      phase: "approved",
    });
    if (work) {
      const { verifyQuoteWork } = await import("./quote-work.mjs");
      await page.click("#closeContext");
      return verifyQuoteWork({
        page, runtime: r, owner, tool, dir, call, base, reader, live, inline, provider,
        grant, source, original, v, date, signature, hidden, topic, text, phraseQuery: phrase ? phraseQuery : undefined,
      });
    }
    if (live) {
      const session = r.bus.sessions.get(reader);
      const adapter = r.native.find((a) => a.id === session.adapterId);
      const invoke = r.modules.call.bind(r.modules);
      r.modules.call = (actor, name, input, ...args) => {
        const result = invoke(actor, name, input, ...args);
        if (actor === reader) {
          const row = {
            name,
            query: input.query,
            matchedBy: result.matchedBy,
            offset: input.offset ?? 0,
            found: result.entries?.some((e) => e.version === v.id && e.partialQuote),
            located: result.matches?.some((e) => e.messageId === original.id),
            inPreview: result.matches?.some((e) => e.text.includes(signature)),
            bytes: result.text ? Buffer.byteLength(result.text) : 0,
            end: result.nextOffset,
            signed: !!result.text?.includes(signature),
            original: result.messageId === original.id,
          };
          assert(!JSON.stringify(result).includes(hidden));
          calls.push(row);
          log(row);
        }
        return result;
      };
      try {
        await page.setViewportSize({ width: 1360, height: 900 });
        await page.click("#closeContext");
        for (let i = 0; i < 80 && !(await adapter.readiness(session)).ready; i++) await sleep(400);
        assert((await adapter.readiness(session)).ready);
        await page.locator('.session-row[data-session="' + reader + '"]').click();
        await page.click('[data-chat-source="keelbay"]');
        const question = (phrase ? "先用完整短语「" + phraseQuery + "」查一遍已采用的记忆，请根据签发原件核对" :
          goalOnly ? "请核对 " + topic + " " : "请根据已采用的 " + topic + " 记忆核对") +
          "北岸门店的最终交接日和签发编号。只回复日期和编号，资料不足就明确说缺什么。不联网、不访问本地文件。";
        await page.fill("#messageInput", question);
        await page.click("#sendButton");
        const answer = page.locator("#messages .message:not(.from-user) .message-body").last();
        await answer.waitFor({ timeout: 120000 });
        for (let i = 0; i < 240 && adapter.isRunning(reader); i++) await sleep(250);
        await sleep(500);
        const result = await answer.innerText();
        const messages = r.bus.messages.filter((m) => m.conversationId === "dm_" + reader);
        const delivery = r.bus.deliveriesForMessage(messages.find((m) => m.senderId === "user").id)[0];
        const frozen = r.bus.contextSnapshots.get(delivery.id).query;
        log({
          provider,
          goalOnly,
          viaMemory: calls.some((c) => c.name === "keelbay_memory_search" && c.found),
          viaHistory: calls.some((c) => c.name === "keelbay_search" && c.located),
          answer: result.slice(0, 200),
          messages: messages.length,
          deliveries: r.bus.deliveries.length - start,
          copied: [signature, date, hidden].some((x) => frozen.includes(x)),
        });
        await captureFrame(page, dir + "answer.png");
        assert(![signature, date, hidden].some((x) => frozen.includes(x)));
        assert(
          result.includes(date) &&
            result.includes(signature) &&
            !result.includes(hidden) &&
            !result.includes("2027-05-02"),
        );
        if (goalOnly) assert(calls.some((c) => c.found || c.located));
        else assert(calls.some((c) => c.name === "keelbay_memory_search" && c.found));
        if (phrase) assert(calls.some((c) => c.query === phraseQuery && c.found && c.matchedBy === "topic_identifier"));
        const reads = calls.filter((c) => c.name === "keelbay_read" && c.original);
        assert(reads.some((c) => c.offset === 0 && c.end === 8000));
        assert(reads.some((c) => c.offset === 8000 && c.signed && c.end === null));
        assert.equal(messages.length, 2);
        assert.equal(r.bus.deliveries.length - start, 1);
      } finally {
        r.modules.call = invoke;
        r.interrupt(reader);
      }
    }
    const lookup = () => r.modules.call(reader, "keelbay_memory_search", { query: phrase ? phraseQuery : topic });
    const found = await lookup();
    assert.equal(found.entries.length, 1);
    assert.equal(found.entries[0].partialQuote, true);
    if (phrase) assert.equal(found.matchedBy, "topic_identifier");
    assert(!JSON.stringify(found).includes(signature));
    assert(!(await r.modules.call("s_reviewer", "keelbay_memory_search", { query: topic })).entries.length);
    await tool("context_revoke", { grantId: grant });
    assert.equal((await lookup()).entries.length, 0);
    await assert.rejects(async () => r.modules.call(reader, "keelbay_read", { ref: found.entries[0].refs[0] }));
    if (!live) {
      await click(ui.locator('[data-learning="refresh"]'));
      assert(!(await card.innerText()).includes("原定安排"));
      assert.equal(await act("source").count(), 0);
      await shot(card, "revoked", 390);
    }
    log({ recipient: 1, unrelated: 0, revoked: 0, oldRefDenied: true });
  },
  live ? { native: "live" } : {},
);
