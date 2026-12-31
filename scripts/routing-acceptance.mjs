// Production composer against a paired, isolated daemon and file inboxes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { captureFrame, runBrowser } from "./web-fixture.mjs";

if (process.argv.includes("--budgets")) await runBrowser(checkBudgets);
else await runBrowser(async ({ page, dir, owner, runtime, call }) => {
  const bus=runtime.bus;
  await page.click("[data-view=chat]");
  const message=page.locator("#messageInput"),target=page.locator("#sendTarget"),
    preview=page.locator("#wakePreview"), dialog=page.locator("#queryDialog");
  const requests=[];
  page.on("request", r=>{if(r.url().endsWith("/preview")) requests.push(r.postDataJSON())});
  const close=()=>dialog.locator(".dialog-close").click();
  const route=async(text, selected="room")=>{
    await target.selectOption(selected);
    await message.fill(text);
    return preview.innerText();
  };
  const inspect=async(name)=>{
    const state=await preview.evaluate(el=>({
      text:el.innerText,
      clipped:[...el.querySelectorAll("span")].filter(s=>s.clientWidth>0 && s.scrollWidth>s.clientWidth+1).map(s=>s.innerText),
      overflow:el.scrollWidth-el.clientWidth,
    }));
    await captureFrame(page, dir + name + ".png");
    console.log(JSON.stringify({name,...state}));
    return state;
  };
  const launch=async()=>{
    const before=bus.deliveries.length;
    await page.click("#previewQuery");
    await dialog.waitFor();
    assert.equal(bus.deliveries.length,before);
    return dialog.innerText();
  };
  const send=async(ids)=>{
    const receipt=page.waitForResponse(r=>r.url().endsWith("/send") && r.request().method()==="POST");
    await page.click("#sendButton");
    const res=await receipt, body=await res.json();
    assert(res.ok(),JSON.stringify(body));
    assert.deepEqual(body.deliveries.map(d=>d.recipientSessionId).sort(),ids.slice().sort());
    console.log(JSON.stringify({text:body.message.parts[0].text,deliveries:body.deliveries.map(d=>[d.recipientSessionId,d.state,d.reason])}));
    return body;
  };
  await page.setViewportSize({width:390,height:844});
  await route("Please check the statement");
  const initial=await inspect("lead");
  await route("@builder check the statement");
  const modal=await launch();
  console.log(JSON.stringify({request:requests.at(-1),modal:modal.slice(0,470)}));
  await close();
  await send(["s_builder"]);
  assert.equal(requests.at(-1).recipientSessionId,"s_builder");
  assert.deepEqual(initial.clipped,[]);
  assert.equal(initial.overflow,0);
  assert.match(initial.text,/@lead/);
  const both=await route("@builder @reviewer investigate @builder");
  assert.match(both,/@builder/);
  assert.match(both,/@reviewer/);
  for(const width of [320,390,1024,1360]){
    await page.setViewportSize({width,height:844});
    const state=await inspect("multiple"+width);
    assert.deepEqual(state.clipped,[]);
    assert.equal(state.overflow,0);
  }
  await launch();
  const picker=dialog.getByRole("combobox");
  await picker.selectOption("s_reviewer");
  await dialog.getByText(/@reviewer/).last().waitFor();
  assert.equal(requests.at(-1).recipientSessionId,"s_reviewer");
  await close();
  await send(["s_builder","s_reviewer"]);
  const sample = [
    "请核对。@builder 看原件，抄录邮箱 qa@lead.example 和示例 `@reviewer`。",
    "",
    "|清单行|托盘|计入依据|计入件数|",
    "|---|---|---|---|",
    "|1|WH-A|已签收 149 件，扣除破损 4 件|145|",
    "|2|WH-B|已签收 19 件，无破损，首次出现|19|",
    "|3|WH-B|重复托盘，排除|0|",
    "|4|WH-C|仍在途，尚未签收|0|",
  ].join("\n");
  const addressed = await route(sample);
  assert.match(addressed, /@builder/);
  assert.doesNotMatch(addressed, /@lead|@reviewer/);
  await launch();
  assert.equal(requests.at(-1).recipientSessionId, "s_builder");
  await close();
  const result = await send(["s_builder"]);
  const row = page.locator('#messages [data-id="' + result.message.id + '"]');
  const table = row.locator(".prose-table");
  await table.waitFor();
  assert.deepEqual(await row.locator(".mention-chip").allTextContents(), ["@builder"]);
  for (const width of [320,390,1360]) {
    await page.setViewportSize({width,height:844});
    await table.evaluate((el) => el.scrollIntoView({block:"center", behavior:"instant"}));
    await captureFrame(page,dir+"worksheet"+width+".png");
    const metrics = await table.evaluate(el => ({
      longestLabel: Math.max(...Array.from(el.querySelectorAll("th,td:nth-child(2)"), cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getClientRects().length;
      })),
      overflow: el.closest("#messages").scrollWidth - el.closest("#messages").clientWidth,
      tableOverflow: el.scrollWidth - el.clientWidth,
    }));
    console.log(JSON.stringify({width,...metrics}));
    assert.equal(metrics.longestLabel,1);
    assert.equal(metrics.tableOverflow,0);
    assert.equal(metrics.overflow,0);
  }
  const policy=async(mode)=>{
    await owner("/api/rooms/room_dev/wake-mode",{mode});
    await page.waitForFunction(value=>document.getElementById("wakeMode").value===value,mode);
  };
  await page.setViewportSize({width:320,height:844});
  await policy("swarm");
  await route("");
  assert.equal(await preview.innerText(), "");
  const quietRoom = await route("Keep this in the room");
  assert.equal(quietRoom.trim(), "No notification");
  assert.doesNotMatch(await page.locator("#composer").innerText(), /Open floor|Room history/i);
  assert.match(await launch(), /room history/i);
  await close();
  const mentioned = await route("@builder please verify");
  assert.match(mentioned, /@builder/);
  assert.doesNotMatch(mentioned, /Room history/i);
  await policy("manual");
  await route("@builder log only");
  const quiet=await inspect("silent");
  assert.match(quiet.text,/No notification/i);
  const count=requests.length;
  const logged=await launch();
  assert.match(logged,/room history/i);
  assert.equal(requests.length,count);
  await close();
  await send([]);
  const selected=await route("@reviewer targeted note","s_builder");
  assert.match(selected,/@builder/);
  assert.match(selected,/room history/i);
  assert(!selected.includes("@reviewer"));
  await inspect("targeted");
  await send(["s_builder"]);
  const history=await call("s_reviewer","search",{roomId:"room_dev",query:"targeted note"});
  assert.equal(history.matches.length,1);
  await owner("/api/rooms/room_dev/pause",{paused:true});
  await preview.getByText(/Room paused/i).waitFor();
  await route("While paused","s_builder");
  await inspect("paused");
  const held=await send(["s_builder"]);
  assert.equal(held.deliveries[0].reason,"room_paused");
  await owner("/api/rooms/room_dev/pause",{paused:false});
  await owner("/api/sessions/s_builder/communication",{enabled:false});
  await preview.getByText(/Muted/).waitFor();
  await route("Muted notice","s_builder");
  assert.equal((await send(["s_builder"])).deliveries[0].reason,"disabled");
  console.log(JSON.stringify({visibleToPeer:true,draftPreviewWakes:0,notifications:bus.deliveries.length}));
});

