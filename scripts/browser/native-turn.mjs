// Controlled native observations over normal room delivery. The installed
// package and recorded native sessions are checked separately.
import assert from "node:assert/strict";
import { runBrowser, captureFrame, zh } from "../web-fixture.mjs";

await runBrowser(async ({ page, runtime, owner, dir }) => {
  const { bus, inbox } = runtime;
  const room = "room_dev";
  const observed = [];
  page.on("request", r => {
    if (r.url().includes("/native")) observed.push(new URL(r.url()).pathname);
  });
  const { id } = await owner("/api/sessions", {
    provider: "codex", adapterId: inbox.id, nativeIdentity: "receipt-original", alias: "ledger", displayName: "Ledger",
  });
  const participant = [...bus.participants.values()].find(p => p.sessionId === id).id;
  await owner("/api/rooms/" + room + "/members", { participantId: participant });
  const send = async (key, text, to = participant) => {
    const result = await bus.send({
      conversationId: room, senderId: "user", target: { kind: "participant", id: to }, text, idempotencyKey: key,
    });
    const delivery = result.deliveries[0];
    return { delivery, query: bus.contextSnapshots.get(delivery.id).query, message: result.message };
  };
  const event = (kind, key, text, phase) => ({
    kind, nativeEventId: key, nativeTime: new Date().toISOString(), text, phase,
  });
  let cursor = 0;
  const record = (observations, version = "original") => bus.recordNativeRead(id, inbox.id, {
    source: "fixture", version, cursor: ++cursor, observations,
  });
  const original = await send("primary", "核对明细 A17 · 2 月\r\n含税金额");
  const plain = await send("plain", "no transcript", "p_builder");
  const trigger = input => page.locator('#messages [data-native-turn="' + input.delivery.id + '"]');
  const dialog = page.locator("#nativeTurnDialog");
  const entries = dialog.locator("#turnEntries");
  await page.click("[data-view=chat]");
  await page.locator('[data-id="' + original.message.id + '"]').waitFor();
  assert.equal(await trigger(original).count(), 0);
  record([event("input", "before", "private before"), event("input", "a", original.query),
    event("output", "progress", "核对到第 4 行", "commentary")]);
  await trigger(original).waitFor();
  assert.equal(await trigger(plain).count(), 0);
  assert.deepEqual(observed, []);
  await trigger(original).focus();
  await page.keyboard.press("Enter");
  await dialog.getByText(zh ? "进度" : "Progress", { exact: true }).waitFor();
  assert((await dialog.locator("#turnState").innerText()).includes(zh ? "尚未" : "No answer"));
  await entries.locator("summary").click();
  const pre = entries.locator("[data-recorded-input]");
  assert.equal(await pre.evaluate(el => el.textContent), original.query);
  const summary = await entries.locator("summary").elementHandle();
  const answer = "本地核对 862 · <button>do not publish</button>";
  record([event("output", "reply", answer, "final_answer"), event("turn_completed", "finish", ""),
    event("input", "next", "private after"), event("output", "other", "not for this room")]);
  await entries.getByText(answer, { exact: true }).waitFor();
  assert(await summary.evaluate(el => el.isConnected && el.parentElement.open && document.activeElement === el));
  assert.equal(await entries.locator("button").count(), 0);
  const body = await entries.innerText();
  assert(!/private before|private after|not for this room/.test(body));
  assert(body.includes(zh ? "推测关联" : "Inferred link"));
  assert(!(await page.locator("#messages").innerText()).includes("862"));
  await entries.locator("summary").click();
  await captureFrame(page, dir + "arrived.png");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => !document.querySelector("#turnEntries").childElementCount);
  assert(await trigger(original).evaluate(el => el === document.activeElement));

  // A later edit and a long subsequent transcript cannot change the recorded input.
  await owner("/api/messages/" + original.message.id + "/revise", { text: "Updated after dispatch" });
  record(Array.from({ length: 240 }, (_, n) => event("output", "later-" + n, "irrelevant " + n)));
  await page.getByText("Updated after dispatch", { exact: false }).first().waitFor();
  await page.locator('#messages [data-message="' + original.message.id + '"]').first().click();
  const details = page.locator('#inspector [data-native-turn="' + original.delivery.id + '"]');
  await details.click();
  await entries.getByText(answer, { exact: true }).waitFor();
  assert.equal(await pre.evaluate(el => el.textContent), original.query);
  assert(!(await entries.innerText()).includes("Updated after dispatch"));
  await page.setViewportSize({ width: 320, height: 720 });
  assert.equal(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await captureFrame(page, dir + "turn320.png");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1360, height: 850 });

  const long = await send("long", "核对另一份记录");
  record([event("input", "second", long.query), ...Array.from({ length: 17 }, (_, n) =>
    event("output", "step" + n, "进度 " + n, "commentary")), event("output", "complete", "246.80 元"),
    event("turn_completed", "end2", "")]);
  await trigger(long).click();
  await dialog.locator("#turnMore").getByText(zh ? "查看后续记录" : "Show later entries").waitFor();
  assert.equal(await entries.locator(".output").count(), 16);
  await dialog.locator("#turnMore").click();
  await entries.getByText("246.80 元", { exact: true }).waitFor();
  assert.equal(await entries.locator(".output").count(), 18);
  assert.equal(await entries.locator(".input").count(), 1);
  await page.keyboard.press("Escape");

  // An input may be a document or image with no transcript text. It
  // still separates this delivery from later private replies.
  const earlier = await send("other-input", "跟进原先的核算");
  record([event("input", "before-file", earlier.query), event("input", "file", ""),
    event("output", "file-answer", "private file answer")]);
  await trigger(earlier).click();
  await entries.locator(".input").waitFor();
  assert.equal(await entries.locator(".output").count(), 0);
  assert(!(await dialog.innerText()).includes("private file answer"));
  await page.keyboard.press("Escape");

  // A skipped line can conceal a new input. Retain the record privately
  // without attaching the next output to this question.
  const interrupted = await send("gap", "确认本次申请的退款");
  record([event("input", "before-gap", interrupted.query)]);
  await trigger(interrupted).click();
  await entries.locator(".input").waitFor();
  bus.recordNativeRead(id, inbox.id, {
    source: "fixture", version: "original", cursor: ++cursor, gaps: 1,
    observations: [{ ...event("output", "after-gap", "unrelated refund 9.00"), pageGapsBefore: 1 }],
  });
  await dialog.getByText(zh ? /到原生会话核对答复/ : /Check the original session for a reply/).waitFor();
  assert.equal(await entries.locator(".output").count(), 0);
  assert.equal(bus.listNativeEvents(id).at(-1).correlation, "unknown");
  await page.setViewportSize({ width: 320, height: 680 });
  assert.equal(await dialog.evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await captureFrame(page, dir + "gap.png");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1360, height: 850 });

  // Hold back a valid response while the owner changes which turn is open.
  let unblock, began;
  const gate = new Promise(r => { unblock = r; });
  const waiting = new Promise(r => { began = r; });
  await page.route("**/deliveries/" + original.delivery.id + "/native", async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), "sec-fetch-site": "same-origin" } });
    began();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  await trigger(original).click();
  await waiting;
  await page.keyboard.press("Escape");
  const returned = page.waitForResponse(r => r.url().endsWith(original.delivery.id + "/native"));
  await trigger(long).click();
  await entries.getByText("进度 0", { exact: true }).waitFor();
  unblock();
  await returned;
  await captureFrame(page, dir + "after-switch.png");
  assert(!(await entries.innerText()).includes("862"));
  record([event("input", "a", original.query), event("output", "reply", "new source")], "replacement");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await entries.locator("article").count(), 0);
  await trigger(original).click();
  const saved = dialog.getByRole("button", { name: zh ? "查看当时记录" : "View saved turn" });
  await saved.waitFor();
  assert.equal(await entries.locator("article").count(), 0);
  await captureFrame(page, dir + "changed.png");
  await saved.click();
  await entries.getByText(answer, { exact: true }).waitFor();
  assert(!(await entries.innerText()).includes("new source"));
  await captureFrame(page, dir + "historical.png");
  await owner("/api/sessions/" + id + "/rebind", { nativeIdentity: "another-session" });
  await trigger(original).waitFor({ state: "detached" });
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await entries.locator("article").count(), 0);
  assert.equal(bus.deliveries.length, 5);
  assert.equal(bus.messageCount, 5);
  assert.equal(bus.receipts.filter(r => r.proofLevel === "agent_ack").length, 0);
  assert(observed.every(url => url.startsWith("/api/deliveries/")));
  bus.recordNativeRead(id, inbox.id, { source: "fixture", version: "after-rebind", cursor: 1,
    observations: [event("input", "no-text", ""), event("output", "private", "Answer in the native session")] });
  await page.locator('.session-row[data-session="' + id + '"]').click();
  await page.click("#nativeChatTab");
  await page.locator("#messages .native-turn").filter({hasText: zh ? "原生输入未记录文字" : "Input without recorded text"}).waitFor();
  await page.getByText("Answer in the native session", {exact:true}).waitFor();
  assert.equal(await page.locator("#messages [data-message]").count(), 0);
  await captureFrame(page, dir + "textless.png");
  console.log(JSON.stringify({ reads: observed.length, deliveries: bus.deliveries.length, messages: bus.messageCount,
    linkedOutputs: 18, gapExcluded: true, crossTurnLeak: false, range: "beyond recent 200", focusRetained: true }));
});
