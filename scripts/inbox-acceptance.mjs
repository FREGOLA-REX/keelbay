// Production Web + two independent stdio clients. Interrupt only the write acknowledgement,
// then make the address inconsistent until the original evidence is restored.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { connectSession } from "./stdio-session.mjs";
import { runBrowser, captureFrame } from "./web-fixture.mjs";

await runBrowser(async ({ page, runtime, base, dir }) => {
  const { bus, store, inbox } = runtime;
  const clients = [];
  const inject = inbox.inject.bind(inbox);
  let path, original;
  inbox.inject = async (...args) => {
    const result = await inject(...args);
    assert(result.ok && !path);
    path = result.nativeMessageId.slice(0, -4) + ".json";
    original = readFileSync(path);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(original), sessionId: "s_reviewer" }));
    return { ok: false, uncertain: true, error: "write receipt lost" };
  };
  const connect = async (id) => {
    const { client, names } = await connectSession(clients, id, runtime, base);
    assert(names.includes("keelbay_inbox"));
    return async (name = "inbox", args = {}) => {
      const result = await client.callTool({ name: "keelbay_" + name, arguments: args });
      const text = result.content[0].text;
      assert(!result.isError, text);
      return text;
    };
  };
  try {
    const lead = await connect("s_lead");
    const reviewer = await connect("s_reviewer");
    const question = "库位 K-42 有 173 件，其中 26 件已预留。请核算可发数量。";
    await page.click("[data-view=chat]");
    await page.locator("#messageInput").fill(question);
    await page.click("#sendButton");
    const row = page.locator(".receipt-row").filter({ hasText: "Checking" });
    await row.waitFor();
    const [d] = bus.deliveries;
    assert.equal(d.recipientSessionId, "s_lead");
    const frozen = bus.contextSnapshots.get(d.id).query;
    assert(frozen.includes(question));
    assert.equal(readFileSync(JSON.parse(original).path, "utf8"), frozen);
    await row.click();
    const card = page.locator("#inspector .proof-card");
    const state = async (label) => {
      await card.locator(".proof-state").filter({ hasText: label }).waitFor();
      console.log(
        JSON.stringify({ label, card: await card.innerText(), receipts: bus.receipts.map((r) => r.proofLevel) }),
      );
      assert.equal(await card.locator(".proof-state").innerText(), label);
      assert.equal(await page.locator("#toast.visible").count(), 0);
      assert.equal(await page.locator(".receipt-row .rcpt em").first().innerText(), label);
    };
    await state("Checking");
    await captureFrame(page, dir + "checking.png");
    await card.locator("[data-show-snapshot]").click();
    await page.locator("#queryDialog").waitFor();
    const description = await page.locator("#queryDescription").textContent();
    console.log(JSON.stringify({ description }));
    assert.equal(await page.locator("#queryPreview").textContent(), frozen);
    await captureFrame(page, dir + "frozen.png");
    await page.locator("#queryDialog .dialog-close").click();
    assert.doesNotMatch(await card.innerText(), /submitted text|delivered content/i);
    assert.equal(description, "For Coordinator · Version 1");
    assert.match(await card.innerText(), /won’t resend/);
    assert.equal(await reviewer(), "Inbox is empty. Nothing is waiting for you.");
    assert.equal(await lead(), "Inbox is empty. Nothing is waiting for you.");
    assert.equal(bus.receipts.length, 0);
    assert.equal(d.state, "uncertain");
    assert.equal(await card.locator("[data-review-retry]").count(), 1);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 840 });
      await card.waitFor();
      assert(
        await card.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth),
      );
      await captureFrame(page, dir + "checking-" + width + ".png");
    }
    // No refresh or forced daemon tick. The open inspector must follow both asynchronous transitions.
    writeFileSync(path, original);
    await state("In file inbox");
    assert.equal(await card.locator("[data-review-retry]").count(), 0);
    assert.deepEqual(
      bus.receipts.map((r) => r.proofLevel),
      ["written"],
    );
    await captureFrame(page, dir + "written.png");
    assert.equal(await reviewer(), "Inbox is empty. Nothing is waiting for you.");
    const input = await lead();
    assert(input.endsWith(frozen));
    assert.equal(await lead(), "Inbox is empty. Nothing is waiting for you.");
    await state("Read");
    assert.deepEqual(
      bus.receipts.map((r) => r.proofLevel),
      ["written", "agent_ack"],
    );
    await captureFrame(page, dir + "read.png");
    await page.setViewportSize({ width: 1360, height: 900 });
    const [, code, stock, held] = input.match(/库位 (K-\d+) 有 (\d+) 件，其中 (\d+) 件已预留/);
    const answer = code + " 可发 " + (Number(stock) - Number(held)) + " 件。";
    const replyToMessageId = input.match(/messageId: (\S+)/)[1];
    await lead("send", { text: answer, replyToMessageId, notify: false });
    await page.getByText("K-42 可发 147 件。", { exact: true }).first().waitFor();
    assert.equal(bus.deliveries.length, 1);
    assert.equal(bus.messages.length, 2);
    assert.deepEqual(bus.messages[1].causalParentIds, [d.messageId]);
    assert.equal(bus.messages[1].traceId, bus.messages[0].traceId);
    assert.deepEqual(
      store.submissions.history(d.id).map((r) => r.state),
      ["confirmed"],
    );
    console.log(
      JSON.stringify({
        answer,
        deliveries: bus.deliveries.length,
        submissions: store.submissions.history(d.id).length,
        exact: input.endsWith(frozen),
        linked: replyToMessageId === d.messageId,
      }),
    );
    await captureFrame(page, dir + "reply.png");
  } finally {
    inbox.inject = inject;
    await Promise.all(clients.map((c) => c.close()));
  }
});