// Real owner editor, SQLite, the FileInbox, and the incremental snapshot path.
async function checkBudgets({ page, dir, owner, runtime }) {
  const edit = () => page.locator('#inspector [data-open-rules="room"]').click();
  const publish = async () => {
    const response = page.waitForResponse(r => r.url().endsWith("/room_dev/policy"));
    await page.click("#publishRules");
    const result = await response;
    assert.equal(result.status(), 200);
    await page.locator("#rulesDialog").waitFor({ state: "hidden" });
    return (await result.json()).policy;
  };
  const send = (id) => owner("/api/conversations/room_dev/send", {
    source: "agent", senderId: "p_lead", traceId: "cost_report",
    target: { kind: "participant", id: "p_builder" }, text: "Check row " + id,
    idempotencyKey: "usage_" + id,
  });
  const usage = async (label, count) => {
    const row = page.locator("#inspector .detail-row").filter({ hasText: label });
    await row.getByText(count, { exact: true }).waitFor();
  };
  await edit();
  await page.fill("#roundBudget", "90");
  await page.fill("#wakeupBudget", "90");
  await page.fill("#messageBudget", "1001");
  assert(await page.locator("#publishRules").isDisabled());
  await page.fill("#messageBudget", "52");
  await page.fill("#rulesEditor", "Check the approved cost sheet.");
  await page.click("#insertFrontmatter");
  const header = await page.inputValue("#rulesEditor");
  assert.match(header, /agent_messages_per_minute: 52/);
  const rate = page.locator("#messageBudget");
  assert(!await rate.isEditable());
  await page.fill("#rulesEditor", header.replace("minute: 52", "minute: 51"));
  assert.equal(await rate.inputValue(), "51");
  await page.fill("#rulesEditor", "Remove the header.");
  assert(await rate.isEditable());
  assert.equal(await rate.inputValue(), "52");
  await rate.fill("900");
  await page.fill("#rulesEditor", header);
  assert.equal(await rate.inputValue(), "52");
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 320 ? 680 : width === 390 ? 844 : 930 });
    const dialog = page.locator("#rulesDialog");
    await dialog.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await captureFrame(page, dir + "policy" + width + ".png");
  }

  const policy = await publish();
  assert.equal(policy.agentMessagesPerMinute, 52);
  for (let id = 1; id <= 52; id++) await send(id);
  await page.click("[data-view=chat]");
  await usage("AI messages, last minute", "52 / 52");
  await usage("Wake-ups in this thread", "52 / 90");
  const rows = page.locator('article[data-id^="msg_usage_"]');
  assert.equal(await rows.count(), 50);
  await captureFrame(page, dir + "usage.png");
  await page.click("[data-view=flow]");
  const timers = page.locator("#deliveryBoard [data-countdown]");
  const deadlines = () => timers.evaluateAll(els => els.map(el => Number(el.dataset.countdown)));
  const first = await send(53);
  await timers.first().waitFor();
  const initial = Date.parse(first.deliveries[0].nextAttemptAt);
  assert.deepEqual(await deadlines(), [initial]);
  const later = await send(54);
  await timers.nth(1).waitFor();
  const revised = Date.parse(later.deliveries[0].nextAttemptAt);
  assert(revised > initial);
  assert.deepEqual(await deadlines(), [revised, revised]);
  await page.locator("#flowCount").filter({ hasText: "50 of 54 messages loaded" }).waitFor();
  assert.match(await page.locator("#deliveryBoard").innerText(), /52\s*Delivered/);
  await captureFrame(page, dir + "holds.png");
  await page.click("[data-view=chat]");
  await page.click('[data-load-older="room_dev"]');
  await rows.nth(53).waitFor();
  await usage("AI messages, last minute", "54 / 52");
  await usage("Wake-ups in this thread", "54 / 90");
  await edit();
  await page.fill("#rulesEditor", "Use the revised cost sheet.");
  await page.fill("#messageBudget", "54");
  await publish();
  await usage("AI messages, last minute", "54 / 54");
  assert.equal(runtime.bus.deliveries.filter(d => d.state === "submitted").length, 54);
  for (const delivery of runtime.bus.deliveries.slice(-2))
    assert.match(runtime.bus.contextSnapshots.get(delivery.id).query, /Use the revised cost sheet/);
  console.log(JSON.stringify({ initial, revised, messages: await rows.count(), delivered: 54 }));
  await checkSeatRelease({ page, dir, owner, runtime });
}

