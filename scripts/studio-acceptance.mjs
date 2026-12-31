// Run after building the Web app. Pair a real browser with two disposable daemons.
import assert from "node:assert/strict";
import { runBrowser, captureFrame } from "./web-fixture.mjs";
const widths = [
  [1440, 900],
  [1280, 760],
  [1024, 768],
  [768, 918],
  [390, 844],
  [320, 680],
];
async function capture(page, dir, name) {
  await page.waitForTimeout(220);
  const layout = await page.evaluate(() => {
    const visible = (el) => el.getBoundingClientRect().width > 0;
    const overflow = [
      ...document.querySelectorAll(
        ".topbar,.workspace-scroll,.composer-target,#workspaceHome,.flow-toolbar,.room-footer,.home-hero,dialog[open]",
      ),
    ]
      .filter((el) => visible(el) && el.scrollWidth > el.clientWidth + 2)
      .map((el) => [el.id || el.className, el.clientWidth, el.scrollWidth]);
    const offscreen = [...document.querySelectorAll("button,select,input,textarea")]
      .filter((el) => visible(el) && !el.closest("[inert]") && el.getBoundingClientRect().right > innerWidth + 2)
      .map((el) => el.id || el.textContent.slice(0, 28));
    return { overflow, offscreen, focus: document.activeElement.id };
  });
  await page.screenshot({ path: dir + name + ".png" });
  console.log(name, JSON.stringify(layout));
  assert.deepEqual(layout.overflow, []);
  assert.deepEqual(layout.offscreen, []);
}
await runBrowser(async ({ page, dir, owner, tool, call, click, runtime }) => {
  const shots = (name) => capture(page, dir, name);
  if (process.argv.includes("--dark")) await checkAppearance(page, dir, runtime);
  const request = "Check the refund contract for legacy clients";
  const amount = "人民币 279.46 元（27,946 分）";
  const wording = `尚有 **${amount}**未退到账。`;
  const answer =
    "## Compatibility review\n\nKeep v1 in **integer cents**. The new API returns yuan with two decimal places.\n\n| Version | Input | Output |\n| --- | --- | --- |\n| v1 | 7300 | 7300 |\n| v2 | 7300 | 73.00 |\n\nRounding for partial refunds still needs a decision.\n\n" + wording;
  const work = await tool("work_start", {
    roomId: "room_dev",
    assignee: "s_builder",
    objective: request,
    requiredItems: ["result"],
    effect: "local",
    idempotencyKey: "check-contract",
  });
  const { workId, attemptId } = work;
  await call("s_builder", "work_submit", {
    workId,
    attemptId,
    idempotencyKey: "deliver",
    items: [{ name: "result", text: answer }],
  });
  const second = await owner("/api/rooms", { title: "Operations" });
  const privateProject = await tool("project_set", { title: "Operations", sources: [second.id, "s_builder"] });
  const payments = await tool("project_set", { title: "Payments", sources: ["room_dev", "s_lead", "s_builder"] });
  const send = (text) => owner("/api/conversations/room_dev/send", { text });
  await send("We need to keep the old API working until mobile clients update.");
  const deliverCount = runtime.bus.deliveries.length;
  const home = page.locator("#workspaceHome");
  await page.click("#workspaceButton");
  await home.locator(".home-task").first().waitFor();
  await shots("workspace");
  const chooseProject = (p) => home.locator('[data-project="' + p.id + '"]').click();
  await chooseProject(privateProject);
  await home.locator(".home-back").waitFor();
  assert(!(await home.innerText()).includes(request));
  assert(!(await home.innerText()).includes("Keelbay Studio"));
  await home.locator(".home-back").click();
  await chooseProject(payments);
  await home.locator(".home-task").first().waitFor();
  assert((await home.innerText()).includes(request));
  await shots("project");
  await home.locator("[data-context-tab=history]").click();
  assert.equal(await page.locator("#contextForm [name=project]").inputValue(), payments.id);
  await page.click("#closeContext");
  // contract-check: Workspace home tasks & Chat `Open work` route into the single Delivery workbench (retiring duplicate modal).
  const decision = page.locator("#deliveryInlineWork");
  await home.locator(".home-task").click();
  await decision.locator(".prose table").waitFor();
  assert.equal(await page.locator("#workDialog[open]").count(), 0);
  assert.deepEqual(await decision.locator(".prose strong").allTextContents(), ["integer cents", amount]);
  assert.deepEqual(await decision.locator(".prose td").allTextContents(), [
    "v1",
    "7300",
    "7300",
    "v2",
    "7300",
    "73.00",
  ]);
  assert.equal(await decision.locator(".output-source pre").textContent(), answer);
  await shots("result");
  await page.click("#dlvReturnBtn");
  await home.locator(".home-back").waitFor();
  await home.locator(".home-back").click();
  for (const [width, height] of widths) {
    await page.setViewportSize({ width, height });
    await shots("overview" + width);
    await home.locator("[data-room=room_dev]").click();
    await shots("room" + width);
    const tabs = page.locator("[data-view=room]");
    await tabs.focus();
    await page.keyboard.press("ArrowRight");
    await page.locator("#chatView").waitFor();
    await shots("chat" + width);
    assert.equal(await page.locator(".assigned-work").count(), 1);
    assert.equal(await page.locator(".assigned-work .original-copy").count(), 1);
    assert(!(await page.locator("#messages").innerText()).includes("keelbay_work_submit"));
    await page.locator(".assigned-work [data-show-work]").click();
    await decision.locator(".prose table").waitFor();
    assert.equal(await page.locator("#workDialog[open]").count(), 0);
    await decision.locator(".output-content").scrollIntoViewIfNeeded();
    await shots("result" + width);
    const reading = await decision.evaluate((host) => {
      const scroll = document.querySelector(".workspace-scroll") ?? document.documentElement;
      const panel = scroll.getBoundingClientRect();
      const content = host.querySelector(".output-content");
      const box = content.getBoundingClientRect();
      const visible = Math.min(panel.bottom, box.bottom) - Math.max(panel.top, box.top);
      const first = document.elementFromPoint(box.left + 10, Math.max(panel.top + 4, box.top + 10));
      return { visible: Math.round(visible), firstLine: content.contains(first), overflow: host.scrollWidth - host.clientWidth };
    });
    assert(reading.overflow <= 1, "Delivery work content overflowed at " + width + ": " + reading.overflow);
    assert(reading.firstLine && reading.visible >= 100, "Review content hidden at " + width + ": " + JSON.stringify(reading));
    console.log(JSON.stringify({ reviewWidth: width, visible: reading.visible }));
    await decision.locator('[data-work="accept"]').scrollIntoViewIfNeeded();
    const acceptVisible = await decision.locator('[data-work="accept"]').evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return (
        rect.top >= 0 &&
        rect.bottom <= window.innerHeight &&
        button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
      );
    });
    assert(acceptVisible, "Acceptance action clipped or obscured at " + width);
    await page.click("[data-view=flow]");
    await shots("flow" + width);
    if (width <= 900) {
      await page.click("#navToggle");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => document.activeElement.id), "navToggle");
      assert(await page.locator("#sidebar").evaluate((e) => e.inert));
      await page.click("#navToggle");
    }
    await page.click("#workspaceButton");
    await home.locator(".home-task").first().waitFor();
  }
  assert.equal(runtime.bus.deliveries.length, deliverCount);
  await page.setViewportSize({ width: 1280, height: 820 });
  await home.locator(".home-task").click();
  await decision.locator(".prose table").waitFor();
  await decision.locator('[data-work="accept"]').click();
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-work-field") === "note");
  assert(!(await tool("work_get", { workId })).accepted);
  await decision.locator('[data-work-field="note"]').fill("Checked v1 cents and v2 yuan, rounding still needs owner approval.");
  await decision.locator('[data-work="accept"]').click();
  await decision.getByText(/Accepted · Checked/).waitFor();
  await page.click("#dlvReturnBtn");
  await home.locator("h2").filter({ hasText: "Previous work" }).waitFor();
  assert.equal(await home.getByText("Needs you", { exact: true }).count(), 0);
  assert((await tool("work_get", { workId })).accepted);
  await home.locator("[data-room=room_dev]").click();
  await page.click("[data-view=chat]");
  const external = [];
  await page.route("**://example.invalid/**", (route) => {
    external.push(route.request().url());
    return route.abort();
  });
  const danger =
    '## Notes\n\n- **Approved** by @builder\n- `@lead` is an example\n\n![remote image](https://example.invalid/pixel)\n\n<img src="https://example.invalid/raw" onerror="window.unwanted=1"><button data-show-work="spoof">Open</button>\n\n[unsafe](javascript:alert(1))';
  await send(danger);
  const msg = page.locator(".message-body .prose").last();
  await msg.locator("h2").waitFor();
  assert.equal(await msg.locator(".mention-chip").count(), 1);
  assert.equal(await msg.locator("img,script,iframe,a,[data-show-work]").count(), 0);
  assert.equal(await msg.locator("code").innerText(), "@lead");
  assert(!(await page.evaluate(() => window.unwanted)));
  await shots("formatted-chat");
  assert.deepEqual(external, []);
  const literal = "**示例（原文）**";
  const markdown = wording + "\n\n`" + literal + "`";
  await page.setInputFiles("#fileInput", {
    name: "statement.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(markdown),
  });
  await page.fill("#messageInput", markdown);
  await page.click("#sendButton");
  const statement = page.locator("#messages article.message").filter({ hasText: "statement.md" });
  const verify = async (where) => {
    await where.locator("strong").waitFor();
    assert.equal(await where.locator("strong").textContent(), amount);
    assert.equal(await where.locator("code").textContent(), literal);
  };
  await verify(statement.locator(".prose"));
  await statement.locator("[data-artifact]").click();
  await verify(page.locator("#inspectorReaderPane #readerBody .md-doc"));
  await page.screenshot({ path: dir + "cjk-file.png", animations: "disabled" });
  await page.locator("#inspectorReaderPane .reader-tab-close").first().click();
  await page.locator("#inspectorReaderPane .reader-empty").waitFor({ state: "visible" });
  await page.screenshot({ path: dir + "cjk-chat.png", animations: "disabled" });
  console.log(JSON.stringify({ rendered: ["chat", "work", "file"], amount, literal }));
  // A chat claim is independent of the native approval observation.
  await runtime.bus.send({
    senderId: "p_lead", conversationId: "room_dev", target: {kind:"participant",id:"user"},
    source: "agent", text: "The team approved the request", turnRunId:"fixture", approvalBlocked:"plan",
    idempotencyKey:"approval-warning",
  });
  const warning = page.locator(".approval-notice");
  await warning.waitFor();
  assert.match(await warning.innerText(), /blocked a plan request/);
  assert.match(await warning.locator("..").innerText(), /team approved/);
  await shots("approval-warning");
  assert.equal((await tool("work_list", {})).length, 1);
  console.log(
    JSON.stringify({ workId, reviewed: true, projectExcludedUnlinkedRoom: true, external, decisionCount: 1 }),
  );
});
await runBrowser(
  async ({ page, dir, runtime }) => {
    const home = page.locator("#workspaceHome");
    await home.getByText("Find local sessions").waitFor();
    await capture(page, dir, "empty");
    await page.setViewportSize({ width: 320, height: 680 });
    await capture(page, dir, "empty320");
    await home.locator("[data-new-room]").click();
    await page.fill("#nameInput", "First room");
    await page.locator("#nameForm button[type=submit]").click();
    await page
      .locator("#viewTitle")
      .getByText("First room")
      .or(page.locator("#roomEmpty:not([hidden])"))
      .first()
      .waitFor();
    assert.equal(await page.locator("#viewTitle").textContent(), "First room");
    assert.equal(runtime.bus.deliveries.length, 0);
    await capture(page, dir, "empty-room320");
  },
  { seedDemo: false },
);

