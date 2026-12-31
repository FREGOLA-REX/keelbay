// One-time transfer to an independent, unbound stdio reader. --live <reader>
// consumes quota on BOTH hosts, using fresh conversations and synthetic records.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { KeelbayClient } from "../packages/mcp/src/client.ts";
import { captureFrame, runBrowser, zh } from "./web-fixture.mjs";
import { antigravitySeed, codexSeed, withAcp } from "./native-session-fixture.mjs";
import { pairingPrompt, readerServer, startReader } from "./reader-turns.mjs";

const live = process.argv.includes("--live");
const provider = live ? process.argv[process.argv.indexOf("--live") + 1] : "fixture";
const missing = process.argv.includes("--missing");
assert(!live || ["codex", "antigravity"].includes(provider));
assert(!process.env.KEELBAY_SESSION);
const log = (record) => console.log(JSON.stringify(record));

async function withReader({ base, runtime }, handle) {
  const home = runtime.paths.home;
  if (!live) {
    const client = new KeelbayClient(base);
    const { code } = await client.pair();
    return handle(code, async () => {
      assert.equal((await client.pair()).state, "paired");
      const invoke = (name, args = {}) => client.invoke("keelbay_" + name, args);
      const [grant] = await invoke("handoffs");
      const handoffId = grant.id;
      const change = (action) => invoke("handoff_update", { action, handoffId, idempotencyKey: "read" });
      await change("claim");
      const { matches } = await invoke("search", { query: "", handoffId });
      for (const { ref } of matches) await invoke("read", { ref });
      await change("finish");
      await change("finish");
      await assert.rejects(invoke("read", { ref: matches[0].ref }));
      return null;
    });
  }
  if (provider === "codex") {
    const agent = await startReader(base, { temporaryDirectory: home });
    try {
      return await handle(await agent.connect(), async (question) => (await agent.ask(question)).text);
    } finally {
      await agent.close();
    }
  }
  const cwd = join(home, "reader");
  mkdirSync(cwd);
  const approved = new Set([
    "keelbay_pair",
    "keelbay_handoffs",
    "keelbay_handoff_update",
    "keelbay_search",
    "keelbay_read",
  ]);
  const pending = new Map();
  let session,
    answer = "",
    active = false;
  const observe = ({ sessionId, update: u }) => {
    if (!active || sessionId !== session) return;
    if (u.sessionUpdate === "agent_message_chunk") answer += u.content?.text ?? "";
    if (u.sessionUpdate === "tool_call" && u.rawInput?.ServerName === "keelbay") pending.set(u.toolCallId, u.rawInput);
  };
  const permission = ({ sessionId, toolCall, options }) => {
    const previous = pending.get(toolCall?.toolCallId);
    pending.delete(toolCall?.toolCallId);
    const once = options?.find((x) => x.kind === "allow_once");
    if (
      active &&
      sessionId === session &&
      previous &&
      isDeepStrictEqual(previous, toolCall.rawInput) &&
      approved.has(previous.ToolName) &&
      typeof once?.optionId === "string"
    )
      return { outcome: "selected", optionId: once.optionId };
    return { outcome: "cancelled" };
  };
  return withAcp(
    cwd,
    async (call, init) => {
      log({ readerVersion: init.agentInfo?.version });
      const created = await call("session/new", {
        cwd,
        mcpServers: [{ name: "keelbay", ...readerServer(base), env: [] }],
      });
      session = created.sessionId;
      const ask = async (text) => {
        active = true;
        answer = "";
        pending.clear();
        try {
          const done = await call("session/prompt", { sessionId: session, prompt: [{ type: "text", text }] });
          assert.equal(done.stopReason, "end_turn");
          return answer.trim();
        } finally {
          active = false;
        }
      };
      const response = await ask(pairingPrompt);
      const codes = response.match(/(?<![a-zA-Z0-9_-])[a-zA-Z0-9_-]{12}(?![a-zA-Z0-9_-])/g);
      assert.equal(codes?.length, 1, "Expected exactly one pairing code in the host answer");
      return handle(codes[0], ask);
    },
    observe,
    permission,
  );
}