// Delay only the first write. Both envelopes still go through FileInbox.
// There is no native turn ending, manual retry or artificial ready event.
async function checkSeatRelease({ page, dir, owner, runtime }) {
  await owner("/api/rooms/room_dev/policy", { maxConcurrent: 1, agentMessagesPerMinute: 100 });
  await page.click("[data-view=flow]");
  const { inbox, bus, store } = runtime;
  const inject = inbox.inject;
  const pause = Promise.withResolvers();
  let calls = 0;
  inbox.inject = async function (...args) {
    if (++calls === 1) await pause.promise;
    return inject.apply(this, args);
  };
  const action = {
    roomId: "room_dev", text: "Check invoice S193", to: ["builder", "reviewer"], idempotencyKey: "S193",
  };
  const post = () => owner("/api/agent/s_lead/send", action);
  const response = post();
  const board = page.locator("#deliveryBoard");
  const seats = page.locator("#inspector .detail-row").filter({ hasText: "Seats in use" });
  try {
    const queued = board.locator(".board-item.queued").filter({ hasText: action.text });
    await queued.waitFor();
    assert.match(await queued.innerText(), /seat|free|working at once/i);
    await seats.getByText("1 / 1", { exact: true }).waitFor();
    assert.equal(calls, 1);
    assert.equal(bus.deliveries.at(-1).reason, "seats");
    await captureFrame(page, dir + "occupied.png");
  } finally {
    pause.resolve();
    inbox.inject = inject;
  }
  const { message, deliveries } = await response;
  assert.deepEqual(deliveries.map(d => d.state), ["submitted", "submitted"]);
  await board.getByText("No pending deliveries.", { exact: true }).waitFor();
  assert.match(await board.innerText(), /56\s*Delivered/);
  await seats.getByText("0 / 1", { exact: true }).waitFor();
  await captureFrame(page, dir + "released.png");
  assert.equal((await post()).message.id, message.id);
  const written = deliveries.map(d => {
    const rows = store.submissions.history(d.id);
    const receipts = bus.receiptsForDelivery(d.id).filter(r => r.proofLevel === "written");
    assert.equal(rows.length, 1);
    assert.equal(receipts.length, 1);
    const body = readFileSync(receipts[0].nativeMessageId, "utf8");
    assert.equal(body, bus.contextSnapshots.get(d.id).query);
    assert(body.includes(action.text));
    assert.equal(createHash("sha256").update(body).digest("hex"), rows[0].payload_hash);
    return d.recipientSessionId;
  });
  assert.deepEqual(written.sort(), ["s_builder", "s_reviewer"]);
  console.log(JSON.stringify({ written, afterReplay: bus.deliveries.length, board: await board.innerText() }));
}

