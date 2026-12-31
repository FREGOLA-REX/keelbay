// Build Web first. --live uses two real Codex turns with an empty,
// isolated test profile. --missing replaces a selected original after grant.
// --mixed requires evidence from a room and two synthetic native transcripts.
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { KeelbayClient } from "../packages/mcp/src/client.ts";
import { runBrowser, zh } from "./web-fixture.mjs";
import { reviewedRefund } from "./handoff-fixture.mjs";
import { native, statement, chooseAcrossSources, checkProjectAccess } from "./handoff-sources.mjs";
const mixed = process.argv.includes("--mixed");
const live = process.argv.includes("--live");
const missing = process.argv.includes("--missing");
const code = "C-" + randomBytes(5).toString("hex");
const cents = randomInt(8000, 85000);
const body = [
  "Refund A17 · 修订后的最终用户要求。仅用于财务对账，尚未授权付款。",
  "这份记录替换上一版。早先的金额只覆盖退回的配件，主机和物流费在另一个批次结算。旧评审只核对了第一批的金额，不能单独作为整单的依据。",
  "订单号以完整编号为准，A17-B 是另一位客户的采购单。任何 A17-B 的退款、手续费和已结清收据均不并入本单。银行回单以实际入账日期为准，处理中、被拒绝及已撤销的指令均不计到账。",
  mixed
    ? "本次请按整单原价，扣除本订单已经实际到账的金额和最终不可退优惠金。以上两项的确数请分别核对银行和优惠差额原件，二者各扣一次。对外用人民币元，金额固定显示两位小数。"
    : "账务已将主机、配件和物流费合并，并扣除每一笔确认到账的款项。下方是这张订单的未到账净额，请勿再扣一次历史退款。对外统一用人民币元，金额固定显示两位小数。",
  (mixed ? "本次整单原价为 " : "本次尚未到账金额为 ") + cents + " 分。核对码 " + code + "。",
].join("\n");
assert(body.indexOf(code) > 200);
await runBrowser(
  async (fixture) => {
    const { page, ui, base, dir, owner, tool, runtime } = fixture;
    const { roomId, source, write } = await reviewedRefund(fixture);
    const privateMarker = "SECRET-" + randomBytes(5).toString("hex");
    await write("Refund A17 · unrelated private test " + privateMarker);
    const extra = mixed ? await statement(fixture, roomId, privateMarker) : undefined;
    const expected = ((cents - (extra ? extra.settled + extra.discount : 0)) / 100).toFixed(2);
    const total = mixed ? 4 : 2;
    const wakes = runtime.bus.deliveries.length;
    const client = new KeelbayClient(base);
    const agent = live ? await (await import("./reader-turns.mjs")).startReader(base) : undefined;
    try {
      const challenge = agent ? await agent.connect() : (await client.pair()).code;
      assert(challenge);
      await page.click("#openContext");
      const tab = (t) => ui.locator('[data-tab="' + t + '"]').click();
      const click = (t) => ui.locator('[data-context="' + t + '"]').click();
      const form = ui.locator("#contextForm");
      const submit = () => form.locator("button.primary").click();
      const field = (name) => form.locator('[name="' + name + '"]');
      await tab("pair");
      await field("name").fill("Handoff reader");
      await field("code").fill(challenge);
      await submit();
      await ui.locator('[data-tab="grants"][aria-pressed="true"]').waitFor();
      const reader = (await tool("context_overview")).sources.find((s) => s.title === "Handoff reader");
      assert(reader);
      if (!agent) assert.equal((await client.pair()).sessionId, reader.id);
      await tab("history");
      await field("source").selectOption(roomId);
      const row = (text) => ui.locator(".context-entry").filter({ hasText: text });
      const select = (text) => row(text).locator("input").check();
      await select("after review");
      assert(!(await ui.innerText()).includes(" · attempt "));
      const prepare = async (fixed = false) => {
        await click("share");
        if (fixed) {
          assert.equal(await field("scope").getAttribute("type"), "hidden");
          assert.equal(await field("scope").inputValue(), "refs");
          assert.equal(await field("allowLearning").count(), 0);
        }
        await field("recipient").selectOption(reader.id);
        await field("objective").fill("A17 退款对账");
        assert(await field("once").isChecked());
        await submit();
        await ui.locator("#reviewEntries").waitFor();
      };
      await prepare();
      const revise = (text) => owner("/api/messages/" + source.id + "/revise", { text });
      await revise(body);
      // The answer's text did not change. The first owner approval must fail.
      await click("publish");
      await ui.getByText(zh ? "查看变更" : "Review changes", { exact: true }).waitFor();
      assert.equal((await tool("context_overview")).grants.length, 0);
      assert.equal(await ui.locator("[data-context=publish]").count(), 0);
      await ui.screenshot({ path: dir + "changed.png", animations: "disabled" });
      await click("refreshPreview");
      await ui.locator("#reviewEntries [data-validity=invalidated]").waitFor();
      const downloaded = page.waitForEvent("download");
      await ui.locator('[data-context="export"]').click();
      const confirmBtn = page.locator("#confirmDialog[open] #confirmSubmit");
      await confirmBtn.waitFor({ state: "visible" });
      await confirmBtn.click();
      await ui.locator("#contextBody:not([inert])").waitFor();
      const file = await downloaded;
      const data = JSON.parse(await readFile(await file.path(), "utf8"));
      assert.equal(data.excerpts[0].relatedAcceptance, "invalidated");
      assert(!data.sent && !JSON.stringify(data).includes(privateMarker));
      await file.delete();
      assert.equal((await tool("context_overview")).grants.length, 0);
      await click("editShare");
      assert.equal(await field("recipient").inputValue(), reader.id);
      assert.equal(await field("objective").inputValue(), "A17 退款对账");
      await click("back");
      await page.setViewportSize({ width: 320, height: 760 });
      await row("after review").waitFor();
      await click("clear");
      assert.equal(await ui.locator("input[data-ref]:checked").count(), 0);
      if (extra)
        await chooseAcrossSources(
          fixture,
          { field, select, click, row, prepare, write: live ? undefined : write },
          extra,
        );
      else {
        await select("after review");
        await select("修订后的最终用户要求");
        assert.equal(await ui.locator("input[data-ref]:checked").count(), 2);
        assert(!(await ui.innerText()).includes(" · attempt "));
        await row("after review").scrollIntoViewIfNeeded();
        await ui.screenshot({ path: dir + "scope.png", animations: "disabled" });
        await prepare();
      }
      await ui.locator("#reviewEntries [data-validity=invalidated]").waitFor();
      assert.equal(await ui.locator("#reviewEntries .context-copy").count(), total);
      assert(!(await ui.innerText()).includes(privateMarker));
      for (const width of [320, 390, 1360]) {
        await page.setViewportSize({ width, height: 850 });
        const size = await ui.evaluate((e) => ({ width: e.clientWidth, overflow: e.scrollWidth - e.clientWidth }));
        console.log(JSON.stringify({ ...size, viewport: width }));
        assert(size.overflow <= 1);
        const rows = await ui
          .locator("#contextTabs")
          .evaluate((e) => new Set(Array.from(e.children, (x) => x.getBoundingClientRect().top)).size);
        assert.equal(rows, width < 530 ? 2 : 1);
        await ui.screenshot({ path: dir + "review" + width + ".png", animations: "disabled" });
      }
      await click("publish");
      await ui.getByText(zh ? "待领取" : "offered", { exact: true }).waitFor();
      const grants = (await tool("context_overview")).grants;
      assert.equal(grants.length, 1);
      const [handoff] = grants;
      assert.equal(handoff.count, total);
      assert.deepEqual(new Set(handoff.sources), new Set([roomId, ...(extra?.sources ?? [])]));
      if (extra) assert.equal(handoff.projectId, extra.project.id);
      await ui.screenshot({ path: dir + "offered.png", animations: "disabled" });
      const verify = (coverage, opened) => {
        assert.equal(coverage.length, handoff.sources.length);
        const room = coverage.find((x) => x.source === roomId);
        assert.equal(room.historical, 1);
        assert.equal(room.available, missing ? 1 : 2);
        assert.equal(room.selected, 2);
        for (const [i, source] of (extra?.sources ?? []).entries()) {
          const c = coverage.find((x) => x.source === source);
          assert.equal(c.available, 1);
          assert.equal(c.selected, 1);
          assert(opened.some((o) => o.source === source && o.text === extra.records[i] && o.nextOffset === null));
        }
        assert.equal(new Set(opened.map((o) => o.ref)).size, total - Number(missing));
      };
      if (missing) await revise("A17 newer version · " + privateMarker);
      const inspect = (name, args = {}) => client.invoke("keelbay_" + name, args);
      if (agent) {
        const run = await agent.continue();
        console.log(JSON.stringify({ result: run.text, tools: run.calls.map((c) => [c.tool, c.state]) }));
        assert(!run.text.includes(privateMarker) && !JSON.stringify(run.calls).includes(privateMarker));
        const actions = run.calls.filter((c) => c.state === "completed");
        const results = (name) => actions.filter((c) => c.tool === "keelbay_" + name);
        assert(results("handoffs").length > 0);
        const changes = results("handoff_update");
        assert.deepEqual(
          changes.map((c) => c.args.action),
          ["claim", "finish"],
        );
        assert.equal(changes[0].args.idempotencyKey, changes[1].args.idempotencyKey);
        const report = results("search").find((c) => c.args.handoffId === handoff.id && c.response.coverage.length);
        assert(report);
        const read = results("read").map((c) => c.response);
        assert(read.some((r) => r.relatedAcceptance === "invalidated"));
        verify(report.response.coverage, read);
        if (missing) {
          assert(!run.text.includes(code) && !run.text.includes(expected));
          assert(/缺|无法|不足|不能|不可|未能|没有/.test(run.text));
        } else {
          assert(read.some((r) => r.text === body && r.nextOffset === null));
          assert(run.text.includes(expected) && run.text.includes(code));
        }
        console.log(
          JSON.stringify({
            selection: report.response.coverage,
            opened: read.map((r) => ({
              source: r.source,
              id: r.messageId,
              revision: r.revision,
              status: r.relatedAcceptance,
              end: r.nextOffset,
            })),
            missing,
            components: extra
              ? { gross: missing ? null : cents, settled: extra.settled, discount: extra.discount }
              : undefined,
            expected: missing ? null : expected,
            matched: missing ? null : code,
          }),
        );
      } else {
        const scope = { handoffId: handoff.id };
        const exchange = (action) => inspect("handoff_update", { ...scope, action, idempotencyKey: "one" });
        const search = (query) => inspect("search", { ...scope, query });
        assert.equal((await search("")).coverage.length, 0);
        await exchange("claim");
        const result = await search("");
        const coverage = result.coverage;
        assert(!result.matches.some((m) => m.text.includes(code)));

        assert.equal((await search(privateMarker)).matches.length, 0);
        const opened = [];
        for (const { ref } of result.matches) opened.push(await inspect("read", { ref }));
        verify(coverage, opened);
        assert(opened.some((r) => r.relatedAcceptance === "invalidated"));
        assert.equal(
          opened.some((r) => r.text === body),
          !missing,
        );
        await exchange("finish");
        for (const { ref } of result.matches) await assert.rejects(inspect("read", { ref }));
        console.log(JSON.stringify({ coverage, private: 0, afterFinish: "denied" }));
        if (extra && !missing) await checkProjectAccess(fixture, extra, reader.id, inspect);
      }
      const current = (await tool("context_overview")).grants[0];
      assert.equal(current.state, "finished");
      assert.equal(runtime.bus.deliveries.length, wakes);
      console.log(
        JSON.stringify({
          state: current.state,
          wakes: runtime.bus.deliveries.length - wakes,
          export: data.excerpts[0].relatedAcceptance,
        }),
      );
    } finally {
      await agent?.close();
    }
  },
  mixed ? { native } : {},
);
