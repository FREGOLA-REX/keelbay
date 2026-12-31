// Paired Chrome, independent HTTP writer and real SQLite. All messages
// and IDs are disposable and belong to this invocation's daemon.
import assert from "node:assert/strict";
import { captureFrame, runBrowser } from "./web-fixture.mjs";
await runBrowser(async ({ page, dir, owner, runtime }) => {
  const roomId = "room_dev";
  const events = [];
  page.on("response", async (r) => {
    if (!r.url().match(/\/api\/(snapshot|conversations\/room_dev\/messages)/) || !r.ok()) return;
    const bytes = await r.body().catch(() => undefined);
    if (!bytes) return;
    const s = JSON.parse(bytes);
    events.push({
      path: new URL(r.url()).pathname,
      method: r.request().method(),
      n: s.messages.length,
      incremental: !!s.base,
      bytes: bytes.length,
    });
  });
  await page.click("[data-view=chat]");
  const message = (n) => "Window test " + String(n).padStart(4, "0");
  const send = (n) =>
    owner("/api/conversations/" + roomId + "/send", {
      text: message(n),
      idempotencyKey: "window_" + n,
      target: { kind: "participant", id: "user" },
    });
  const batch = async (from, to) => {
    for (let i = from; i <= to; i++) await send(i);
  };
  const item = (n) => page.locator('article[data-id="msg_window_' + n + '"]');
  const count = () => page.locator('article[data-id^="msg_window_"]').count();
  const earlier = page.locator('[data-load-older="' + roomId + '"]');
  const settle = () => page.waitForTimeout(420);
  await batch(1, 164);
  await item(164).waitFor();
  await settle();
  assert.equal(await count(), 50);
  await earlier.click();
  await item(65).waitFor();
  assert.equal(await count(), 100);
  await settle();
  // Keep a real selection and focused action while another writer updates
  // the room. Matching text on a replacement node would miss this regression.
  const selected = await item(70).elementHandle();
  const select = () =>
    selected.evaluate((row) => {
      row.querySelector("[data-edit-message]").focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(row.querySelector(".message-body"));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  const selection = () =>
    selected.evaluate((row) => ({
      attached: row.isConnected,
      focus: row.contains(document.activeElement),
      selection: window.getSelection().toString(),
    }));
  await select();
  const stable = { attached: true, focus: true, selection: message(70) };
  assert.deepEqual(await selection(), stable);
  const start = events.length;
  for (let i = 165; i <= 169; i++) {
    await send(i);
    await item(i).waitFor();
  }
  await settle();
  console.log(JSON.stringify({ afterAppend: await selection() }));
  assert.deepEqual(await selection(), stable);
  const grew = await count();
  const original = await item(70).innerText();
  const id = "msg_window_70";
  await owner("/api/messages/" + id + "/revise", { text: "Corrected amount 372.19 CNY" });
  await item(70)
    .getByText(/Corrected amount/)
    .first()
    .waitFor();
  assert.equal((await selection()).attached, false);
  await selected.dispose();
  const beforeNext = await item(70).innerText();
  assert.match(beforeNext, /Corrected amount 372\.19/);
  await send(170);
  await item(170).waitFor();
  await settle();
  const edited = await item(70).innerText();
  const traffic = events.slice(start);
  console.log(JSON.stringify({ grew, original, edited, traffic, rows: await count() }));
  assert.equal(grew, 105, "Loading one page must not silently fetch all history");
  assert.match(edited, /Corrected amount 372\.19/);
  assert(!traffic.some((t) => t.n >= 50), "Refresh must only transfer new and changed messages");
  assert.equal(await count(), 106);
  await page.setViewportSize({ width: 390, height: 844 });
  await settle();
  await item(70).scrollIntoViewIfNeeded();
  await page.screenshot({ path: dir + "revised.png" });
  const anchor = await item(70).evaluate((el) => el.getBoundingClientRect().y);
  // A writer appends while the older-page request is on the wire.
  // These must not shift the text the reader was actually viewing.
  let released = false;
  await page.route("**/api/snapshot", async (route) => {
    if (!released && route.request().postDataJSON()?.earlier === roomId) {
      released = true;
      await batch(171, 177);
    }
    await route.continue();
  });
  await earlier.evaluate((button) => button.click());
  await item(15).waitFor();
  await item(177).waitFor();
  await settle();
  const moved = (await item(70).evaluate((el) => el.getBoundingClientRect().y)) - anchor;
  console.log(JSON.stringify({ moved, rows: await count() }));
  assert(Math.abs(moved) < 3, "Prepending history moved the reader");
  assert(released);
  await page.screenshot({ path: dir + "reading.png" });
  await earlier.click();
  await item(1).waitFor();
  await settle();
  assert.equal(await count(), 177);
  const ids = await page
    .locator('article[data-id^="msg_window_"]')
    .evaluateAll((nodes) => nodes.map((n) => n.dataset.id));
  assert.deepEqual(
    ids,
    Array.from({ length: 177 }, (_, i) => "msg_window_" + (i + 1)),
  );
  await item(1).scrollIntoViewIfNeeded();
  await settle();
  assert.equal(await earlier.count(), 0);
  await page.screenshot({ path: dir + "oldest.png" });
  assert.equal(runtime.bus.messagePage(roomId, 1).messages[0].id, "msg_window_177");
  // Exercise the same history query from the owner's real UI, including
  // pagination and offsets when lowercase expansion changes string length.
  const previous = runtime.bus.deliveries.length;
  const records = [
    "İ".repeat(400) + " A17 银行回单",
    "A170 " + "邻".repeat(360) + " A17 复核原件",
    ...Array.from({ length: 14 }, (_, n) => "A17-" + n + " 其他订单"),
  ];
  for (const [n, text] of records.entries()) {
    await owner("/api/conversations/" + roomId + "/send", {
      text, idempotencyKey: "match-" + n, target: { kind: "participant", id: "user" },
    });
  }
  const searches = [];
  const gate = async (fail = false) => {
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    await page.route("**/api/tools/keelbay_search", async route => {
      started.resolve();
      await resume.promise;
      if (fail) await route.fulfill({ status: 503, json: { error: "stale_request" } });
      else await route.continue();
    }, { times: 1 });
    return { started: started.promise, release: resume.resolve };
  };
  page.on("request", request => {
    if (request.url().endsWith("/keelbay_search")) searches.push(request.postDataJSON().query);
  });
  const initial = await gate();
  await page.click("#openContext");
  await initial.started;
  const form = page.locator("#contextForm");
  const rows = form.locator("#contextResults .context-entry");
  const query = form.locator("[name=query]");
  const partial = form.locator("[name=substring]");
  const submit = async () => {
    await form.locator("button[type=submit]").click();
    await page.locator("#contextBody:not([aria-busy=true])").waitFor();
  };
  // Hold the default listing. A real keystroke must land while results
  // are pending. Collapse rapid submits, not a later, unsubmitted draft.
  const idle = () => page.locator("#contextBody:not([aria-busy])").waitFor();
  try {
    await query.focus();
    await page.keyboard.type("A170");
    assert.equal(await query.inputValue(), "A170");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await page.keyboard.type("x");
    assert.equal(await query.inputValue(), "A17x");
    assert(await form.locator("[data-context=share]").evaluate(el => !!el.closest("[inert]")));
    await captureFrame(page, dir + "pending.png");
  } finally {
    initial.release();
  }
  await idle();
  assert.deepEqual(searches, ["", "A17"]);
  assert.equal(await query.inputValue(), "A17x");
  assert(await query.evaluate(el => el === document.activeElement && el.selectionStart === 4));
  await page.keyboard.press("Backspace");
  const exact = await rows.allInnerTexts();
  assert.equal(exact.length, 2);
  assert(exact[0].includes("A17 复核原件") && exact[1].includes("A17 银行回单"));
  assert.equal(await partial.isChecked(), false);
  // A superseded error cannot erase the active results or draft.
  const delayed = await gate(true);
  await query.fill("A170");
  await page.keyboard.press("Enter");
  await delayed.started;
  try {
    await query.fill("A17");
    await partial.check();
  } finally {
    delayed.release();
  }
  await idle();
  assert.deepEqual(searches, ["", "A17", "A170", "A17"]);
  assert.equal(await page.locator("#contextError").innerText(), "");
  await rows.nth(11).waitFor();
  assert.equal(await rows.count(), 12);
  await form.locator('[data-context="next"]').click();
  await rows.nth(15).waitFor();
  assert.equal(await rows.count(), records.length);
  const dialog = page.locator("#contextView");
  const tab = dialog.locator('[data-tab="history"]');
  for (const [width, height] of [[1360, 850], [390, 844], [320, 680]]) {
    await page.setViewportSize({ width, height });
    await dialog.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const visible = control => control.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    await captureFrame(page, dir + "history-bottom" + width + ".png");
    assert(await visible(tab));
    assert(await visible(dialog.locator("#selectionCount")));
  }
  await dialog.evaluate((el) => { el.scrollTop = 0; });
  await partial.uncheck();
  await rows.nth(2).waitFor({ state: "detached" });
  assert.deepEqual(await rows.allInnerTexts(), exact);
  assert.equal(await form.locator('[data-context="next"]').count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: dir + "history-code.png" });
  // Clearing a draft must not submit a blank query and disable the
  // search input while the user is already typing the next identifier.
  let pendingSearches = 0;
  await page.route("**/api/tools/keelbay_search", async (route) => {
    pendingSearches++;
    await page.waitForTimeout(400);
    await route.continue();
  });
  await query.focus();
  await query.selectText();
  await page.keyboard.press("Backspace");
  await page.keyboard.type("A170", { delay: 30 });
  await page.waitForTimeout(500);
  assert.equal(await query.inputValue(), "A170");
  assert(await query.evaluate((el) => el === document.activeElement));
  assert.equal(pendingSearches, 0);
  await submit();
  assert.equal(await rows.count(), 1);
  assert.equal(pendingSearches, 1);
  assert.equal(runtime.bus.deliveries.length, previous);
  const closing = await gate();
  await query.fill("A17");
  await page.keyboard.press("Enter");
  await closing.started;
  const seen = searches.length;
  try {
    await query.fill("do-not-submit-after-close");
    await page.keyboard.press("Enter");
    await page.click("#closeContext");
  } finally {
    closing.release();
  }
  await page.locator("#contextBody:not([aria-busy])").waitFor({state:"attached"});
  assert.equal(searches.length,seen);
  assert.equal(runtime.bus.deliveries.length,previous);
  console.log(JSON.stringify({ exact: exact.length, fragments: records.length, searches, extraWakes: 0 }));
});