// Two genuine editors keep their own draft and compare-and-swap revision.
await runBrowser(async ({ page, dir, owner }) => {
  const other = await page.context().newPage();
  try {
    await other.goto(page.url());
    for (const tab of [page, other]) {
      await tab.click("#roomMoreMenu > summary");
      await tab.click("#roomRules");
    }
    const policy = "/api/rooms/room_dev/policy";
    const save = async (tab, value) => {
      await tab.fill("#rulesEditor",value);
      const response = tab.waitForResponse(r => r.url().endsWith(policy));
      await tab.click("#publishRules");
      return (await response).status();
    };
    assert.equal(await save(page,"Check amounts before sending"),200);
    assert.equal(await save(other,"Summarize exceptions first"),409);
    await other.locator("#rulesPolicy[role=alert]").waitFor();
    assert.equal(await other.locator("#rulesEditor").inputValue(),"Summarize exceptions first");
    await captureFrame(other,dir+"rules-conflict.png");
    await other.keyboard.press("Escape");
    await other.reload();
    await other.click("#roomMoreMenu > summary");
    await other.click("#roomRules");
    assert.equal(await other.locator("#rulesEditor").inputValue(),"Check amounts before sending");
  } finally {
    await other.close();
  }
  await owner("/api/rooms/room_dev/members/p_reviewer/leave",{});
  await page.locator('#inspector [data-inspect-session="s_reviewer"]').waitFor({state:"detached"});
  await page.click("#roomMoreMenu > summary");
  await page.click("#addMember");
  await page.selectOption("#joinHistory","none");
  const membership = page.waitForResponse(r => r.url().endsWith("/room_dev/members"));
  await page.click('#membersDialog [data-add-session="s_reviewer"]');
  assert.equal((await (await membership).json()).historyScope,"none");
  await page.keyboard.press("Escape");
  const badge = page.locator('#inspector [data-inspect-session="s_reviewer"]');
  await badge.waitFor();
  assert.match(await badge.innerText(),/no history/i);
  // Scroll the desktop shelf before switching layout. Opening the
  // overlay must bring Close back on-screen without a scroll or a tap.
  await page.setViewportSize({width:1280,height:620});
  await page.locator("#inspector").evaluate(el => { el.scrollTop = el.scrollHeight; });
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    await page.click("#showInspector");
    const close = page.locator("#inspector [data-close-inspector]");
    await close.waitFor();
    await page.locator("#inspector").evaluate(el => { el.scrollTop = el.scrollHeight; });
    const bounds = await close.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 844, JSON.stringify(bounds));
    assert.ok(await page.locator(".inspector-shade").isVisible());
    await captureFrame(page,dir+"room-access-"+width+".png");
    if (width === 390) await close.click();
    else await page.keyboard.press("Escape");
    await page.locator("#inspector").waitFor({state:"hidden"});
  }
});
