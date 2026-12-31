// Exercise the language setting through the production shell. The fixture owns
// its daemon, inbox, browser and credentials. No OS language changes are needed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { captureFrame, runBrowser } from "./web-fixture.mjs";

const zh = "zh-CN";
const compact = { width: 320, height: 680 };
const wide = { width: 1440, height: 900 };
async function choose(page, value, trigger = "#sidebar [data-appearance]") {
  const open = page.locator(trigger);
  await open.click();
  const picker = page.locator("#languageChoice");
  await picker.focus();
  await picker.selectOption(value);
  assert.equal(await page.locator("html").getAttribute("lang"), value);
  assert(await picker.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  assert(await open.evaluate(el => el === document.activeElement));
}
async function beforePair({ page, dir }) {
  const button = "#offline [data-appearance]";
  await page.setViewportSize(compact);
  await choose(page, zh, button);
  await page.fill("#ownerCode", "invalid");
  await page.click("#connectOwner button");
  await page.locator("#offlineDetail").filter({ hasText: "配对码无效" }).waitFor();
  assert.equal(await page.locator("#connectionCommand").innerText(), "keelbay pair");
  await captureFrame(page, dir + "pair-zh.png");
  await choose(page, "en", button);
  assert.match(await page.locator("#offlineDetail").innerText(), /code is invalid/);
  await choose(page, zh, button);
  await page.reload();
  await page.locator("#ownerCode").waitFor();
  assert.equal(await page.locator("#connectionTitle").innerText(), "连接你的工作空间");
  await choose(page, "en", button);
  await page.setViewportSize(wide);
}

await runBrowser(async ({ page, dir, runtime, owner }) => {
  const { bus, store } = runtime;
  // Failure affects only preference persistence. Do not mask a failure to
  // connect or a loss of control of the existing conversation.
  const alternate = await page.context().newPage();
  const faults = [];
  alternate.on("pageerror", e => faults.push(e.message));
  await alternate.addInitScript(() => Object.defineProperty(window, "localStorage", {
    get() { throw new DOMException("Storage denied", "SecurityError"); },
  }));
  await alternate.goto(page.url());
  await alternate.locator("#viewTitle").waitFor();
  await alternate.click("#sidebar [data-appearance]");
  await alternate.selectOption("#languageChoice", zh);
  await alternate.locator("#appearanceDialog [role=status]").filter({ hasText: "浏览器存储不可用" }).waitFor();
  await alternate.locator("#appearanceDialog label").filter({ hasText: "深色" }).click();
  assert.equal(await alternate.locator("html").getAttribute("data-theme"), "dark");
  await captureFrame(alternate, dir + "storage-denied.png");
  await alternate.reload();
  await alternate.locator("#viewTitle").waitFor();
  assert.equal(await alternate.locator("html").getAttribute("lang"), "en");
  await alternate.close();
  assert.deepEqual(faults, []);
  const counts = () => [bus.messageCount, bus.artifacts.size, bus.deliveries.length, bus.receipts.length];
  await owner("/api/rooms/room_dev", { title: "Room" });
  await owner("/api/sessions/s_reviewer", { displayName: "Review" });
  await page.locator("#viewTitle:text-is('Room')").waitFor();
  await page.click("[data-view=chat]");
  const input = page.locator("#messageInput");
  const body = "Send\n\n**Review** · 人民币 279.46 元 · `keelbay_read`";
  const bytes = Buffer.from("Room\r\nSend\r\nReview\r\n金额 279.46 元\r\n");
  await page.selectOption("#sendTarget", "s_reviewer");
  await input.fill(body);
  await page.setInputFiles("#fileInput", { name: "Send.md", mimeType: "text/markdown", buffer: bytes });
  await input.evaluate(el => el.setSelectionRange(6, 12, "backward"));
  const before = counts();
  await choose(page, zh);
  assert.equal(await input.inputValue(), body);
  assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), [6, 12, "backward"]);
  assert.equal(await page.inputValue("#sendTarget"), "s_reviewer");
  assert.equal(await page.inputValue("#wakeMode"), "coordinator");
  assert.equal(await page.locator("#viewTitle").innerText(), "Room");
  assert.match(await page.locator("#attachmentPreview").innerText(), /Send\.md/);
  assert.equal(await page.locator("#wakePreview .wake-name").innerText(), "@reviewer");
  assert.match(await page.locator("#wakePreview").innerText(), /房间成员可见/);
  assert.equal(await page.locator("#sendButton").getAttribute("type"), "submit");
  await page.click("#previewQuery");
  await page.locator("#queryDialog[open]").waitFor();
  assert.match(await page.locator("#queryTitle").innerText(), /发给 @reviewer/);
  assert((await page.locator("#queryPreview").textContent()).includes(body));
  await page.keyboard.press("Escape");
  await choose(page, "en");
  await choose(page, zh);
  assert.deepEqual(counts(), before);

  const request = page.waitForRequest(r => r.url().endsWith("/send"));
  await page.click("#sendButton");
  const posted = (await request).postDataJSON();
  assert.equal(posted.text, body);
  assert.deepEqual(posted.expectedRecipients.map(r => r.recipientSessionId), ["s_reviewer"]);
  await page.locator(".receipt-row").filter({ hasText: "已写入文件收件箱" }).waitFor();
  const [delivery] = bus.deliveries;
  assert.equal(delivery.recipientSessionId, "s_reviewer");
  assert.equal(store.submissions.history(delivery.id).length, 1);
  const [text, file] = bus.getMessage(delivery.messageId).parts;
  assert.equal(text.text, body);
  assert.equal(bus.artifacts.get(file.artifactId).originalName, "Send.md");
  const content = page.waitForResponse(r => r.url().endsWith("/api/artifacts/" + file.artifactId + "/content"));
  await page.click("#messages .artifact-card");
  const response = await content;
  assert.equal(response.status(), 200);
  assert.deepEqual(await response.body(), bytes);
  await page.locator("#inspectorReaderPane .reader-tab-close").first().click();
  const frozen = bus.contextSnapshots.get(delivery.id).query;
  assert(frozen.includes(body));
  assert.deepEqual(counts(), [1, 1, 1, 1]);
  await page.click(".receipt-row");
  await page.click("[data-show-snapshot]");
  await page.locator("#queryDialog[open]").waitFor();
  assert.equal(await page.locator("#queryPreview").textContent(), frozen);
  await page.keyboard.press("Escape");
  assert.deepEqual(counts(), [1, 1, 1, 1]);
  const inbox = await owner("/api/agent/s_reviewer/inbox", { limit: 1 });
  assert.equal(inbox.items[0].content, frozen);
  await page.locator(".receipt-row").filter({ hasText: "已读" }).waitFor();
  await page.locator("#messages .message-body strong").waitFor();
  assert.equal(await page.locator("#messages .message-body strong").innerText(), "Review");
  await captureFrame(page, dir + "receipts.png");
  await choose(page, "en");
  assert.equal(await page.locator(".receipt-row em").innerText(), "Read");
  await choose(page, zh);
  assert.equal(await page.locator(".receipt-row em").innerText(), "已读");
  assert.deepEqual(counts(), [1, 1, 1, 2]);
  assert.deepEqual(bus.receipts.map(r => r.proofLevel), ["written", "agent_ack"]);
  await page.click("[data-view=flow]");
  assert.equal(await page.locator(".graph-node.user .orb").innerText(), "你");
  await page.click("#roomMoreMenu > summary");
  await page.click("#roomRules");
  await page.fill("#roundBudget", "0.5");
  await page.locator("#rulesDialog").getByText(/必须是.*整数/).waitFor();
  assert(await page.locator("#publishRules").isDisabled());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  await page.fill("#paletteInput", "编辑房间约定");
  await page.keyboard.press("Enter");
  await page.locator("#rulesDialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator("#viewTitle").waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), zh);
  await page.emulateMedia({ colorScheme: "dark" });
  for (const size of [wide, { width: 390, height: 844 }, compact]) {
    await page.setViewportSize(size);
    for (const view of ["room", "chat", "flow"]) {
      await page.click("[data-view=" + view + "]");
      await captureFrame(page, dir + view + "-" + size.width + ".png");
      const overflow = await page.evaluate(() => Array.from(document.querySelectorAll(
        ".topbar,.workspace-scroll,.composer-target,.flow-toolbar,.room-footer,#composer,#chatView"
      )).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el => el.id || el.className));
      assert.deepEqual(overflow, []);
    }
  }
  await page.click("#navToggle");
  await choose(page, "en");
  await page.click("#navClose");
  assert.equal(await page.locator("#viewTitle").innerText(), "Room");
  assert.deepEqual(counts(), [1, 1, 1, 2]);
  console.log(JSON.stringify({ counts: counts(), participant: delivery.recipientSessionId,
    attachment: createHash("sha256").update(bytes).digest("hex"), frozenBytes: Buffer.byteLength(frozen) }));
}, { beforePair });
