// Keep real browser authentication, HTTP, database and file inbox writes.
// Delay or lose only the page's receipt, after the daemon accepted the send.
import assert from "node:assert/strict";
import { captureFrame, runBrowser } from "./web-fixture.mjs";

await runBrowser(async ({ page, runtime, dir }) => {
  const input = page.locator("#messageInput");
  const button = page.locator("#sendButton");
  const preview = page.locator("#attachmentPreview");
  const file = name => page.setInputFiles("#fileInput", {
    name: name + ".txt", mimeType: "text/plain", buffer: Buffer.from("file " + name),
  });
  const open = async id => {
    const row = page.locator('.session-row[data-session="s_' + id + '"]');
    if (!(await row.isVisible())) await page.click(".demo-sessions summary");
    await row.click();
  };
  const settled = () => page.locator('#sendButton[aria-busy="false"]').waitFor();
  const log = data => console.log(JSON.stringify(data));
  const { bus } = runtime;
  const uploaded = () => [...bus.artifacts.values()].map(a => a.originalName);
  await open("builder");
  await page.evaluate(() => {
    const original = window.fetch;
    window.requests = [];
    window.fetch = async (...args) => {
      const send = String(args[0]).endsWith("/send");
      const number = send ? window.requests.push(JSON.parse(args[1].body).idempotencyKey) : 0;
      const response = await original(...args);
      if (number === 1 && response.ok) await new Promise(resolve => { window.releaseSend = resolve; });
      if (number === 3 && response.ok) throw new TypeError("Lost send response");
      return response;
    };
  });
  await input.fill("First review");
  await file("original");
  await button.click();
  await page.waitForFunction(() => !!window.releaseSend);
  await input.press("Control+Enter");
  assert(await button.isDisabled());
  await input.fill("Follow up");
  await file("next");
  await open("reviewer");
  assert.equal(await input.inputValue(), "");
  assert(await preview.isHidden());
  assert(await button.isEnabled());
  await input.fill("Separate question");
  await file("private");
  await page.evaluate(() => window.releaseSend());
  await open("builder");
  await settled();
  const draft = { body: await input.inputValue(), attachment: await preview.innerText(),
    deliveries: bus.deliveries.length, files: uploaded(), requests: await page.evaluate(() => window.requests.length) };
  log(draft);
  assert.equal(draft.body, "Follow up");
  assert(draft.attachment.includes("next.txt"));
  assert.deepEqual(draft.files, ["original.txt"]);
  assert.equal(draft.deliveries, 1);
  assert.equal(draft.requests, 1);
  assert.equal(await page.locator("#toast.visible").count(), 0);
  await captureFrame(page, dir + "next.png");
  await button.click();
  await settled();
  assert.equal(await input.inputValue(), "");
  await open("reviewer");
  assert.equal(await input.inputValue(), "Separate question");
  assert((await preview.innerText()).includes("private.txt"));
  await button.click();
  await page.locator("#toast.error").filter({ hasText: "Lost send response" }).waitFor();
  await settled();
  assert.equal(await input.inputValue(), "Separate question");
  assert.equal(bus.deliveries.length, 3);
  await button.click();
  await settled();
  assert.equal(await input.inputValue(), "");
  assert.equal(bus.deliveries.length, 3);
  // After receipt, the same words are a new deliberate action.
  await input.fill("Separate question");
  await button.click();
  await settled();
  const keys = await page.evaluate(() => window.requests);
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, 4);
  assert.equal(keys[2], keys[3]);
  const rows = bus.deliveries.map(d => {
    const m = bus.getMessage(d.messageId);
    assert.equal(d.state, "submitted");
    assert.equal(runtime.store.submissions.history(d.id).length, 1);
    return [d.recipientSessionId, m.parts[0].text, ...m.parts.slice(1).map(p => bus.artifacts.get(p.artifactId).originalName)];
  });
  log({ requests: keys.length, actions: new Set(keys).size, files: uploaded(), rows });
  assert.deepEqual(rows, [
    ["s_builder", "First review", "original.txt"], ["s_builder", "Follow up", "next.txt"],
    ["s_reviewer", "Separate question", "private.txt"], ["s_reviewer", "Separate question"],
  ]);
  assert.deepEqual(uploaded(), ["original.txt", "next.txt", "private.txt"]);
  assert.equal(await page.locator("#toast.error.visible").count(), 0);
  await captureFrame(page, dir + "settled.png");
});

// A recipient may leave or change binding while the owner is composing.
// Hold the actual HTTP send before it reaches the local daemon.
await runBrowser(async ({ page, runtime, dir, owner }) => {
  const input = page.locator("#messageInput");
  const target = page.locator("#sendTarget");
  const attach = name => page.setInputFiles("#fileInput", {
    name: name + ".txt", mimeType: "text/plain", buffer: Buffer.from("sample"),
  });
  const builder = page.locator('.session-row[data-session="s_builder"]');
  await page.click("[data-view=chat]");
  await target.selectOption("s_reviewer");
  await input.fill("Draft addressed to the reviewer");
  await attach("review");
  await page.click(".demo-sessions summary");
  await builder.click();
  assert.equal(await input.inputValue(), "");
  assert(await page.locator("#attachmentPreview").isHidden());
  await input.fill("Only for the original builder");
  await attach("private");
  await owner("/api/rooms/room_dev/members/p_reviewer/leave", {});
  await page.click('[data-room="room_dev"]');
  await page.waitForFunction(() => document.querySelector("#sendButton").disabled);
  assert.equal(await input.inputValue(), "Draft addressed to the reviewer");
  assert.equal(await target.evaluate(el => el.selectedOptions[0].text), "Choose a recipient");
  await captureFrame(page, dir + "left.png");
  await target.selectOption("s_lead");
  assert(await page.isEnabled("#sendButton"));
  if (!(await builder.isVisible())) await page.click(".demo-sessions summary");
  await builder.click();
  assert.equal(await input.inputValue(), "Only for the original builder");
  await owner("/api/sessions/s_builder/rebind", { nativeIdentity: "builder-version-2" });
  await page.waitForFunction(() => document.querySelector("#messageInput").value === "");
  assert(await page.locator("#attachmentPreview").isHidden());
  await input.fill("Do not send to a new binding");
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith("/send")) await new Promise(resolve => { window.resumeSend = resolve; });
      return original(...args);
    };
  });
  await page.click("#sendButton");
  await page.waitForFunction(() => !!window.resumeSend);
  await owner("/api/sessions/s_builder/rebind", { nativeIdentity: "builder-version-3" });
  const response = page.waitForResponse(r => r.url().endsWith("/send"));
  await page.evaluate(() => window.resumeSend());
  const status = (await response).status();
  assert.equal(status, 409);
  await page.locator("#toast.error").filter({ hasText: "Recipients changed" }).waitFor();
  const { bus } = runtime;
  console.log(JSON.stringify({ status, deliveries: bus.deliveries.length, messages: bus.messageCount, uploads: bus.artifacts.size }));
  assert.equal(bus.messageCount, 0);
  assert.equal(bus.deliveries.length, 0);
  assert.equal(bus.artifacts.size, 0);
  await captureFrame(page, dir + "stale.png");
});

await import("./browser/room-audience.mjs");
