// Isolate the CLI inventory. Use normal registration, membership, preview,
// delivery and file-inbox publication. No native accounts are needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { captureFrame, runBrowser, zh } from "../web-fixture.mjs";

await runBrowser(async ({ page, runtime, dir }) => {
  const ids = ["aaaaaa01-0303-4000-8000-1111cccccccc", "aaaaaa01-0303-4000-8000-2222cccccccc"];
  const label = "核对 <A&B>";
  const endpoints = [...ids, "other"].map((id, i) => ({
    nativeSessionId: id, suggestedSessionKey: "codex:" + id, provider: "codex",
    displayName: i < 2 ? label : "Another desk", host: "terminal", harness: "cli",
    capabilities: runtime.inbox.capabilities, updatedAt: "2026-12-16T00:30:00Z",
    workdir: "/isolated/账目/同一目录",
  }));
  runtime.refreshDiscovery = async () => endpoints.slice().reverse();
  const buttons = page.locator("#discoverOptions");
  const byIdentity = (pane, id) => pane.getByRole("button", { name: new RegExp(id + "$") });
  const add = zh ? "添加" : "Add";
  await page.locator("#workspaceHome [data-find-sessions]").first().click();
  await byIdentity(buttons, ids[1]).waitFor();
  await page.setViewportSize({ width: 320, height: 760 });
  assert.equal(await buttons.locator(".choice-id").count(), 2);
  assert.equal(await buttons.locator(".member-option").count(), 3);
  assert.equal(await buttons.locator(".member-info b").getByText(label, { exact: true }).count(), 2);
  // Hover backgrounds extend into the dialog padding. Check the actual
  // scroll container, every label and the action bounds at phone width.
  const overflow = await buttons.evaluate(el => {
    const dialog = el.closest("dialog");
    const bounds = dialog.getBoundingClientRect();
    return [dialog, ...el.querySelectorAll("b,small,button")].filter(node => {
      const rect = node.getBoundingClientRect();
      return node.scrollWidth > node.clientWidth + 1 || rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
    }).length;
  });
  assert.equal(overflow, 0);
  await captureFrame(page, dir + "discovery320.png");
  for (const id of ids) {
    const option = byIdentity(buttons, id);
    assert.equal(await option.innerText(), add);
    await option.click();
    await buttons.locator("button:disabled").nth(ids.indexOf(id)).waitFor();
    assert(await option.isDisabled());
  }
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.click("#workspaceHome [data-new-room]");
  await page.fill("#nameInput", "核对工作");
  await page.click("#nameForm button[type=submit]");
  await page.locator("#roomEmpty:not([hidden])").waitFor();
  await page.click("#roomMoreMenu > summary");
  await page.click("#addMember");
  const members = page.locator("#memberOptions");
  const chosen = byIdentity(members, ids[1]);
  const alias = (await chosen.getAttribute("aria-label")).match(/@([\w-]+)/)[1];
  const sidebar = page.locator(".session-row").filter({ hasText: "@" + alias });
  assert.equal(await sidebar.count(), 1);
  await captureFrame(page, dir + "membership.png");
  await chosen.click();
  await members.locator("button:disabled").waitFor();
  await page.keyboard.press("Escape");
  await page.click("[data-view=chat]");
  const picker = page.locator("#sendTarget");
  const option = picker.locator("option").filter({ hasText: "@" + alias });
  await picker.selectOption({ label: await option.innerText() });
  await page.fill("#messageInput", "只核对目标账目");
  await page.click("#previewQuery");
  await page.locator("#queryDialog[open]").getByText("@" + alias, { exact: false }).first().waitFor();
  assert.equal(runtime.bus.deliveries.length, 0);
  await page.keyboard.press("Escape");
  await page.click("#sendButton");
  await page.locator("#messages .rcpt").filter({ hasText: "@" + alias }).waitFor();
  assert.equal(runtime.bus.deliveries.length, 1);
  const [delivery] = runtime.bus.deliveries;
  const recipient = runtime.bus.sessions.get(delivery.recipientSessionId);
  assert.equal(recipient.nativeIdentity, ids[1]);
  assert.equal(recipient.alias, alias);
  const proofs = runtime.bus.receiptsForDelivery(delivery.id).filter(r => r.proofLevel === "written");
  assert.equal(proofs.length, 1);
  assert(readFileSync(proofs[0].nativeMessageId, "utf8").includes("只核对目标账目"));
  await captureFrame(page, dir + "receipt.png");
  console.log(JSON.stringify({ overflow, alias, selected: ids[1], delivered: recipient.nativeIdentity, attempts: delivery.attemptCount }));
}, { seedDemo: false });
