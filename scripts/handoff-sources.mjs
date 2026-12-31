// Isolated, synthetic native transcripts. Exercise both real dialects without
// loading private app history or starting a process for either source.
import { zh } from "./web-fixture.mjs";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { NativeTurnAdapter, codexDialect, claudeDialect, codexCli, claudeCli } from "../packages/adapters/src/index.ts";

export const native = (home, onTurnEnd) =>
  [
    ["claude", claudeDialect(join(home, "projects")), claudeCli],
    ["codex", codexDialect(join(home, "sessions")), codexCli],
  ].map(
    ([id, dialect, cli]) =>
      new NativeTurnAdapter({
        id: id + "-native",
        dialect,
        cli,
        mcp: { command: "none", args: [] },
        onTurnEnd,
      }),
  );

export async function statement({ runtime, tool, owner }, roomId, privateMarker) {
  const home = runtime.paths.home;
  const settled = randomInt(1600, 3800),
    discount = randomInt(100, 980);
  const timestamp = "2026-12-13T14:00:00.000Z";
  const records = [
    "Refund A17 · 银行实收流水。只核算本单。已拒绝的 630 分、处理中 120 分不计入实际到账。A17-B 的付款与本单分开记录。每笔付款都以人民币分为单位。以下是财务根据银行凭证汇总的数据，已完成逐单检查、剔除冲正以及同一凭证重复推送的记录。金额为汇总值，单独列出的拒绝及处理中金额不需要再从汇总值中抵扣。银行流水的已确认入账合计为 " +
      settled +
      " 分。",
    "Refund A17 · 优惠差额。原价中包含了平台发放的不可提现的优惠金，退款时要扣除。所有优惠都发生在原订单，因此仅需一次扣减。旧单 A17-B 的 500 分平台券与本单无关。下述金额为复核确认的不可退金额。出于对账需要，本记录全部以人民币分计，不包含任何手续费、跨订单优惠、优惠分摊或银行汇款。不能把它当作另一笔付款。最终确认优惠金为 " +
      discount +
      " 分。",
  ];
  const sources = ["bank", "voucher"];
  for (const [index, id] of sources.entries()) {
    const isBank = index === 0;
    const provider = isBank ? "claude" : "codex";
    const dest = isBank ? join(home, "projects", "billing") : join(home, "sessions", "2026", "12", "13");
    mkdirSync(dest, { recursive: true });
    const rows = [records[index], "Refund A17 · " + privateMarker];
    const transcript = isBank
      ? rows.map((content, i) => ({
          type: "user",
          sessionId: id,
          cwd: home,
          timestamp,
          uuid: "row" + i,
          message: { role: "user", content },
        }))
      : [
          { type: "session_meta", payload: { id, cwd: home } },
          ...rows.map((text) => ({
            type: "response_item",
            timestamp,
            payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
          })),
        ];
    writeFileSync(
      join(dest, isBank ? id + ".jsonl" : "rollout-test-" + id + ".jsonl"),
      transcript.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    runtime.bus.registerSession({
      session: {
        id,
        nativeIdentity: id,
        provider,
        alias: id,
        displayName: "Finance",
        workdir: home,
        communicationEnabled: true,
        harness: "cli",
        host: "terminal",
        adapterId: provider + "-native",
      },
      participantId: "p_" + id,
    });
    await runtime.syncNative(id);
    if (isBank) assert.equal((await tool("history_index", { source: id, action: "start" })).count, 2);
  }
  runtime.persist();
  const project = await tool("project_set", { title: "Reconciliation", sources: [roomId, ...sources] });
  runtime.bus.createRoom({ id: "external", title: "Outside", createdBy: "user" });
  runtime.bus.createRoom({ id: "second", title: "Outside", createdBy: "user" });
  const other = await owner("/api/conversations/external/send", {
    text: "A17 outside-project " + privateMarker,
    target: { kind: "participant", id: "user" },
  });
  assert(other.message);
  return { records, project, settled, discount, sources };
}

export async function chooseAcrossSources(
  { ui, dir, tool },
  { field, select, click, row, prepare, write },
  { project, sources },
) {
  const chosen = ui.locator("#chosenRecords");
  const count = ui.locator("#selectionCount");
  const sourcesOnly = field("source");
  const projectField = field("project");
  const ready = () => ui.locator("#contextBody:not([aria-busy])").waitFor();
  const pick = async (field, value) => {
    await field.selectOption(value);
    await ready();
  };
  const duplicates = await sourcesOnly.locator("option").filter({ hasText: "Outside" }).allTextContents();
  assert.equal(new Set(duplicates).size, 2);
  await pick(projectField, project.id);
  assert.equal(await sourcesOnly.inputValue(), "");
  assert(await ui.locator("[data-context=share]").isDisabled());
  await select("银行实收流水");
  await pick(projectField, "");
  assert.equal(await count.innerText(), zh ? "已选 0 条" : "0 selected");
  await pick(projectField, project.id);
  const search = async (q) => {
    await field("query").fill(q);
    await field("query").press("Enter");
    await ready();
  };
  if (write) {
    // Text nodes must preserve the same code units as the approved input.
    const note = (n) => "PageCheck " + n + " end\r\nCNY 14.50\u0000元 · <b>History</b> &amp; 🧾";
    for (let i = 1; i <= 14; i++) await write(note(i));
    await search("PageCheck");
    const text = (i) => row("PageCheck " + i + " end").locator(".context-copy > span");
    const found = await text(14).textContent();
    await row("PageCheck 14 end").locator("[data-context=read]").click();
    await ready();
    const opened = await text(14).textContent();
    await select("PageCheck 14 end");
    const chosenText = chosen.locator(".chosen-entry > div > span");
    const picked = await chosenText.textContent();
    const marker = chosenText.locator(".record-null");
    assert.equal(await marker.getAttribute("data-marker"), "NUL");
    assert.equal(await marker.evaluate(el => getComputedStyle(el).display), "inline");
    await write("PageCheck 15 end");
    await click("next");
    await ui.getByText(zh ? "刷新结果" : "Refresh results", { exact: true }).waitFor();
    await click("searchAgain");
    await ready();
    assert(await row("PageCheck 14 end").locator("input").isChecked());
    await click("next");
    await ready();
    for (let i = 1; i <= 8; i++) await select("PageCheck " + i + " end");
    await search("银行实收流水");
    await select("银行实收流水");
    await prepare(true);
    assert.equal(await ui.locator("#reviewEntries .context-copy").count(), 8);
    assert.equal(await ui.locator("[data-context=export]").count(), 0);
    await click("morePreview");
    await ready();
    assert.equal(await ui.locator("#reviewEntries .context-copy").count(), 10);
    const approved = await ui.locator("#reviewEntries .context-copy > span").allTextContents();
    const stages = { found, opened, picked, firstPage: approved[0], nextPage: approved[8] };
    console.log(JSON.stringify({ original: note(14), stages }));
    assert.deepEqual(stages, { found: note(14), opened: note(14), picked: note(14), firstPage: note(14), nextPage: note(8) });
    assert((await ui.locator("#reviewEntries").innerText()).includes("银行实收流水"));
    await ui.locator("#reviewEntries .context-copy").last().scrollIntoViewIfNeeded();
    await ui.screenshot({ path: dir + "page2.png", animations: "disabled" });
    await click("editShare");
    await click("back");
    await ready();
    await click("clear");
    assert.equal((await tool("context_overview")).grants.length, 0);
    console.log(JSON.stringify({ refreshed: true, reviewed: 10, published: 0 }));
  }
  await search("A17");
  assert(!(await ui.innerText()).includes("outside-project"));
  assert.match(await ui.locator("#contextCoverage").innerText(), zh ? /1 个来源的历史记录不完整/ : /1 source has limited history/);
  await select("after review");
  await select("修订后的最终用户要求");
  await pick(sourcesOnly, sources[0]);
  const bank = row("银行实收流水");
  await bank.locator("button").click();
  await ready();
  assert((await bank.innerText()).includes("Finance · Claude"));
  assert((await bank.innerText()).includes("已确认入账合计"));
  await select("银行实收流水");
  await pick(sourcesOnly, sources[1]);
  await select("优惠差额");
  await pick(sourcesOnly, "");
  await chosen.locator("summary").click();
  await chosen.locator(".chosen-entry").filter({ hasText: "银行实收流水" }).locator("button").click();
  assert.equal(await count.innerText(), zh ? "已选 3 条 · 2 个来源" : "3 selected · 2 sources");
  assert(!(await bank.locator("input").isChecked()));
  await select("银行实收流水");
  assert.equal(await count.innerText(), zh ? "已选 4 条 · 3 个来源" : "4 selected · 3 sources");
  assert.match(await chosen.innerText(), zh ? /验收已失效/ : /Acceptance no longer valid/);
  await chosen.locator(":scope > div").evaluate((el) => (el.scrollTop = 0));
  assert(
    await chosen
      .locator("button")
      .evaluateAll((nodes) => nodes.every((el) => el.offsetHeight < 48 && el.scrollWidth <= el.clientWidth + 1)),
  );
  await chosen.scrollIntoViewIfNeeded();
  await ui.screenshot({ path: dir + "selection.png", animations: "disabled" });
  await prepare(true);
  await ui.locator(".review-sources summary").click();
  assert.match(await ui.locator(".review-sources").innerText(), /Finance · Claude · 1/);
}

// Exercise project changes from the owner UI against a paired reader holding
// two independent references. A rename preserves both, unlinking affects one.
export async function checkProjectAccess({ ui, tool, page, dir }, { sources, records, project }, recipient, inspect) {
  const projectId = project.id;
  const search = () => inspect("search", { projectId, query: "A17" });
  assert.equal((await search()).matches.length, 0);
  for (const [i, source] of sources.entries()) {
    const query = i ? "优惠差额" : "银行实收流水";
    const { matches } = await tool("search", { source, query });
    assert.equal(matches.length, 1);
    const selection = { refs: [matches[0].ref], projectId, recipient, objective: query };
    const { preview } = await tool("context_preview", selection);
    await tool("context_grant", { selection, preview, idempotencyKey: query });
  }
  const { matches } = await search();
  assert.equal(matches.length, 2);
  const read = (i) => inspect("read", { ref: matches.find((e) => e.source === sources[i]).ref });
  const check = async (count) => {
    assert.equal((await search()).matches.length, count);
    for (let i = 0; i < sources.length; i++) {
      if (i < sources.length - count) await assert.rejects(read(i), /unavailable or superseded reference/);
      else assert.equal((await read(i)).text, records[i]);
    }
  };
  const ready = () => ui.locator("#contextBody:not([aria-busy])").waitFor();
  const click = async (s) => { await ui.locator(s).click(); await ready(); };
  const edit = () => click("[data-context=edit]");
  const submit = () => click("#contextForm button.primary");
  const title = ui.locator("#contextForm [name=title]");
  const bank = ui.locator('#contextForm [name=sources][value="bank"]');
  await click("[data-tab=projects]");
  await edit();
  await title.fill("History");
  await tool("project_set", { projectId, expectedRevision: project.revision, title: "Renamed elsewhere", sources: project.sources });
  await submit();
  assert.match(await ui.locator("#contextError").innerText(), zh ? /该项目已变更/ : /This project changed/);
  assert.equal(await title.inputValue(), "History");
  await click("[data-tab=projects]");
  await edit();
  assert.equal(await title.inputValue(), "Renamed elsewhere");
  await title.fill("History");
  await submit();
  await check(2);
  await edit();
  assert.equal(await title.inputValue(), "History");
  await bank.uncheck();
  await ui.screenshot({ path: dir + "project-change.png", animations: "disabled" });
  await ui.locator("#contextForm button.primary").click();
  const dlg = page.locator("#confirmDialog[open]");
  await dlg.waitFor({ state: "visible" });
  const warning = await dlg.locator("#confirmMessage").innerText();
  assert(warning.includes("Finance · Claude") && !warning.includes("Finance · Codex"));
  assert.match(warning, zh ? /撤销/ : /revoked/);
  await dlg.locator("#confirmSubmit").click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await check(1);
  await edit();
  await bank.check();
  await submit();
  await check(1);
  await ui.locator("[data-context=archive]").click();
  await dlg.waitFor({ state: "visible" });
  await dlg.locator("#confirmSubmit").click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await check(0);
  assert.equal(await ui.locator("[data-context=edit]").count(), 0);
  console.log(JSON.stringify({ projectId, staleBlocked: true, readable: [0, 2, 1, 1, 0], warning }));
}
