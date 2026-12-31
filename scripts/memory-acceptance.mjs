// Build the Web app first. Uses a paired browser with a private service,
// synthetic owners' records and no model calls.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { captureFrame, runBrowser, zh } from "./web-fixture.mjs";

const catalog = process.argv.includes("--catalog");
await runBrowser(async ({ page, ui, runtime, owner, tool, dir, call }) => {
  const roomId = "room_dev",
    reader = "s_builder";
  const source = (await owner("/api/rooms", { title: "Approved orders" })).id;
  const deliveries = runtime.bus.deliveries.length;
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory"],
    dailySteps: 2,
    idleSeconds: 2,
    paused: false,
  });
  const memo = async (body, scope, content, topic = "A17") => {
    const { message } = await owner("/api/conversations/" + source + "/send", { text: body });
    const { matches } = await tool("search", { source, query: "" });
    const selection = {
      refs: [matches.find((r) => r.messageId === message.id).ref],
      recipient: reader,
      objective: "Review " + topic,
      ...(scope.kind === "project" ? { projectId: scope.id } : {}),
      allowLearning: true,
    };
    const { preview } = await tool("context_preview", selection);
    const grant = await tool("context_grant", { selection, preview, idempotencyKey: message.id });
    const version = await tool("memory_propose", {
      scope,
      topic,
      kind: "decision",
      content,
      grants: [grant.id],
    });
    return { version, grant };
  };
  const longText =
    "A17 only · Original request.\n" +
    "Receipt references and approved terms for this order.\n".repeat(170) +
    "🌳 Final instruction · Do not settle until July 3.";
  const exact = "A17 requires verification of the settlement date.\r\nReview\0Source · 中文\n<Decision>";
  const first = await memo(longText, { kind: "workspace" }, exact);
  if (catalog) {
    for (let i = 0; i < 24; i++)
      await memo("Other order " + i, { kind: "session", id: reader }, "Check order " + i, "Other-" + i);
  }
  const second = await memo(
    "A17 · Exception: settlement requires two receipts.\n" +
      "Ledger entry for the same customer.\n".repeat(140) +
      "End of second file.",
    { kind: "room", id: roomId },
    "A17 requires both receipts.",
  );
  const versions = () => tool("learning_overview");
  const find = async () => (await call(reader, "memory_search", { roomId, query: "A17" })).entries;
  const card = ({ version }) => ui.locator('[data-version="' + version.id + '"]');
  const button = (v, op) => card(v).locator('[data-learning="' + op + '"]');
  const click = async (t) => {
    await t.click();
    await ui.locator("#contextBody:not([inert])").waitFor();
  };
  const adopt = async (v, reason) => {
    await card(v).locator("[name=reason]").fill(reason);
    await click(button(v, "adopt"));
    await card(v).locator('[data-state="current"]').waitFor();
  };
  const read = async (v) => {
    await card(v).locator("summary").filter({ hasText: zh ? "来源与版本" : "Sources and version" }).click();
    await click(button(v, "source"));
  };
  const capture = async (v, file) => {
    await card(v).evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    const layout = await ui.evaluate((el) => ({ width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth }));
    console.log(JSON.stringify({ file, ...layout }));
    assert(layout.overflow <= 1);
    await ui.screenshot({ path: dir + file + ".png", animations: "disabled" });
  };
  await page.click("#openContext");
  await click(ui.locator("[data-tab=learning]"));
  if (!catalog) {
    for (const enabled of [true, false]) {
      const settings = ui.locator("[data-settings]");
      const toggle = settings.locator("[name=memoryOnRequest]");
      await settings.locator("..").locator("summary").first().click();
      assert.equal(await toggle.isChecked(), !enabled);
      await toggle.setChecked(enabled);
      if (enabled) await captureFrame(page, dir + "memory-mode.png");
      await click(settings.locator("button.primary"));
      await settings.waitFor({state:"hidden"});
      assert.equal((await versions()).policy.memoryOnRequest, enabled);
    }
  }
  assert.equal((await find()).length, 0);
  if (!catalog) {
    const shown = await card(first).locator(":scope > .context-copy").first().textContent();
    const saved = (await versions()).versions.find(v => v.id === first.version.id).content;
    assert.equal(await card(first).locator(".work-tag").innerText(), zh ? "候选" : "Candidate");
    assert.equal(await button(first, "adopt").innerText(), zh ? "采用" : "Adopt");
    assert.equal(await card(first).locator("decision").count(), 0);
    const marker = card(first).locator(".record-null");
    assert.match(await marker.getAttribute("aria-label"), /U\+0000/);
    const visible = await marker.evaluate((el) => {
      const style = getComputedStyle(el, "::before");
      return { content: style.content, size: parseFloat(style.fontSize) };
    });
    assert.match(visible.content, /NUL/);
    assert(visible.size >= 11);
    assert.equal(saved, exact);
    assert.equal(shown, exact);
  }
  if (catalog) {
    const filter = ui.getByRole("searchbox", { name: zh ? "搜索版本" : "Search versions" }),
      list = ui.locator("[data-versions]");
    const pageNext = ui.locator('[data-page="1"]'),
      prev = ui.locator('[data-page="-1"]');
    const reason = card(second).locator("[name=reason]");
    assert.equal(await list.locator("[data-version]").count(), 12);
    assert.equal(await ui.locator("[data-proposal]").count(), 0);
    await reason.fill("Keep while comparing");
    await click(pageNext);
    await click(pageNext);
    assert(await pageNext.isDisabled());
    assert.equal(await list.locator("[data-version]").count(), 2);
    await click(prev);
    await click(prev);
    assert.equal(await reason.inputValue(), "Keep while comparing");
    await filter.fill("A17 > :unknown:");
    assert.equal(await list.locator("[data-version]").count(), 0);
    await filter.fill(zh ? "a17 工作空间" : "a17 Workspace");
    assert.equal(await list.locator("[data-version]").count(), 1);
    await read(first);
    await card(first).locator("[name=reason]").fill("Verified");
    await click(button(first, "adopt"));
    await filter.fill(zh ? "A17 候选 决定" : "A17 Candidate");
    assert.equal(await list.locator("[data-version]").count(), 1);
    await reason.fill("Check the dates");
    await button(second, "linked").focus();
    await page.keyboard.press("Enter");
    assert(await card(first).evaluate((el) => el === document.activeElement));
    assert.equal(await filter.inputValue(), "");
    assert((await list.innerText()).includes(zh ? "25–26 / 26" : "25–26 of 26"));
    await filter.fill("A17");
    assert.equal(await reason.inputValue(), "Check the dates");
    for (const width of [320, 390, 1360]) {
      await page.setViewportSize({ width, height: 850 });
      await filter.evaluate((el) => el.scrollIntoView({ block: "center" }));
      assert((await ui.evaluate((el) => el.scrollWidth - el.clientWidth)) <= 1);
      await ui.screenshot({ path: dir + "catalog" + width + ".png" });
    }
    await tool("context_revoke", { grantId: first.grant.id });
    await click(ui.locator("[data-learning=refresh]"));
    await filter.fill("A17");
    assert.equal(await list.locator("[data-version]").count(), 1);
    assert.equal(await button(second, "linked").count(), 0);
    await filter.fill(zh ? "工作空间 已暂停使用" : "Workspace suspended");
    assert.equal(await card(first).count(), 1);
    assert.equal(await button(first, "source").count(), 0);
    assert(!(await card(first).innerText()).includes("July 3"));
    assert.equal(runtime.bus.deliveries.length, deliveries);
    console.log(JSON.stringify({ catalog: 26, perPage: 12, focused: true, draft: true, withdrawn: true, wakes: 0 }));
    return;
  }
  await read(first);
  const original = card(first).locator(".learning-original .context-copy");
  assert.equal((await original.textContent()).length, 4096);
  assert(!(await original.textContent()).includes("July 3"));
  await click(button(first, "source"));
  await click(button(first, "source"));
  assert.equal(await original.textContent(), longText);
  assert.equal(await button(first, "source").count(), 0);
  await page.setViewportSize({ width: 390, height: 840 });
  await original.evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert(
    await original.evaluate((el) => {
      const range = document.createRange(),
        last = el.lastChild;
      range.setStart(last, last.textContent.length - 7);
      range.setEnd(last, last.textContent.length);
      const rect = range.getBoundingClientRect(),
        box = el.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    }),
  );
  await capture(first, "ending");
  await adopt(first, "Checked July 3 at the end of the original");
  const supplied = await find();
  assert.equal(supplied.length, 1);
  assert.equal(supplied[0].content, exact);
  assert.equal(await card(first).locator("[data-version-content]").textContent(), exact);
  console.log(JSON.stringify({ exactProposal: true, exactSupplied: true }));
  assert.equal(await card(second).locator(".learning-overlap").count(), 1);
  assert.equal(await card(first).locator(".learning-overlap").count(), 0);
  await click(button(second, "linked"));
  assert(await card(first).evaluate((el) => el === document.activeElement));
  await read(second);
  await click(button(second, "source"));
  await adopt(second, "The date and receipt count both apply");
  const combined = await find();
  assert.equal(combined.length, 2);
  for (const v of combined)
    assert.deepEqual(
      v.compareWith,
      combined.filter((other) => other.version !== v.version).map((o) => o.version),
    );
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 840 });
    await capture(second, "compare" + width);
  }
  await read(second);
  await tool("context_revoke", { grantId: second.grant.id });
  await click(button(second, "source"));
  assert.match(await card(second).innerText(), zh ? /原件已不可用/ : /no longer available/);
  assert(!(await card(second).innerText()).includes("Ledger entry"));
  await click(ui.locator("[data-learning=refresh]"));
  assert.equal(await ui.locator(".learning-overlap").count(), 0);
  assert(!(await ui.innerText()).includes("both receipts"));
  await capture(first, "withdrawn");
  await click(ui.locator("summary").filter({ hasText: zh ? "准备记忆" : "Prepare a memory" }));
  const form = ui.locator("[data-proposal]");
  const item = form.locator(".learning-item").filter({ hasText: "Review A17" });
  await click(item.locator("[data-learning=source]"));
  await item.locator(".learning-original .context-copy").click();
  assert(!(await item.locator("input").isChecked()));
  await item.locator("input").check();
  await click(item.locator("[data-learning=source]"));
  assert(await item.locator("input").isChecked());
  const after = await find();
  assert.equal(after.length, 1);
  assert(!after[0].compareWith && after[0].version === first.version.id);
  const db = new DatabaseSync(runtime.paths.db, { readOnly: true });
  try {
    const ranges = db
      .prepare("SELECT start,end,total FROM read_receipts WHERE via='learning_source' ORDER BY seq")
      .all();
    assert.equal(ranges.length, 8);
    assert.equal(ranges[2].end, Buffer.byteLength(longText));
    assert.equal(ranges[5].end, ranges[3].end);
    console.log(
      JSON.stringify({
        selectionStable: true,
        ranges,
        before: combined.map((e) => e.appliesTo),
        after: after.map((e) => e.appliesTo),
        wakes: runtime.bus.deliveries.length - deliveries,
      }),
    );
  } finally {
    db.close();
  }
  assert.equal(runtime.bus.deliveries.length, deliveries);
  assert.equal((await versions()).versions.filter((v) => v.active).length, 1);
  const project = await tool("project_set", { title: "Review", sources: [source, roomId] });
  const third = await memo("A18 origin", { kind: "project", id: project.id }, exact, "Review");
  await click(ui.locator("[data-learning=refresh]"));
  await adopt(third, "Check project version");
  await page.click("#closeContext");
  await page.click("#workspaceButton");
  await page.locator(`#workspaceHome [data-project="${project.id}"]`).click();
  const projectMemory = page.locator(`[data-project-memory="${third.version.id}"]`);
  await projectMemory.locator("summary").click();
  assert.equal(await projectMemory.locator("summary").textContent(), "Review");
  assert.equal(await projectMemory.locator("p").textContent(), exact);
  assert.equal(await projectMemory.locator("decision").count(), 0);
  for (const width of [1360, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await projectMemory.scrollIntoViewIfNeeded();
    if (width === 320) {
      await page.waitForFunction(() => document.querySelector("#sidebar").getBoundingClientRect().right <= 0);
    }
    await projectMemory.locator("summary").click({ trial: true });
    const lines = await projectMemory.locator("p").evaluate((el) => {
      const first = el.firstChild, last = el.lastChild;
      const top = (node, from) => {
        const range = new Range();
        range.setStart(node, from);
        range.setEnd(node, from + 1);
        return range.getBoundingClientRect().top;
      };
      const before = top(first, first.textContent.indexOf("\r") - 1);
      const after = top(first, first.textContent.indexOf("Review"));
      const end = top(last, last.textContent.indexOf("<"));
      return {
        separated: before < after && after < end,
        visible: [first, last].every((text) => {
          const range = new Range();
          range.selectNodeContents(text);
          return [...range.getClientRects()].filter(r => r.width > 0).every((r) =>
            el.contains(document.elementFromPoint(r.left + 1, r.top + r.height / 2)));
        }),
        overflow: el.scrollWidth - el.clientWidth,
        marker: getComputedStyle(el.querySelector(".record-null")).display,
      };
    });
    console.log(JSON.stringify({ width, ...lines }));
    await captureFrame(page, dir + "project" + width + ".png");
    assert.deepEqual(lines, { separated: true, visible: true, overflow: 0, marker: "inline" });
  }
  await tool("context_revoke", { grantId: third.grant.id });
  await projectMemory.waitFor({ state: "detached" });
  assert.equal(runtime.bus.deliveries.length, deliveries);
  assert.equal((await versions()).versions.filter(v => v.active).length, 1);
});