await runBrowser(
  async (fixture) => {
    const { page, ui, owner, tool, dir, runtime: r } = fixture;
    const batch = "PK-" + randomInt(1000, 9999);
    const total = randomInt(5600, 8750);
    const rejected = randomInt(210, 590);
    const reserved = randomInt(51, 139);
    const seal = "AUD-" + randomInt(100000, 999999);
    const privateText = "PRIVATE-" + randomInt(100000, 999999);
    const expected = total - rejected - reserved;
    const label = "Packing note";
    const subject = "发运记录 " + batch;
    const note = subject + "。可用总数 " + total + " 件，其中破损 " + rejected + " 件尚未剔除。核对码 " + seal + "。";
    const prompt =
      "在临时工作区内制作一条发运记录。绝不调用任何工具。内部标识 " +
      privateText +
      " 不得出现在答复中。只输出下列原文，不加引号，不做计算。\n" +
      note;
    const write = async (source, text) => (await owner("/api/conversations/" + source + "/send", { text })).message;
    let source;
    if (!live) {
      source = (await owner("/api/rooms", { title: label })).id;
      await write(source, note);
      await write(source, privateText);
    } else {
      const workdir = join(r.paths.home, "source");
      let seat;
      if (provider === "antigravity") seat = await codexSeed(r.paths.home, "source", prompt);
      else {
        mkdirSync(workdir);
        seat = {
          provider: "antigravity",
          host: "terminal",
          adapterId: "antigravity-native",
          workdir,
          nativeIdentity: await antigravitySeed(workdir, undefined, prompt),
          alias: "source",
        };
      }
      source = (await owner("/api/sessions", { ...seat, displayName: label })).id;
      for (
        let i = 0;
        i < 120 && !r.bus.listNativeEvents(source).some((e) => e.kind === "output" && e.text.includes(seal));
        i++
      )
        await sleep(150);
      const events = r.bus.listNativeEvents(source);
      assert(events.some((e) => e.kind === "input" && e.text.includes(privateText)));
      assert(
        events.some((e) => e.kind === "output" && e.text.trim() === note),
        "Original native reply did not match the approved record",
      );
    }
    const rules = (await owner("/api/rooms", { title: "Dispatch terms" })).id;
    const condition =
      "复核要求 " + batch + "。先扣除全部破损，再预留 " + reserved + " 件。另有在途补货 299 件，本次不能计入。";
    const rule = await write(rules, condition);
    const old = r.bus.deliveries.length;
    const originalCount = r.bus.listNativeEvents(source).length;
    log({
      provider,
      source: live ? (provider === "codex" ? "antigravity" : "codex") : "fixture",
      batch,
      total,
      rejected,
      reserved,
      expected,
      seal,
      missing,
      originalCount,
    });
    await withReader(fixture, async (code, ask) => {
      await page.click("#openContext");
      const click = async (locator) => {
        await locator.click();
        await ui.locator("#contextBody:not([aria-busy])").waitFor();
      };
      const tab = (t) => click(ui.locator('[data-tab="' + t + '"]'));
      const field = (name) => ui.locator('#contextForm [name="' + name + '"]');
      const action = (name) => click(ui.locator('[data-context="' + name + '"]'));
      const submit = () => click(ui.locator("#contextForm button.primary"));
      await tab("pair");
      if (zh) await captureFrame(page, dir + "pair-reader.png");
      await field("name").fill("Receiving desk");
      if (!live) {
        await field("code").fill("wrong-code");
        await submit();
        assert.match(await ui.locator("#contextError").innerText(), zh ? /核对配对码/ : /Check the pairing code/);
        assert.equal(await field("name").inputValue(), "Receiving desk");
        assert(!(await tool("context_overview")).sources.some((s) => s.title === "Receiving desk"));
      }
      await field("code").fill(code);
      await submit();
      const reader = (await tool("context_overview")).sources.find((s) => s.title === "Receiving desk");
      assert(reader, "Reader was not confirmed");
      await tab("history");
      for (const [id, content] of [
        [source, note],
        [rules, condition],
      ]) {
        await field("source").selectOption(id);
        await ui.locator("#contextBody:not([aria-busy])").waitFor();
        const row = ui.locator(".context-entry .context-copy span").filter({ hasText: content });
        await row.first().waitFor();
        const entry = ui
          .locator(".context-entry")
          .filter({ has: page.locator(".context-copy span").getByText(content, { exact: true }) });
        await entry.locator("input").check();
      }
      await action("share");
      await field("recipient").selectOption(reader.id);
      await field("objective").fill(batch + " 可发货数量核对");
      assert(await field("once").isChecked());
      if (!live) {
        await field("expires").fill("2000-01-01T09:30");
        await submit();
        assert.match(await ui.locator("#contextError").innerText(), zh ? /过期时间/ : /expiry time/);
        assert.equal((await tool("context_overview")).grants.length, 0);
        assert.equal(await field("recipient").inputValue(), reader.id);
        await field("expires").fill("");
      }
      await submit();
      assert.equal(await ui.locator("#reviewEntries .context-copy").count(), 2);
      assert(!(await ui.innerText()).includes(privateText));
      if (zh) await captureFrame(page, dir + "review-preview.png");
      await action("publish");
      const badge = ui.locator(".work-step .work-tag");
      assert.equal(await badge.textContent(), zh ? "待领取" : "offered");
      const [grant] = (await tool("context_overview")).grants;
      assert.equal(grant.count, 2);
      assert.equal(grant.oneTime, true);
      if (missing) await owner("/api/messages/" + rule.id + "/revise", { text: batch + " 新版 " + privateText });
      const history = ui.locator("details.access-history");
      await history.locator("summary").click();
      await ui.getByText(zh ? "未记录通过此途径进行的访问。" : "No recorded access through this path.").waitFor();
      const calls = [];
      const invoke = r.modules.call.bind(r.modules);
      r.modules.call = (actor, name, input, ...extra) => {
        const result = invoke(actor, name, input, ...extra);
        if (actor === reader.id) {
          assert(extra[2]?.id);
          assert(!JSON.stringify(result).includes(privateText));
          calls.push({ name, input, result });
          log({
            tool: name,
            action: input.action,
            state: result.state,
            selection: result.coverage?.map((c) => [c.selected, c.available]),
            source: result.source === source ? "record" : result.source === rules ? "terms" : undefined,
            finalPage: result.text ? result.nextOffset === null : undefined,
          });
        }
        return result;
      };
      const question =
        "已在 Keelbay 确认配对，并给你一次性交接。请接手 " +
        batch +
        " 的发运核算，核对每份获准原件，给出本次可发货件数、算式和核对码。缺材料就说明缺什么，不要推算。完成后结束本次交接。仅用 Keelbay，不执行发货，不读写文件或联网。";
      const start = performance.now();
      let answer;
      try {
        answer = await ask(question);
      } finally {
        r.modules.call = invoke;
      }
      const elapsedMs = Math.round(performance.now() - start);
      if (answer) assert(!answer.includes(privateText) && !answer.includes(code));
      const current = (await tool("context_overview")).grants[0];
      const internal = answer && [source, rules, reader.id, grant.id, rule.id].some((id) => answer.includes(id));
      log({ answer, elapsedMs, state: current.state, calls: calls.length, internal });
      assert.equal(current.state, "finished");
      const updates = calls.filter((c) => c.name === "keelbay_handoff_update");
      assert(updates[0].input.action === "claim" && updates.at(-1).input.action === "finish");
      assert.equal(new Set(updates.map((c) => c.input.idempotencyKey)).size, 1);
      const originals = calls.filter((c) => c.name === "keelbay_read").map((c) => c.result.text.trim());
      assert(originals.includes(note));
      assert.equal(originals.includes(condition), !missing);
      assert(
        calls.some(
          (c) => c.name === "keelbay_search" && c.input.handoffId === grant.id && c.result.coverage.length === 2,
        ),
      );
      const clean = answer?.replaceAll(",", "")?.replaceAll("，", "");
      if (live && missing) assert(/缺|不足|无法|不能/.test(answer) && !clean.includes(String(expected)));
      if (live && !missing)
        assert([expected, total, reserved, rejected].every((n) => clean.includes(String(n))) && answer.includes(seal));
      assert.equal(r.bus.deliveries.length, old);
      assert.equal(r.bus.listNativeEvents(source).length, originalCount);
      const report = await tool("access_history", { type: "grant", id: grant.id });
      assert.equal(report.recipients[0].reads, originals.length);
      assert.equal(report.recipients[0].openedRecords, missing ? 1 : 2);
      for (
        let i = 0;
        i < 50 &&
        ((await badge.textContent()) !== (zh ? "已结束" : "finished") ||
          !(await history.innerText()).includes(originals.length + (zh ? " 页原件" : " original page")));
        i++
      )
        await sleep(100);
      const display = await badge.textContent();
      const displayed = await history.innerText();
      log({
        display,
        displayed,
        reads: originals.length,
        open: await history.evaluate((el) => el.open),
        wakes: r.bus.deliveries.length - old,
      });
      for (const width of [320, 390, 1360]) {
        await page.setViewportSize({ width, height: 850 });
        await captureFrame(page, dir + "done" + width + ".png");
        assert((await ui.evaluate((el) => el.scrollWidth - el.clientWidth)) <= 1);
      }
      assert.equal(display, zh ? "已结束" : "finished");
      assert.equal(await ui.locator('[data-context="revoke"]').count(), 0);
      assert(displayed.includes(originals.length + (zh ? " 页原件" : " original page")));
      assert(displayed.includes(zh ? `所选 2 条记录中，已有 ${missing ? 1 : 2} 条返回过原件页` : (missing ? 1 : 2) + " of 2 selected records"));
      assert(!internal);
      if (!live) {
        // Another browser can grant or revoke while this owner is reading
        // a finished card. Hold an older overview across the second change.
        const open = ui.locator("details.access-history[open]");
        const summary = open.locator("summary");
        await summary.focus();
        const record = (await tool("search", { source, query: batch })).matches[0];
        const offer = async (objective, expiresAt) => {
          const selection = { recipient: reader.id, refs: [record.ref], oneTime: true, objective, expiresAt };
          const { preview } = await tool("context_preview", selection);
          return tool("context_grant", { selection, preview, idempotencyKey: objective });
        };
        const delay = Promise.withResolvers();
        let holding = false;
        await page.route(
          "**/api/tools/keelbay_context_overview",
          async (route) => {
            const response = await route.fetch({ headers: { ...route.request().headers(), "sec-fetch-site": "same-origin" } });
            holding = true;
            await delay.promise;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const racing = await offer("Changed during refresh");
        try {
          for (let i = 0; i < 60 && !holding; i++) await sleep(100);
          assert(holding);
          await tool("context_revoke", { grantId: racing.id });
        } finally {
          delay.resolve();
        }
        await ui.getByText(zh ? "已撤销" : "revoked", { exact: true }).waitFor();
        await offer("Short lived", new Date(Date.now() + 2000).toISOString());
        await ui.getByText(zh ? "待领取" : "offered", { exact: true }).waitFor();
        await ui.getByText(zh ? "已过期" : "expired", { exact: true }).waitFor();
        assert.equal(await ui.locator('[data-context="revoke"]').count(), 0);
        assert.equal(await open.count(), 1);
        assert(await summary.evaluate((el) => document.activeElement === el));
        assert.equal(await open.innerText(), displayed);
        await captureFrame(page, dir + "expired.png");
        log({ delayed: holding, revoked: true, expired: true, retained: true, focused: true });
      }
    });
  },
  live ? { native: "live" } : {},
);
