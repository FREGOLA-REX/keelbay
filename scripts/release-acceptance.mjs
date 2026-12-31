// Owner uses the production UI. Two external MCP processes consume the
// approved version in a different room. All materials are local fixtures.
import assert from "node:assert/strict";
import { connectSession } from "./stdio-session.mjs";
import { captureFrame, runBrowser, zh } from "./web-fixture.mjs";

await runBrowser(async ({ page, dir, base, runtime, tool, owner, click, call }) => {
  const clients = [];
  async function connect(id) {
    const { client, names } = await connectSession(clients, id, runtime, base);
    assert.equal(names.includes("keelbay_work_releases"), id === "s_lead");
    assert(!names.includes("keelbay_work_publish") && !names.includes("keelbay_work_withdraw"));
    return async (op, args, refused = false) => {
      const r = await client.callTool({ name: "keelbay_work_" + op, arguments: args });
      const text = r.content[0].text;
      if (refused) {
        assert(r.isError);
        assert.match(text, /unavailable|resource_withdrawn/);
        return;
      }
      assert(!r.isError, text);
      return JSON.parse(text);
    };
  }
  const material = '{"currency":"CNY","amountMinor":79079}';
  const panel = page.locator("#deliveryInlineUtility");
  const settled = async () => {
    await panel.locator("#workBody:not([inert])").waitFor();
    assert.equal(await panel.locator("#workError").innerText(), "");
  };
  const capture = async (name, width) => {
    await page.setViewportSize({ width, height: 900 });
    await panel.evaluate((el) => (el.scrollTop = 0));
    const overflow = await panel.evaluate((el) =>
      Math.max(
        0,
        ...[el, ...el.querySelectorAll("form, fieldset, .result-access, .share-confirm")].map(
          (x) => x.scrollWidth - x.clientWidth,
        ),
      ),
    );
    assert(overflow <= 1, `unexpected overflow ${overflow} at ${width}`);
    if (name === "approve") {
      const preview = panel.locator(".share-confirm .share-excerpt");
      assert.equal(await preview.textContent(), material);
      const lines = await preview.evaluate(el => {
        const range = document.createRange();
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walk.nextNode(); node; node = walk.nextNode()) {
          const offset = node.textContent.indexOf("79079");
          if (offset === -1) continue;
          range.setStart(node, offset);
          range.setEnd(node, offset + 5);
          return new Set(Array.from(range.getClientRects(), r => r.top)).size;
        }
        return 0;
      });
      assert.equal(lines, 1, "The full amount must fit together at " + width);
    }
    await panel.screenshot({ path: dir + name + width + ".png", animations: "disabled" });
    console.log(JSON.stringify({ name, width, overflow }));
  };
  try {
    const roomId = (await owner("/api/rooms", { title: "Compatibility review" })).id;
    for (const who of ["lead", "reviewer"])
      await owner("/api/rooms/" + roomId + "/members", { participantId: "p_" + who });
    await owner("/api/access/work", { expectedRevision: runtime.modules.roomRevision(roomId), roomId, sessionId: "s_lead", delegate: true, auto: true, accept: true });
    const source = await tool("work_start", {
      roomId: "room_dev",
      objective: "Calculate the outstanding balance",
      effect: "local",
      assignee: "s_builder",
      requiredItems: ["balance", "notes"],
      idempotencyKey: "first",
    });
    await call("s_builder", "work_submit", {
      workId: source.workId,
      attemptId: source.attemptId,
      idempotencyKey: "records",
      items: [
        { name: "balance", text: material },
        { name: "notes", text: "private source XA-007" },
      ],
    });
    await tool("work_get", { workId: source.workId });
    await tool("work_accept", {
      workId: source.workId,
      expectedRevision: 1,
      attemptIds: [source.attemptId],
      note: "private signoff",
      idempotencyKey: "ok",
    });
    const before = runtime.bus.deliveries.length;
    await page.click("#openWork");
    await page.locator('#deliveryQueue [data-queue-work="' + source.workId + '"]').click();
    await page.locator('#deliveryInlineWork [data-work="results"]').click();
    await settled();
    const form = panel.locator("#shareResult");
    await form.locator("[name=destination]").selectOption(roomId);
    const preview = form.getByRole("button", { name: zh ? "检查权限" : "Review access" });
    assert(await preview.isDisabled());
    for (const id of ["s_lead", "s_reviewer"]) await form.locator('[value="' + id + '"][name=reader]').check();
    await preview.click();
    await settled();
    const confirm = form.locator("[data-work=confirm-result]");
    await confirm.waitFor();
    await form.locator("[data-edit-access]").click();
    await form.locator("[name=keep]").check();
    assert.equal(await confirm.count(), 0);
    await preview.click();
    await settled();
    for (const width of [320, 390, 1360]) await capture("approve", width);
    assert.equal(runtime.bus.deliveries.length, before);
    await confirm.click();
    await settled();
    assert.match(await panel.innerText(), zh ? /成果已共享/ : /Result shared/);
    assert.equal(runtime.bus.deliveries.length, before);
    const [lead, reviewer] = await Promise.all(["s_lead", "s_reviewer"].map(connect));
    const rows = await lead("releases", { roomId });
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /XA-007|79079|signoff/);
    assert.deepEqual(rows[0].availableReaders, ["@lead", "@reviewer"]);
    const { releaseId } = rows[0];
    await lead("get", { workId: source.workId }, true);
    const { workId, attemptId } = await lead("start", {
      roomId,
      objective: "Recompute in yuan from the authorized amount",
      effect: "local",
      assignee: rows[0].availableReaders.find((a) => a !== "@lead"),
      requiredItems: ["amount"],
      inputs: [{ releaseId, check: { kind: "json" } }],
      idempotencyKey: "check",
    });
    const read = await reviewer("get", { workId });
    assert.doesNotMatch(JSON.stringify(read), /XA-007|signoff/);
    const attempt = read.steps[0].attempt;
    assert.equal(attempt.id, attemptId);
    const input = JSON.parse(attempt.inputs[0].text);
    const value = (input.amountMinor / 100).toFixed(2) + " " + input.currency;
    assert.equal(value, "790.79 CNY");
    await reviewer("submit", { ...read.steps[0].submission.arguments, items: [{ name: "amount", text: value }] });
    const result = await lead("get", { workId });
    assert.equal(result.steps[0].attempt.items[0].text, value);
    await lead("accept", {
      ...result.actions.find((a) => a.tool === "keelbay_work_accept").arguments,
      note: "compared to source",
    });
    assert.equal((await lead("get", { workId })).state, "completed");
    const audit = await tool("work_evidence", { workId });
    assert(audit.reads.some((r) => r.actor === "s_reviewer" && r.ref === releaseId && r.hash === rows[0].hash));
    await panel.locator('[data-work="open"]').first().click();
    await page.locator('#deliveryInlineWork [data-work="results"]').click();
    await settled();
    assert.match(await panel.innerText(), zh ? /有 1 项工作依赖此版本/ : /1 dependent work item/);
    await capture("access", 390);
    const history = panel.locator('[data-reference="' + releaseId + '"]');
    await history.locator("summary").click();
    await history.getByText(zh ? "刷新历史" : "Refresh history").waitFor();
    await history.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const text = await history.innerText();
    assert.match(text, zh ? /页原件/ : /original page/);
    assert.doesNotMatch(text, /79079|XA-007|signoff/);
    assert.equal((await tool("work_evidence", { workId })).reads.length, audit.reads.length);
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    console.log(JSON.stringify({ history: "release", text }));
    await captureFrame(page, dir + "history.png");
    const beforeStop = runtime.bus.deliveries.length;
    await panel.locator('[data-work="withdraw-result"]').click();
    await page.locator("#confirmDialog[open] #confirmSubmit").click();
    await settled();
    assert.match(await panel.innerText(), zh ? /已停止共享/ : /Sharing stopped/);
    assert.equal(runtime.bus.deliveries.length, beforeStop);
    await lead("get", { workId }, true);
    assert.deepEqual(await lead("releases", { roomId }), []);
    const after = await tool("work_get", { workId });
    assert.equal(after.state, "blocked");
    assert.equal(after.acceptances.at(-1).status, "suspended");
    assert.equal((await tool("work_get", { workId: source.workId })).state, "completed");
    console.log(
      JSON.stringify({
        value,
        consumed: attempt.inputs[0].ref,
        sourceHash: rows[0].hash,
        after: after.state,
        acceptance: after.acceptances.at(-1).status,
        source: "completed",
        extraWakes: 0,
        externalModels: 0,
      }),
    );
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
});
