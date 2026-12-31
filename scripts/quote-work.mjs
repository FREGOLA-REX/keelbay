// Called by curation-acceptance --work after owner review in the paired Web app.
// The first assignee can be a fresh native CLI. The downstream reader is a
// deterministic authenticated client so we can inspect the exact binding.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { captureFrame, zh } from "./web-fixture.mjs";
import { fixtureRequest } from "./fixture-http.ts";

const log = (row) => console.log(JSON.stringify(row));
export async function verifyQuoteWork({
  page,
  runtime: r,
  owner,
  tool,
  dir,
  call,
  base,
  reader,
  live,
  inline,
  provider,
  grant,
  source,
  original,
  v,
  date,
  signature,
  hidden,
  topic,
  phraseQuery,
  text,
}) {
  const roomId = "room_dev",
    reviewer = "s_reviewer";
  const room = "/api/rooms/" + roomId;
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.locator('#roomList [data-room="' + roomId + '"]').click();
  const session = r.bus.sessions.get(reader);
  const adapter = live && r.native.find((a) => a.id === session.adapterId);
  if (live) {
    await owner(room + "/members", { participantId: "p_" + reader.slice(2) });
    if (provider === "codex") {
      const access = await (await fixtureRequest(base + room + "/access")).json();
      const current = access.codex.find((x) => x.sessionId === reader);
      await owner("/api/access/work", {
        expectedRevision: access.revision,
        roomId,
        sessionId: reader,
        delegate: false,
        accept: false,
        auto: false,
        codex: { enabled: true, revision: current.revision },
      });
    }
    for (let i = 0; i < 80 && !(await adapter.readiness(session)).ready; i++) await sleep(400);
    assert((await adapter.readiness(session)).ready);
  }
  await owner(room + "/policy", { maxAutoRounds: 12 });
  const ref = (await tool("search", { source, query: topic })).matches.find((x) => x.messageId === original.id).ref;
  const selection = { source, refs: [ref], recipient: reviewer, objective: topic, allowLearning: true };
  const { preview } = await tool("context_preview", selection);
  const second = await tool("context_grant", { selection, preview, idempotencyKey: original.id });
  const shared = await tool("memory_share", { roomId, version: v.id, hash: v.hash, grants: [grant, second.id] });
  assert(shared.partialQuote && shared.qualified && !shared.active);
  await tool("asset_decide", {
    assetId: shared.assetId,
    version: shared.id,
    hash: shared.hash,
    expectedRevision: shared.revision,
    action: "adopt",
    reason: "Checked the full signed record for these two readers",
  });
  const calls = [];
  const invoke = r.modules.call.bind(r.modules);
  r.modules.call = (actor, name, input, ...rest) => {
    const result = invoke(actor, name, input, ...rest);
    if (actor === reader) {
      const step = result.steps?.[0];
      const item = (step?.resources ?? result.entries)?.find((item) => item.version === shared.id);
      const row = {
        name,
        assigned: !!rest[1]?.assignment,
        inline: step && !!item,
        listed: step?.additionalResources?.some((i) => i.version === shared.id),
        excerpt: item?.partialQuote,
        matchedBy: result.matchedBy,
        offset: name === "keelbay_read" ? (input.offset ?? 0) : undefined,
        next: result.nextOffset,
        signature: result.text?.includes(signature),
        workRef: result.ref?.startsWith("quote:"),
      };
      log(row);
      calls.push(row);
      assert(!JSON.stringify(result).includes(hidden));
      if (item) {
        assert(!JSON.stringify(item).includes(signature));
        assert(!JSON.stringify(item).includes(grant));
      }
      if (row.workRef) assert(!JSON.stringify(result).includes(grant));
    }
    return result;
  };
  try {
    const { workId } = await tool("plan_set", {
      roomId,
      autoDispatch: true,
      idempotencyKey: topic,
      objective: "核对 " + topic + " 北岸门店的最终交接日和签发号。只做本地核对，不读写文件、不联网、不发消息。",
      steps: [
        {
          id: "terms",
          title: "依据房间获准的记录核实，提交日期和签发编号，并注明所用依据。",
          effect: "local",
          assignee: reader,
          produces: ["schedule"],
        },
        {
          id: "check",
          title: "Check the received schedule",
          effect: "local",
          assignee: reviewer,
          produces: ["finding"],
          inputs: [{ stepId: "terms", item: "schedule" }],
        },
      ],
    });
    const state = () => tool("work_get", { workId });
    const ledger = async (expected) => {
      const evidence = await tool("work_evidence", { workId });
      const a = evidence.attempts[0];
      log({ expected, actual: a.originals, declared: a.consumption?.resources, attempts: evidence.attempts.length });
      assert.deepEqual(a.originals, [{ version: shared.id, coverage: expected }]);
      for (const secret of [grant, second.id, hidden, signature]) assert(!JSON.stringify(evidence).includes(secret));
      return evidence;
    };
    const show = async (name, label, width) => {
      await page.setViewportSize({ width, height: 860 });
      await page.click("#openWork");
      await page.locator('[data-work="open"][value="' + workId + '"]').click();
      await page.locator("#workDialog [data-work=evidence]").click();
      const panel = page.locator("#workEvidence");
      await panel.locator("[data-work-resources] summary").first().click();
      await panel.getByText(label, { exact: false }).first().waitFor();
      const shown = await panel.innerText();
      for (const secret of [signature, hidden, grant, second.id]) assert(!shown.includes(secret));
      await panel.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
      const spill = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert(spill <= 1);
      log({ screen: name, width, spill, shown });
      await captureFrame(page, dir + name + width + ".png");
      await page.keyboard.press("Escape");
    };
    if (live) {
      for (let i = 0; i < 500 && adapter.isRunning(reader); i++) await sleep(350);
    } else {
      const initial = (await call(reader, "work_get", { workId })).steps[0];
      const material = inline
        ? initial.resources[0]
        : (
            await call(reader, "memory_search", {
              workId,
              attemptId: initial.current,
              ...(phraseQuery ? { query: phraseQuery } : { version: shared.id, query: "" }),
            })
          ).entries[0];
      const ref = material.refs[0];
      const send = (value) =>
        call(reader, "work_submit", {
          ...initial.submission.arguments,
          items: [{ name: "schedule", text: value }],
          usedResources: [shared.id],
        });
      const reject = async (coverage, label, width) => {
        await assert.rejects(send("2027-05-02"), /incomplete_original.*keelbay_read/);
        const evidence = await ledger(coverage);
        assert.equal(evidence.attempts.length, 1);
        assert(!evidence.attempts[0].consumption);
        const result = await state();
        assert(!result.steps[0].attempt.items && !result.steps[1].current);
        await show(coverage, label, width);
      };
      await reject("none", zh ? "未打开原件" : "Original not opened", 390);
      const first = await call(reader, "read", { ref });
      assert.equal(first.nextOffset, 8000);
      const last = await call(reader, "read", { ref, offset: first.nextOffset + 1 });
      assert(last.text.includes(signature) && last.nextOffset === null);
      await reject("partial", zh ? "已返回部分原件" : "Part of original returned", 320);
      const rest = await call(reader, "read", { ref: first.ref, offset: first.nextOffset });
      assert.equal(first.text + rest.text, text);
      await send(date + " " + signature);
    }
    const work = await state();
    const result = work.steps[0].attempt?.items?.[0]?.text;
    log({ provider, workId, state: work.state, result, statuses: work.steps.map((s) => s.status) });
    assert(result?.includes(date) && result.includes(signature));
    // A correct explanation may contrast the exception with the old schedule.
    // The stated final date must match. Inspect the complete wording as well.
    assert(![hidden, grant, second.id, "quote:"].some((secret) => result.includes(secret)));
    if (result.includes("2027-05-02")) {
      assert(result.includes("例外"));
      assert.match(result, /原定[^。\n]*2027-05-02/);
      assert(result.match(/最终交接日[^0-9]{0,16}(2027-05-\d{2})/)?.[1] === date);
    }
    assert(calls.some((c) => c.inline === inline && (inline || c.listed)));
    assert(calls.some((c) => c.excerpt));
    if (phraseQuery) assert(calls.some((c) => c.matchedBy === "topic_identifier" && c.excerpt));
    if (live) {
      assert(calls.some((c) => c.assigned && c.workRef && c.offset === 0 && c.next === 8000));
      assert(calls.some((c) => c.assigned && c.workRef && c.offset === 8000 && c.next === null && c.signature));
    }
    const evidence = await ledger("complete");
    assert.deepEqual(evidence.attempts[0].consumption?.resources, [shared.id]);
    const step = (await call(reviewer, "work_get", { workId })).steps[0];
    const bound = step.attempt.inputs[0];
    assert.equal(bound.text, result);
    assert.equal(bound.ref, work.steps[0].attempt.items[0].ref);
    await call(reviewer, "work_submit", {
      ...step.submission.arguments,
      items: [{ name: "finding", text: "Received " + bound.text }],
    });
    const final = await state();
    assert.equal(final.state, "awaiting_acceptance");
    await tool("work_accept", {
      workId,
      attemptIds: final.steps.map((s) => s.current),
      expectedRevision: 1,
      note: "Signed date and code match the reviewed record",
      idempotencyKey: "accept",
    });
    const accepted = await ledger("complete");
    assert.equal(accepted.acceptances[0].status, "active");
    assert.deepEqual(accepted.attempts[1].consumption.refs, [bound.ref]);
    assert(!accepted.attempts[1].consumption.resources?.length);
    for (const width of [390, 1360]) await show("verified", zh ? "已声明 · 已返回完整原件" : "Declared · Full original returned", width);
    await tool("context_revoke", { grantId: grant });
    assert.equal((await ledger("complete")).acceptances[0].status, "suspended");
    log({ accepted: true, afterRevocation: "suspended", binding: bound.ref, downstream: "matched" });
  } finally {
    r.modules.call = invoke;
    if (live) r.interrupt(reader);
  }
}
