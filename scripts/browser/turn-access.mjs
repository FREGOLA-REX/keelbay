// An isolated ACP peer connects the real MCP bridge and records the
// delivered prompt. No native accounts or existing conversations are used.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NativeTurnAdapter, antigravityCli, antigravityDialect } from "@keelbay/adapters";
import { seedHome } from "../../packages/adapters/src/native/fixtures/antigravity-session.ts";
import { runBrowser, captureFrame, zh } from "../web-fixture.mjs";
const cli = fileURLToPath(new URL("../../packages/adapters/src/native/fixtures/fake-agy.mjs", import.meta.url));
const log = (data) => console.log(JSON.stringify(data));
let workdir, folder;
function native(home, onTurnEnd, mcp) {
  folder = join(home, "antigravity-cli");
  workdir = join(home, "audit");
  mkdirSync(workdir);
  seedHome(folder, "audit", { workdir });
  process.env.FAKE_AGY_HOME = folder;
  process.env.FAKE_AGY_ATTACH = "1";
  process.env.FAKE_AGY_MODE = "ok";
  return [
    new NativeTurnAdapter({
      id: "antigravity-native",
      cli: { ...antigravityCli, binary: async () => cli },
      dialect: antigravityDialect(folder),
      recentWriteMs: 0,
      onTurnEnd,
      mcp,
    }),
  ];
}
await runBrowser(
  async ({ page, dir, owner, runtime }) => {
    const { id } = await owner("/api/sessions", {
      provider: "antigravity",
      host: "terminal",
      adapterId: "antigravity-native",
      nativeIdentity: "audit",
      workdir,
      alias: "audit",
      displayName: "Audit",
    });
    const room = "room_dev";
    const member = [...runtime.bus.participants.values()].find((p) => p.sessionId === id);
    await owner("/api/rooms/" + room + "/members", { participantId: member.id });
    await owner("/api/sessions/" + id + "/native-access", { epoch: 1, revision: 0, enabled: true });
    const target = page.locator("#sendTarget"),
      message = page.locator("#messageInput"),
      wake = page.locator("#wakePreview");
    const files = page.locator("#fileInput");
    const details = page.locator("#queryDescription");
    const picker = page.locator("#queryRecipient");
    const preview = async () => {
      await page.click("#previewQuery");
      await page.locator("#queryDialog").waitFor();
    };
    const close = () => page.locator("#queryDialog .dialog-close").click();
    await page.click('[data-view="chat"]');
    await target.selectOption(id);
    await message.fill("请核对到账金额，标明币种。");
    await page.waitForFunction(
      () =>
        !document.getElementById("wakePreview").textContent.includes("Read-only") &&
        !document.getElementById("wakePreview").textContent.includes("只读"),
    );
    const plain = await wake.innerText();
    const short = zh ? "仅文字回复" : "Text replies only";
    const blocked = zh ? "无法打开此附件" : "Cannot open this attachment";
    const access = zh ? "获准的工作原件" : "Authorized work inputs";
    assert(plain.includes(short));
    await preview();
    const description = await details.innerText();
    await close();
    await files.setInputFiles({ name: "12月.csv", mimeType: "text/csv", buffer: Buffer.from("订单,金额\nA17,109.00") });
    await page.locator("#attachmentPreview").waitFor();
    const attached = await wake.innerText();
    await preview();
    const caption = await details.innerText();
    await captureFrame(page, dir + "preview.png");
    await close();
    log({ plain, description, attached, caption });
    assert(description.includes(access) && caption.includes(access));
    assert(attached.includes(blocked) && caption.includes("12月.csv"));
    await target.selectOption("room");
    await message.fill("@builder @audit 请核对到账金额，标明币种。");
    const mixed = await wake.innerText();
    log({ mixed });
    await preview();
    await picker.selectOption(id);
    await page
      .locator("#queryTitle")
      .getByText(/@audit/)
      .waitFor();
    log({ selected: await details.innerText() });
    assert((await details.innerText()).includes(access));
    assert((await wake.locator(".wake-name").filter({ hasText: "@audit" }).innerText()).includes(blocked));
    await picker.selectOption("s_builder");
    await page
      .locator("#queryTitle")
      .getByText(/@builder/)
      .waitFor();
    log({ other: await details.innerText() });
    assert(!(await details.innerText()).includes(access));
    assert.equal(await wake.locator(".wake-name").filter({ hasText: "@builder" }).innerText(), "@builder");
    await close();
    for (const width of [320, 390, 1360]) {
      await page.setViewportSize({ width, height: width === 320 ? 710 : 860 });
      await captureFrame(page, dir + "mixed" + width + ".png");
      const layout = await wake.evaluate((el) => ({
        clip: el.scrollWidth - el.clientWidth,
        height: el.scrollHeight - el.clientHeight,
        buttons: document.querySelector("#sendButton").getBoundingClientRect().bottom,
      }));
      log({ width, layout });
      assert.equal(layout.clip, 0);
      assert.equal(layout.height, 0);
      assert(layout.buttons <= page.viewportSize().height);
    }
    assert.equal(runtime.bus.deliveries.length, 0);
    assert.equal(runtime.bus.artifacts.size, 0);
    assert(!existsSync(join(folder, "events")));
    const sent = page.waitForResponse((r) => r.url().endsWith("/send") && r.request().method() === "POST");
    await page.click("#sendButton");
    const response = await sent;
    assert.ok(response.ok());
    const { deliveries } = await response.json();
    log({ delivered: deliveries.map((d) => [d.recipientSessionId, d.state, d.reason]) });
    for (let k = 0; k < 150 && runtime.native[0].isRunning(id); k++) await sleep(100);
    const events = readFileSync(join(folder, "events"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(events.filter((e) => e.event === "prompt").length, 1);
    assert.equal(deliveries.length, 2);
    assert(deliveries.every((d) => d.state === "submitted"));
    const prompt = events.find((e) => e.event === "prompt").text;
    const names = events.find((e) => e.event === "catalog").names;
    log({ prompt: prompt.split("\n").filter((l) => /file access|artifactId|receipts only/i.test(l)), names });
    const other = deliveries.find((d) => d.recipientSessionId === "s_builder");
    log({
      inbox: runtime.bus.contextSnapshots
        .get(other.id)
        ?.query.split("\n")
        .filter((l) => /artifact_get|artifactId/i.test(l)),
    });
    const restricted = deliveries.find((d) => d.recipientSessionId === id);
    const frozen = runtime.bus.contextSnapshots.get(restricted.id);
    assert.equal(frozen.inlineOnly, true);
    assert.equal(frozen.query, prompt);
    assert(prompt.includes("Receipts only. File access is unavailable in this turn."));
    assert(!prompt.includes("109.00") && !prompt.includes("keelbay_artifact_get"));
    assert(names.includes("keelbay_work_open"));
    assert(!names.includes("keelbay_artifact_put") && !names.includes("keelbay_artifact_get"));
    const regular = runtime.bus.contextSnapshots.get(other.id);
    assert.equal(regular.inlineOnly, undefined);
    assert(regular.query.includes("keelbay_artifact_get"));
    assert.equal(runtime.bus.artifacts.size, 1);
    const [stored] = runtime.bus.artifacts.values();
    assert(prompt.includes(stored.id) && regular.query.includes(stored.id));

    await page.locator('#inspector [data-inspect-session="' + id + '"]').click();
    await page.locator("#inspector").getByText(access, { exact: false }).waitFor();
    const limits = page.locator("#inspector .native-usage");
    const trigger = limits.getByRole("button");
    assert(!existsSync(join(folder, "checks")));
    process.env.FAKE_AGY_USAGE = "fail";
    await trigger.press("Enter");
    await limits.getByRole("status").filter({ hasText: /额度查询失败|Could not check limits/ }).waitFor();
    assert(!(await limits.innerText()).includes("private-account"));
    delete process.env.FAKE_AGY_USAGE;
    await trigger.press("Enter");
    await limits.getByRole("status").filter({ hasText: /当前 CLI 账号|Current CLI account/ }).waitFor();
    const summary = await limits.innerText();
    assert(summary.includes("0%") && !summary.includes("private-account"));
    assert.equal(readFileSync(join(folder, "checks"), "utf8").trim().split("\n").length, 2);
    assert.equal(readFileSync(join(folder, "events"), "utf8").trim().split("\n").map(JSON.parse)
      .filter(e => e.event === "prompt").length, 1);
    log({ summary });
    await captureFrame(page, dir + "inspector.png");
    await owner("/api/sessions/" + id + "/native-access", { epoch: 1, revision: 1, enabled: false });
    await page.locator('#inspector [data-native-access][aria-checked="false"]').waitFor();
    assert.equal(await page.locator("#inspector").getByText(access, { exact: false }).count(), 0);
    assert.equal(await limits.count(), 0);
    await page.locator(".receipt-row").first().click();
    const show = async (d) => {
      await page.locator('[data-show-snapshot="' + d.id + '"]').click();
      await page.locator("#queryDialog[open]").waitFor();
      assert.equal(await page.locator("#queryPreview").textContent(), runtime.bus.contextSnapshots.get(d.id).query);
      return (await details.innerText()).includes(access);
    };
    assert(await show(restricted));
    await captureFrame(page, dir + "frozen.png");
    await close();
    assert.equal(await show(other), false);
    await close();
    assert.equal(runtime.bus.deliveries.length, 2);
    log({ revoked: true, historical: true, extra: 0 });
  },
  { native },
);
