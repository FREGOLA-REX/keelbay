// Exact request lookup from a native reply beyond the ordinary chat window.
import assert from "node:assert/strict";
import { runBrowser, captureFrame, zh } from "../web-fixture.mjs";

await runBrowser(async ({ page, runtime, owner, dir }) => {
  const { bus } = runtime;
  const { id } = await owner("/api/sessions", {
    provider: "codex", adapterId: runtime.inbox.id, nativeIdentity: "history-mirror", displayName: "Review mirror",
  });
  const dm = bus.ensureDirectConversation(id).id;
  const actor = [...bus.participants.values()].find(p => p.sessionId === id).id;
  const request = "Check invoice A17 · 一月\r\nReview\0Source <line>";
  const send = async (text, key) => {
    const sent = await bus.send({
      conversationId: dm, senderId: "user", text,
      target: { kind: "participant", id: actor }, idempotencyKey: key,
    });
    const delivery = bus.getDelivery(sent.deliveries[0].id);
    assert.equal(delivery.state, "submitted");
    const query = bus.contextSnapshots.get(delivery.id).query;
    bus.recordNativeRead(id, runtime.inbox.id, {
      source: "record", version: "one", cursor: key === "earlier" ? 1 : 2,
      observations: [
        { nativeEventId: key, nativeTime: new Date().toISOString(), kind: "input", text: query },
        { nativeEventId: key + "-reply", nativeTime: new Date().toISOString(), kind: "output", text: "Reply · " + key },
        { nativeEventId: key + "-end", nativeTime: new Date().toISOString(), kind: "turn_completed", text: "" },
      ],
    });
    return { message: sent.message, query, delivery };
  };
  const first = await send(request, "earlier");
  for (let i = 0; i < 55; i++)
    await bus.send({
      conversationId: dm, senderId: actor, source: "agent", notify: false,
      target: { kind: "participant", id: "user" }, text: "Unrelated " + i, idempotencyKey: "line" + i,
    });
  const latest = await send("Last message", "latest");
  const changed = "Revised after submission";
  await owner("/api/messages/" + latest.message.id + "/revise", { text: changed });
  const before = bus.deliveries.length;
  assert.equal(before, 2);
  const session = page.locator('.session-row[data-session="' + id + '"]');
  await session.click();
  await page.locator("#nativeChatTab").click();
  const link = key => page.locator("#messages .native-event.output").filter({ hasText: "Reply · " + key }).locator("button[data-message]");
  const panel = page.locator("#inspector.open");
  const current = panel.locator(".inspector-message-body");
  const close = () => panel.locator("[data-close-inspector]").click();
  await link("latest").click();
  await current.waitFor();
  assert.equal(await current.textContent(), changed);
  await panel.locator("[data-revised-message]").waitFor();
  const inputs = page.locator("#messages .native-event.input");
  assert(!(await inputs.last().innerText()).includes(changed));
  assert((await inputs.last().innerText()).includes("Last message"));
  const recorded = inputs.first().locator("[data-recorded-input]");
  assert.equal(await recorded.textContent(), first.query);
  assert.equal(await recorded.locator(".record-null").count(), 1);
  assert.equal(await inputs.first().locator(".native-body .record-null").count(),1);
  const flow = await panel.locator("[data-focus-trace]").count();
  console.log(JSON.stringify({ flow }));
  await captureFrame(page,dir+"recent.png");
  await close();
  // Opening the older item must never displace a later selection.
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let held = false;
  const requested = request => request.url().endsWith("/api/snapshot") &&
    request.method() === "POST" && request.postDataJSON()?.inspectMessage === first.message.id;
  const delay = async route => {
    if (!held && requested(route.request())) {
      held = true;
      arrived.resolve();
      await release.promise;
    }
    await route.continue();
  };
  await page.route("**/api/snapshot", delay);
  const received = page.waitForResponse(r => requested(r.request()));
  try {
    await link("earlier").click();
    await Promise.race([arrived.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error("no inspection request")), 5000);
      timer.unref();
    })]);
    await panel.getByRole("status").waitFor();
    assert.equal(await current.count(),0);
    await close();
    await link("latest").click();
    assert.equal(await current.textContent(), changed);
  } finally {
    release.resolve();
  }
  const response = await received;
  await page.unroute("**/api/snapshot", delay);
  assert.equal(response.status(), 200);
  const data = await response.json();
  assert.equal(data.inspection.id, first.message.id);
  assert.deepEqual(data.inspection.messages.map(m => m.id), [first.message.id]);
  assert.equal(data.inspection.contexts[first.delivery.id].query, undefined);
  assert(!data.messages.some(m => m.id === first.message.id));
  await page.waitForFunction(() => document.querySelector("#inspector .inspector-message-body")?.textContent === "Revised after submission");
  await close();
  await page.setViewportSize({width:390,height:844});
  await link("earlier").click();
  await panel.waitFor();
  await captureFrame(page,dir+"open.png");
  await current.waitFor({ timeout: 4000 });
  assert.equal(await current.textContent(), request);
  assert.equal(await current.locator("line").count(), 0);
  assert.equal(flow,0);
  assert.equal(await panel.locator("[data-focus-trace]").count(),0);
  const proof = panel.locator("[data-show-snapshot]");
  assert.equal(await proof.getAttribute("data-show-snapshot"), first.delivery.id);
  await captureFrame(page,dir+"historical.png");
  await proof.click();
  const original=page.locator("#queryPreview");
  await original.waitFor();
  assert.equal(await original.textContent(), first.query);
  assert.equal(await original.locator(".record-null").count(),1);
  await captureFrame(page,dir+"frozen.png");
  await page.keyboard.press("Escape");
  await close();
  await page.setViewportSize({width:1440,height:930});
  await page.click('[data-chat-source="keelbay"]');
  await page.locator("#messages .message-body").filter({hasText:"Reply · latest"}).waitFor();
  assert.equal(await page.locator("#messages").getByText(/Check invoice A17/).count(), 0);
  assert.equal(bus.deliveries.length,before);
  const room = await owner("/api/rooms", { title: "Invoice checks" });
  await owner("/api/rooms/" + room.id + "/members", { participantId: actor });
  const post = await bus.send({
    conversationId: room.id, senderId: actor, source: "agent",
    text: "Inspect this trace", target: { kind: "room", id: room.id },
    idempotencyKey: "inspect-room", notify: false,
  });
  // The session shows both direct and room messages. Its last selected
  // room is the demo, not the room this particular message belongs to.
  await page.locator('#messages [data-message="' + post.message.id + '"]').first().click();
  await panel.locator('[data-focus-trace]').click();
  assert.equal(await page.locator("#traceFilter").inputValue(),post.message.traceId);
  await page.locator('#flowTimeline [data-message="' + post.message.id + '"]').first().waitFor();
  await captureFrame(page,dir+"flow.png");
  assert.equal(bus.deliveries.length,before);
  console.log(JSON.stringify({ zh, exact: true, lateSelection: true, pinnedOutsideChat: true, matchingTrace: true, extraDeliveries: 0 }));
});