// System changes must not replace a composer, mutate the daemon or take
// focus. Explicit choices are browser-local and survive a paired reload.
async function checkAppearance(page, dir, runtime) {
  const deliveries = runtime.bus.deliveries.length;
  const button = page.locator("#sidebar [data-appearance]");
  const dialog = page.locator("#appearanceDialog");
  const theme = async value => {
    await page.waitForFunction(v => document.documentElement.dataset.theme === v, value);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), value);
  };
  const system = async colorScheme => {
    await page.emulateMedia({ colorScheme });
    await theme(colorScheme);
  };
  const choose = async value => {
    await dialog.locator(`[value="${value}"]`).check();
    assert.equal(await dialog.locator("input:checked").getAttribute("value"), value);
    await dialog.getByRole("button", { name: "Done" }).click();
  };
  await theme("dark");
  await button.click();
  await captureFrame(page, dir + "appearance-dark.png");
  await page.keyboard.press("ArrowRight");
  await theme("light");
  await page.keyboard.press("Escape");
  assert(await button.evaluate(b => document.activeElement === b));
  await page.reload();
  await button.waitFor();
  await theme("light");
  const other = await page.context().newPage();
  await other.emulateMedia({ colorScheme: "light" });
  try {
    await other.goto(page.url());
    await other.locator("#viewTitle").waitFor();
    await button.click();
    await choose("dark");
    await page.emulateMedia({ colorScheme: "light" });
    await theme("dark");
    await other.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  } finally {
    await other.close();
  }
  await page.setViewportSize({ width: 320, height: 680 });
  await page.click("#navToggle");
  await button.click();
  await captureFrame(page, dir + "appearance320.png");
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await choose("system");
  await theme("light");
  await page.keyboard.press("Escape");
  await page.click("[data-view=chat]");
  const composer = page.locator("#messageInput");
  const text = "请核对 A17 / 279.46 元";
  await composer.fill(text);
  await composer.evaluate(el => el.setSelectionRange(4, 7));
  await system("dark");
  assert.deepEqual(await composer.evaluate(el => [el.value, el.selectionStart, el.selectionEnd, el === document.activeElement]),
    [text, 4, 7, true]);
  await composer.fill("");
  await page.setViewportSize({ width: 1440, height: 930 });
  await page.click("[data-view=room]");
  assert.equal(runtime.bus.deliveries.length, deliveries);
  console.log(JSON.stringify({ system: "dark", reloaded: "light", mobile: true, draft: true, extraDeliveries: 0 }));
}
