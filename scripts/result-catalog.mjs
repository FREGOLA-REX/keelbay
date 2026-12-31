// Owner UI and independent MCP reader. Run against a built Web app with Playwright.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { storeArtifact } from "../packages/daemon/src/artifacts.ts";
import { connectSession } from "./stdio-session.mjs";
import { captureFrame, delayToolResponse, runBrowser, zh } from "./web-fixture.mjs";

const log = (d) => console.log(JSON.stringify(d));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
await runBrowser(async ({ page, dir, base, runtime, owner, tool, call }) => {
  const source = "room_dev",
    builder = "s_builder",
    reader = "s_reviewer",
    lead = "s_lead";
  const roomId = (await owner("/api/rooms", { title: "Release review" })).id;
  for (const participantId of ["p_reviewer", "p_lead"])
    await owner("/api/rooms/" + roomId + "/members", { participantId });
  await owner("/api/access/work", { expectedRevision: runtime.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: false, accept: false });
  const project = await tool("project_set", { title: "Billing", sources: [roomId] });
  const sessionOnly = await tool("project_set", { title: "Personal", sources: [reader] });
  const clients = [];
  try {
    const { client, names } = await connectSession(clients, lead, runtime, base);
    assert(names.includes("keelbay_work_releases") && !names.includes("keelbay_work_results"));
    const openTool = (await client.listTools()).tools.find((t) => t.name === "keelbay_work_open");
    assert(openTool && !openTool.inputSchema.properties.releaseId);
    const material = "余额核对通过。此处为字面内容 <b>Check-421</b>。";
    const bytes = Buffer.from("Ledger verified · 账单\n".repeat(5500) + "END-2987");
    const file = storeArtifact(runtime, {
      content: bytes,
      name: "ledger-v3.txt",
      mime: "text/plain",
      sender: runtime.bus.sessions.get(builder),
      conversationId: source,
    });
    async function prepare(objective, value, destination = roomId) {
      const { workId, attemptId } = await tool("work_start", {
        roomId: source,
        objective,
        effect: "local",
        assignee: builder,
        requiredItems: ["summary", "notes"],
        idempotencyKey: randomUUID(),
      });
      await call(builder, "work_submit", {
        workId,
        attemptId,
        items: [
          { name: "summary", ...value },
          { name: "notes", text: "other item INTERNAL-881" },
        ],
        idempotencyKey: randomUUID(),
      });
      const item = (await tool("work_get", { workId })).steps[0].attempt.items[0];
      if (item.file) {
        let offset = 0;
        while (offset !== null)
          offset = (await tool("work_open", { workId, attemptId, ref: item.ref, offset })).nextOffset;
      }
      await tool("work_accept", {
        workId,
        attemptIds: [attemptId],
        expectedRevision: 1,
        note: "owner only SIGN-471",
        idempotencyKey: randomUUID(),
      });
      const acceptanceId = (await tool("work_get", { workId })).accepted.id;
      const selection = {
        roomId: destination,
        workId,
        acceptanceId,
        ref: item.ref,
        readers: [reader, lead],
        supportPrevious: true,
      };
      const preview = (await tool("work_publish_preview", selection)).preview;
      const { releaseId } = await tool("work_publish", { ...selection, preview, idempotencyKey: randomUUID() });
      return { workId, attemptId, releaseId, ref: item.ref };
    }
    const other = await prepare("Outside this project", { text: "UNRELATED-990" }, source);
    const old = await prepare("March settlement · 复核", { text: material });
    await tool("work_revise", {
      workId: old.workId,
      expectedRevision: 1,
      objective: "April settlement · private revision",
      step: { id: "s1", assignee: builder, title: "Recheck", produces: ["summary"], effect: "local" },
      idempotencyKey: randomUUID(),
    });
    const binary = await prepare("March records · 凭证", { kind: "file", artifactId: file.id, text: "Ledger export" });
    const before = runtime.bus.deliveries.length;
    const reads = (work) => runtime.store.reads.forWork(work.workId).filter((row) => row.actor === "user");
    const baseline = reads(old).length,
      fileReads = reads(binary).length;
    const endpoint = "**/api/tools/keelbay_work_open";
    const requested = [],
      downloads = [];
    page.on("download", (d) => downloads.push(d.suggestedFilename()));
    page.on("request", (req) => {
      if (/keelbay_work_(get|open)$/.test(req.url())) requested.push(req.postDataJSON());
    });
    const agentList = await client.callTool({ name: "keelbay_work_releases", arguments: { roomId } });
    assert(!agentList.isError);
    const listing = agentList.content[0].text;
    assert(listing.includes(binary.releaseId) && listing.includes(old.releaseId));
    const bindings = new Map(JSON.parse(listing).map(row => [row.releaseId, row.binding]));
    assert.deepEqual(bindings.get(old.releaseId), { releaseId: old.releaseId, requireCurrent: false });
    assert.deepEqual(bindings.get(binary.releaseId), { releaseId: binary.releaseId, requireCurrent: true });
    // Stale current-only input and a missing share must give the same recovery
    // instructions. Never implicitly substitute the historical version.
    const rejected = async releaseId => {
      const response = await client.callTool({ name: "keelbay_work_start", arguments: {
        roomId, objective: "Check current settlement", effect: "local", assignee: "@reviewer",
        requiredItems: ["net"], inputs: [{ releaseId }], idempotencyKey: randomUUID(),
      } });
      assert(response.isError);
      return response.content[0].text;
    };
    const reason = await rejected(old.releaseId);
    assert.match(reason, /release_unavailable[\s\S]*keelbay_work_releases[\s\S]*binding/);
    assert.equal(reason, await rejected("release:" + randomUUID()));
    assert.equal(runtime.bus.deliveries.length, before);
    assert.deepEqual(await tool("work_list", { roomId }), []);
    for (const marker of [old.workId, other.releaseId, "March", "April", "Check-421", "INTERNAL-881", "ledger-v3.txt"])
      assert(!listing.includes(marker));
    const root = page.locator("#resultCatalog"),
      cards = root.locator(".result-card");
    const open = async () => {
      await page.click("[data-shared-results]");
      await page.locator("#resultNotice").filter({ hasNotText: zh ? "正在核对权限" : "Checking" }).waitFor();
    };
    const close = () => page.click("#closeResults");
    const projectPage = async (p) => {
      await page.click("#workspaceButton");
      await page.locator('[data-project="' + p.id + '"]').click();
      await page.locator("#workspaceHome h1").filter({ hasText: p.title }).waitFor();
      await open();
    };
    const capture = async (name, width) => {
      await page.setViewportSize({ width, height: width <= 390 ? 844 : 940 });
      await root.evaluate((el) => (el.scrollTop = 0));
      const overflow = await root.evaluate((el) =>
        Math.max(
          0,
          ...[el, ...el.querySelectorAll(".result-card,form,.result-toolbar,pre")].map(
            (e) => e.scrollWidth - e.clientWidth,
          ),
        ),
      );
      assert.equal(overflow, 0);
      assert(await page.locator("#refreshResults").evaluate((el) => el.getBoundingClientRect().height < 32));
      await captureFrame(page, dir + name + "-" + width + ".png");
      log({ name, width, overflow });
    };
    await projectPage(sessionOnly);
    await root.getByText(zh ? "暂未共享成果" : "No results shared yet").waitFor();
    await close();
    await projectPage(project);
    await root.getByText(zh ? "2 份共享成果" : "2 shares", { exact: false }).waitFor();
    assert.equal(await cards.count(), 2);
    assert(!/INTERNAL-881|SIGN-471|UNRELATED-990|Check-421|April|Outside this project/.test(await root.innerText()));
    for (const width of [1360, 390, 320]) await capture("project", width);
    const query = page.locator("#resultSearch input");
    await query.fill("复核 Release");
    await query.press("Enter");
    await root.getByText(zh ? "1 份共享成果" : "1 share", { exact: false }).waitFor();
    assert.equal(await cards.count(), 1);
    assert.equal(reads(old).length, baseline);
    assert.equal(requested.length, 0);
    const first = cards.first();
    await first.locator("summary").filter({ hasText: zh ? "访问历史" : "Access history" }).click();
    await first.getByText(zh ? /个有记录的连接/ : /recorded connection/).waitFor();
    assert.equal(reads(old).length, baseline);
    await first.getByText(zh ? "查看原件" : "View original").click();
    await first.locator("pre").waitFor();
    assert.equal(await first.locator("pre").textContent(), material);
    assert.equal(await first.locator("pre b").count(), 0);
    assert.equal(reads(old).length, baseline + 1);
    assert.equal(reads(old).at(-1).ref, old.ref);
    assert.equal(requested[0].releaseId, old.releaseId);
    await capture("original", 390);
    await first.getByText(zh ? "收起原件" : "Hide original").click();
    // Exercise both orderings: a stale click before the next SSE snapshot,
    // then automatic invalidation of the same closed card without a refresh.
    let snapshotGate;
    await page.route("**/api/snapshot", async route => {
      await snapshotGate;
      await route.continue();
    });
    const holdSnapshot = () => {
      let resume;
      snapshotGate = new Promise(resolve => { resume = resolve; });
      return resume;
    };
    const updateOld = holdSnapshot();
    await tool("work_withdraw", { releaseId: old.releaseId });
    await first.getByText(zh ? "查看原件" : "View original").click();
    await first.getByText(zh ? /无法核验此版本/ : /could not be verified/).waitFor();
    assert.equal(reads(old).length, baseline + 1);
    assert(!(await root.innerText()).includes("Check-421"));
    await updateOld();
    await first.waitFor({ state: "detached" });
    assert.equal(await root.locator("[data-original]").count(), 0);
    assert.equal(reads(old).length, baseline + 1);
    await page.click("#refreshResults");
    await first.getByText(zh ? "已停止" : "Stopped", { exact: true }).waitFor();
    assert.equal(await first.locator("[data-original]").count(), 0);
    await query.fill("");
    await page.locator("#resultSearch select").selectOption("current");
    await root.getByText("ledger-v3.txt").waitFor();
    const download = first.getByText(zh ? "下载原件" : "Download original");
    const [saved] = await Promise.all([page.waitForEvent("download"), download.click()]);
    assert.equal(saved.suggestedFilename(), "ledger-v3.txt");
    assert.deepEqual(readFileSync(await saved.path()), bytes);
    const pages = reads(binary).slice(fileReads);
    assert(
      pages.length > 1 &&
        pages.at(-1).end === bytes.length &&
        pages.every((p) => p.ref === binary.ref && p.hash === sha(bytes)),
    );
    const updateBinary = holdSnapshot();
    let withdrawn = false;
    await page.route(endpoint, async (route) => {
      if (route.request().postDataJSON().offset > 0 && !withdrawn) {
        await tool("work_withdraw", { releaseId: binary.releaseId });
        withdrawn = true;
      }
      await route.continue();
    });
    await download.click();
    await first.getByText(zh ? /无法核验此版本/ : /could not be verified/).waitFor();
    assert(withdrawn);
    assert.equal(reads(binary).length, fileReads + pages.length + 1);
    assert.deepEqual(downloads, ["ledger-v3.txt"]);
    assert(!requested.some((o) => !o.releaseId));
    await updateBinary();
    await first.waitFor({ state: "detached" });
    await page.unroute(endpoint);
    await page.locator("#resultSearch select").selectOption("withdrawn");
    await root.getByText(zh ? "2 份共享成果" : "2 shares", { exact: false }).waitFor();
    await first.getByText(zh ? "打开来源工作" : "Open source work").click();
    await page.locator("#resultCatalog").waitFor({ state: "hidden" });
    await page.locator("#deliveryView #deliveryAuditPanel").getByText(/March/).first().waitFor();
    await page.click("#dlvReturnBtn");
    await page.locator("#workspaceHome:not([hidden])").waitFor();
    await open();
    await page.locator("#resultSearch select").selectOption("withdrawn");
    await root.getByText(zh ? "2 份共享成果" : "2 shares", { exact: false }).waitFor();
    await close();
    await page.setViewportSize({ width: 1360, height: 940 });
    await page.click("#workspaceButton");
    await open();
    await root.getByText(zh ? "3 份共享成果" : "3 shares", { exact: false }).waitFor();
    assert.equal(await cards.count(), 3);
    assert.equal(runtime.bus.deliveries.length, before);
    await close();
    for (let n = 0; n < 20; n++) await prepare("Weekly inventory " + n, { text: "Unopened count " + n });
    const savedWakes = runtime.bus.deliveries.length,
      savedReads = requested.length;
    await open();
    await page.locator("#nextResults").click();
    await root.getByText(zh ? "23 份共享成果" : "23 shares").waitFor();
    assert.equal(
      new Set(await cards.locator("[data-show-work]").evaluateAll((nodes) => nodes.map((el) => el.dataset.showWork)))
        .size,
      23,
    );
    assert.equal(await page.locator("#nextResults").isVisible(), false);
    // A slow, earlier query must never replace a newer result set.
    const slow = await delayToolResponse(page, "work_results", { query: "Weekly" });
    await query.fill("Weekly");
    await query.press("Enter");
    const { status, data } = await slow.arrived();
    assert.equal(status, 200);
    assert.equal(data.results.length, 20);
    try {
      await query.fill("March");
      await query.press("Enter");
      await root.getByText(zh ? "2 份共享成果" : "2 shares").waitFor();
    } finally {
      await slow.release();
    }
    await capture("latest", 390);
    assert.equal(await cards.count(), 2);
    assert(!(await root.innerText()).includes("Weekly"));
    assert.equal(requested.length, savedReads);
    assert.equal(runtime.bus.deliveries.length, savedWakes);
    log({ shares: 23, afterOverlap: await cards.count(), extraReads: requested.length - savedReads });
    log({
      bytes: bytes.length,
      digest: sha(bytes),
      pages: pages.length,
      afterWithdrawalPages: 1,
      downloads: downloads.length,
      privateSiblingReadsBeforeOpen: 0,
      wakes: 0,
    });
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
  }
});
