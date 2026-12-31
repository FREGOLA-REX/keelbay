// See web-fixture.mjs for the isolated production-browser environment.
import { settlementMethod } from "./verification/practice-fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { runBrowser } from "./web-fixture.mjs";
const joint = process.argv.includes("--joint");
await runBrowser(async ({ page, dir, runtime, owner, tool, call, ui, click, errors, resources }) => {
  await page.click("[data-view=chat]");
  await page.evaluate(() => {
    window.timings = {};
    const box = document.querySelector("#messages");
    new MutationObserver(() => {
      const texts = box.innerText.match(/burstmsg[0-9]+x/g) || [];
      for (const t of texts) window.timings[t] ??= Date.now();
    }).observe(box, { childList: true, subtree: true, characterData: true });
  });
  const sendTimes = {};
  let renderedDuringBurst = 0;
  for (let i = 0; i < 45; i++) {
    if (i === 35) renderedDuringBurst = await page.evaluate(() => Object.keys(window.timings).length);
    const text = "burstmsg" + i + "x";
    sendTimes[text] = Date.now();
    await owner("/api/conversations/room_dev/send", { text });
    await page.waitForTimeout(44);
  }
  await page.waitForTimeout(380);
  const times = await page.evaluate(() => window.timings);
  const lag = Object.entries(sendTimes)
    .map(([key, t]) => times[key] - t)
    .sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      observations: Object.keys(times).length,
      renderedDuringBurst,
      p50: lag[22],
      p95: lag[42],
      max: lag.at(-1),
    }),
  );
  assert.equal(Object.keys(times).length, 45);
  assert(renderedDuringBurst > 0, "Continuous messages must not starve rendering");
  let outstanding = 0,
    max = 0;
  await page.route("**/api/snapshot", async (route) => {
    max = Math.max(max, ++outstanding);
    await page.waitForTimeout(240);
    outstanding--;
    await route.continue();
  });
  for (let i = 0; i < 8; i++) {
    await owner("/api/conversations/room_dev/send", { text: "slow-burst-" + i });
    await page.waitForTimeout(70);
  }
  await page.locator("#messages").getByText("slow-burst-7", { exact: true }).waitFor();
  await page.waitForTimeout(480);
  assert.equal(max, 1);
  console.log(JSON.stringify({ slowSnapshotConcurrency: max, latest: "slow-burst-7" }));
  await page.unroute("**/api/snapshot");
  const previousDeliveries = runtime.bus.deliveries.length;
  const room = await owner("/api/rooms", { title: "Refund authority" });
  await owner("/api/conversations/" + room.id + "/send", {
    text: "Refund amounts are integer cents in v1, decimal yuan in v2.",
  });
  await page.reload();
  await page.click("#openContext");
  const ready = async () => ui.locator("#contextBody:not([inert])").waitFor();
  const tab = async (t) => {
    await ui.locator('[data-tab="' + t + '"]').click();
    await ready();
  };

  const learn = async (op) => {
    await ui
      .locator('[data-learning="' + op + '"]')
      .first()
      .click();
    await ready();
  };

  const { teamFixture } = await import("./team-fixture.mjs");
  const post = (p, b) => owner("/api/" + p, b);
  const startSettings = async () => {
    await tab("learning");
  if (!await ui.locator("[data-settings]").isVisible()) await ui.locator("[data-setup-learning]").click();
    await ui.locator("[name=enabled][value=team]").check();
    if (joint) await ui.locator("[name=enabled][value=individual]").check();
    await ui.locator("[name=dailySteps]").fill(joint ? "7" : "4");
    await ui.locator("[name=idleSeconds]").fill("1");
    await ui.getByText("Save settings").click();
    await ready();
  };
  const sample = await teamFixture(post, "s_reviewer", undefined, 4, joint ? "ui" : false, true);
  await startSettings();
  let check;
  if (joint) {
    await ui.getByText("Write a method", { exact: true }).click();
    const skill = ui.locator("form[data-individual]");
    assert.equal(await skill.locator("[name=field], [name=format], [name=sections]").count(), 0);
    assert.equal(await skill.locator("[name=grants]").count(), sample.checkTraining.length + sample.checkCases.length);
    assert.equal(await skill.locator("[name^=label-]").count(), sample.checkTraining.length);
    await skill.locator("[name=room]").selectOption("room_dev");
    await skill.locator("[name=topic]").fill("refund");
    for (const [index, id] of sample.checkTraining.entries()) {
      await skill.locator('[name=grants][value="' + id + '"]').check();
      await skill.locator('[name="label-' + id + '"]').selectOption(index === 0 ? "pass" : "flag");
    }
    await ui.screenshot({ path: dir + "check.png" });
    const body = settlementMethod(true);
    for (const key of ["instructions","applies","excludes"])
      await skill.locator("[name="+key+"]").fill(body[key]);
    for (const key of ["principle","except","verify","stop"])
      await skill.locator("[name="+key+"]").fill(body.rules[0][key]);
    await skill.locator("[name=reference]").fill(body.references[0].body);
    await skill.locator("[data-verifier-field] > summary").click();
    await skill.locator("[name=verifier]").fill(JSON.stringify(body.verifier));
    await skill.getByText("Propose method").click();
    await ready();
    check = (await tool("learning_overview")).versions[0];
    assert.deepEqual(JSON.parse(check.content).verifier.checks, [
      { field: "amount", format: "money" },
      { field: "currency", format: "nonempty" },
    ]);
  }
  await ui.getByText("Learn from team reviews").click();
  const form = ui.locator("[data-team]");
  assert.equal(await form.locator("[name=author], [name=reviewer], [name=keyword], [name=prefer]").count(), 0);
  await form.locator("[name=room]").selectOption("room_dev");
  if (joint) await form.locator("[name=reviewCheck]").selectOption(check.id);
  assert.equal(await form.locator("[name=grants]").count(), sample.training.length + sample.cases.length);
  for (const id of sample.training) await form.locator('[name=grants][value="' + id + '"]').check();
  await form.locator("[name=topic]").fill("refund");
  await form.locator("[data-policy-editor] summary").click();
    await form.locator("[name=policy]").fill(JSON.stringify(sample.policy));
  await ui.screenshot({ path: dir + "propose.png" });
  await form.getByText("Suggest an improvement").click();
  await ready();
  await learn("report");
  const candidate = (await tool("learning_overview")).versions[0];
  assert.equal(candidate.kind, "team");
  assert.deepEqual(JSON.parse(candidate.content), sample.policy);
  assert.equal(candidate.qualified, false);
  assert.equal(await ui.locator("[data-learning=adopt]").count(), 0);
  const card = (v) => ui.locator('[data-version="' + v.id + '"]');
  const queue = async (v, ids) => {
    const cases = card(v).locator("[data-evaluate]");
    assert.equal(await cases.locator("[name=grants]").count(), ids.length);
    for (const g of ids) await cases.locator('[name=grants][value="' + g + '"]').check();
    await cases.getByText("Queue evaluation").click();
    await ready();
    const until = Date.now() + 25000;
    let result;
    do {
      await page.waitForTimeout(1000);
      result = (await tool("learning_overview")).versions.find((x) => x.id === v.id);
    } while (!result.qualified && Date.now() < until);
    assert.equal(result.qualified, true);
    await learn("refresh");
    await learn("report");
  };
  if (joint) {
    assert.equal(candidate.companion.version, check.id);
    assert.equal(await card(candidate).locator("[data-evaluate]").count(), 0);
    await card(candidate).getByText("View linked skill").click();
    await ready();
    await card(check).locator("[data-learning=report]").click();
    await ready();
    await queue(check, sample.checkCases);
    assert.equal(await ui.locator("[data-learning=adopt]").count(), 0);
  }
  await queue(candidate, sample.cases);
  await ui.getByText("Per-case results").click();
  await ui.locator(".evaluation-report").screenshot({ path: dir + "evaluation.png" });
  assert((await ui.innerText()).includes("Proposed collaboration · 4 / 4"));
  if (joint) {
    assert((await ui.innerText()).includes("New routing alone · 2 / 4"));
    assert((await ui.innerText()).includes("New reviewer check alone · 3 / 4"));
    assert((await ui.innerText()).includes("flagged"));
    assert.equal(await card(check).locator("[data-learning=adopt]").count(), 0);
  }
  await card(candidate).locator("[name=reason]").fill("Reviewed protected cases.");
  await learn("adopt");
  if (joint) {
    assert((await tool("learning_overview")).versions.every((v) => v.active));
    await ui.getByText("Write a method", { exact: true }).click();
    const skill = ui.locator("form[data-individual]");
    await skill.locator("[name=base]").selectOption(check.id);
    assert.equal(await skill.locator("[name=grants]").count(), sample.checkTraining.length);
    for (const [index, id] of sample.checkTraining.entries()) {
      assert(await skill.locator('[name=grants][value="' + id + '"]').isChecked());
      assert.equal(await skill.locator('[name="label-' + id + '"]').inputValue(), index ? "flag" : "pass");
    }
    await ui.getByText("Write a method", { exact: true }).click();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await ui.getByText("Use this team").click();
  const launch = ui.locator("form[data-launch]");
  await launch.locator("[name=objective]").fill("refund legacy conversion");
  await launch.locator("[name=situation]").selectOption("0");
  assert.equal(await launch.locator("[name=auto]").count(), 0);
  await launch.getByText("Preview assignments").click();
  await ready();
  assert.equal(runtime.bus.deliveries.length, previousDeliveries);
  await launch.locator("[name=objective]").fill("refund legacy 1002 cents to yuan");
  assert.equal(await launch.locator("[name=confirm]").count(), 0);
  await launch.getByText("Preview assignments").click();
  await ready();
  if (joint) assert((await launch.innerText()).includes("linked reviewer check"));
  assert(!/usedResources|named text item|original ref|keelbay_/.test(await launch.innerText()));
  await ui.screenshot({ path: dir + "mobile.png" });
  const widths = await ui.evaluate((el) => [el.clientWidth, el.scrollWidth]);
  assert.equal(widths[0], widths[1]);
  await launch.locator("[name=confirm]").click();
  const modal = page.locator("#deliveryView");
  await modal.getByText("refund legacy 1002 cents to yuan").first().waitFor();
  assert.equal(await page.locator("#workDialog").count(), 0, "workDialog is retired");
  const workId = (await tool("work_list", { roomId: "room_dev" }))[0].workId;
  assert.equal(runtime.bus.deliveries.length, previousDeliveries + 2);
  const expected = joint ? JSON.stringify({ amount: "10.02", currency: "CNY" }) : "10.02";
  for (const [actor, answer] of [
    ["s_builder", expected],
    ["s_lead", joint ? '{"amount":"10.02","currency":"USD","currency":"CNY"}' : "1002"],
  ]) {
    const w = await call(actor, "work_get", { workId });
    assert.equal(w.steps.length, 1);
    assert(!w.steps[0].resources);
    await call(actor, "work_submit", {
      workId,
      attemptId: w.steps[0].current,
      idempotencyKey: actor,
      items: [{ name: "answer", text: answer }],
    });
  }
  const reviewer = (await call("s_reviewer", "work_get", { workId })).steps[0];
  const consumed = reviewer.attempt.inputs.map((i) => i.ref);
  const guide = JSON.parse(reviewer.resources[0].content);
  assert.equal(guide.recommended, consumed[joint ? 0 : 1]);
  if (joint) {
    assert.deepEqual(guide.flagged, [consumed[1]]);
    assert.equal(guide.reviewCheck, check.id);
    assert.deepEqual(
      reviewer.resources.map((r) => r.version),
      [candidate.id, check.id],
    );
  }
  if (joint) {
    const report = () => tool("individual_report", { version: check.id });
    assert.equal((await report()).activity.calls, 0);
    for (const [index, input] of reviewer.attempt.inputs.entries()) {
      const result = await call("s_reviewer", "individual_review", {
        workId,
        attemptId: reviewer.current,
        version: check.id,
        draft: input.text,
      });
      assert.equal(result.verdict, index ? "flag" : "pass");
    }
    assert.deepEqual((await report()).activity, { calls: 2, checked: 1, declaredWithCheck: 0, acceptedWithCheck: 0 });
  }
  await call("s_reviewer", "work_submit", {
    workId,
    attemptId: reviewer.current,
    idempotencyKey: "final",
    items: [
      { name: "selection", text: consumed[0] },
      { name: "rationale", text: "1002 cents / 100 = 10.02" },
    ],
    consumed,
    usedResources: reviewer.resources.map((r) => r.version),
  });
  if (joint) {
    // Model an older, unscored delivery in this disposable database. The
    // reviewer selection is a fact even when the old screening is unknown.
    const db = new DatabaseSync(runtime.paths.db);
    const update = db.prepare("UPDATE supplies SET flagged_refs=? WHERE version=? AND attempt_id=?");
    const snapshot = db.prepare("SELECT flagged_refs FROM supplies WHERE version=? AND attempt_id=?")
      .get(candidate.id, reviewer.current).flagged_refs;
    assert.deepEqual(JSON.parse(snapshot), [consumed[1]]);
    try {
      update.run(null, candidate.id, reviewer.current);
      await page.click("#roomMoreMenu > summary");
      await page.click("#dlvRefreshBtn");
      const outcome = modal.locator("[data-team-outcome]");
      await outcome.getByText(/original recommendation could not be verified/).waitFor();
      assert((await outcome.innerText()).includes(expected));
      assert.equal(await outcome.locator("[data-comparison]").count(), 0);
      assert.doesNotMatch(await outcome.innerText(), /All answers passed|agreed with|No answer was recommended/);
      await outcome.screenshot({ path: dir + "unverified.png" });
    } finally {
      update.run(snapshot, candidate.id, reviewer.current);
      db.close();
    }
  }
  await page.click("#roomMoreMenu > summary");
  await page.click("#dlvRefreshBtn");
  if (joint) {
    await modal
      .locator("[data-team-outcome]")
      .getByText(/Flagged/)
      .waitFor();
    assert(!(await modal.innerText()).includes(check.id));
    await modal.locator("[data-review-versions] summary").click();
    assert((await modal.innerText()).includes(check.id));
    await modal.locator("[data-review-versions] summary").click();
  }
  assert(!(await modal.innerText()).includes(consumed[0]));
  await modal.locator("[data-comparison] summary").click();
  const pending = await tool("team_report", { version: candidate.id });
  assert.equal(pending.activity.reviewed, 1);
  assert.equal(pending.activity.declared, 1);
  assert.equal(pending.activity.scored, 0);
  assert.equal(pending.activity.recent[0].result, "unscored");
  await modal.locator("[name=expected]").fill(expected);
  await click("score");
  await modal.getByText("Reviewer chose a matching answer", { exact: true }).waitFor();
  await modal.locator("[data-review-versions] summary").click();
  await modal
    .getByText(joint ? /Recommendation loss 0 · Selection loss 0/ : /Recommendation loss 1 · Selection loss 0/)
    .waitFor();
  await modal.locator("[data-review-versions] summary").click();
  await modal.screenshot({ path: dir + "outcome.png" });
  const workWidth = await modal.evaluate((el) => [el.clientWidth, el.scrollWidth]);
  assert.equal(workWidth[0], workWidth[1]);
  await modal.locator('[data-work-field="note"]').fill("Verified the conversion.");
  await click("accept");
  await modal.getByText(/Accepted · Verified/).waitFor();
  await click("evidence");
  const evidencePanel = modal.locator('[data-work-field="evidence"]');
  await evidencePanel.locator("[data-work-resources]").waitFor();
  const marks = evidencePanel.locator("[data-input-format]");
  if (joint) {
    // The two originals share a name. Match the check on each exact input,
    // independently of the selection, declared use and posted rationale.
    const rows = evidencePanel.locator("[data-input-coverage]");
    assert.equal(await rows.count(), 2);
    assert.deepEqual(await marks.evaluateAll(nodes => nodes.map(el => el.dataset.inputFormat)), ["pass", "flag"]);
    assert.match(await rows.first().innerText(), /Format passed/);
    assert.match(await rows.last().innerText(), /Format flagged/);
    assert.match(await evidencePanel.innerText(), /Inputs · 1 passed · 1 flagged/);
    assert.match(await evidencePanel.innerText(), /Verify values and claims against the originals/);
    assert.match(await evidencePanel.innerText(), /No matching check on record for 2 of 2 outputs/);
  } else {
    assert.equal(await marks.count(), 0);
    assert.equal(await evidencePanel.locator(".work-check-scope").count(), 0);
  }
  const log = modal.locator("[data-work-resources]");
  await log.locator("summary").click();
  assert((await log.innerText()).includes(joint ? "2 supplied · 2 declared" : "1 supplied · 1 declared"));
  assert((await log.innerText()).includes(candidate.id));
  if (joint) assert((await log.innerText()).includes(check.id));
  await modal.locator('[data-work-field="evidence"]').scrollIntoViewIfNeeded();
  await modal.screenshot({ path: dir + "evidence.png" });
  const reads = modal.locator("[data-work-reads]");
  await reads.locator(":scope > summary").click();
  const rows = reads.locator(".work-receipt");
  assert.equal(await rows.count(), (await tool("work_evidence", { workId })).reads.length);
  const first = rows.filter({ hasText: "Reviewer ·" }).first();
  await first.locator("summary").click();
  const text = await first.innerText();
  assert(text.includes(consumed[0]) && text.includes("SHA-256") && text.includes(reviewer.current));
  await first.scrollIntoViewIfNeeded();
  await modal.screenshot({ path: dir + "receipt.png" });
  assert.deepEqual(await modal.evaluate((el) => [el.clientWidth, el.scrollWidth]), workWidth);
  const final = await tool("team_report", { version: candidate.id });
  assert.deepEqual(final.observations, { supplied: 1, declared: 1, accepted: 1 });
  assert.equal(final.activity.scored, 1);
  assert.equal(final.activity.acceptedScored, 1);
  assert.equal(final.activity.corrected, Number(!joint));
  const receiptCount = (await tool("work_evidence", { workId })).reads.length;
  const deliveryCount = runtime.bus.deliveries.length;
  await page.click("#openContext");
  await tab("learning");
  await learn("report");
  const actual = card(candidate).locator(".actual-work");
  await actual.locator("summary").click();
  await actual
    .getByText(joint ? "Reviewer selected a matching answer" : "Reviewer corrected the recommendation")
    .waitFor();
  assert(!(await actual.innerText()).includes(workId));
  if (joint) {
    await card(check).locator("[data-learning=report]").click();
    await ready();
    const stats = card(check).locator(".actual-work");
    await stats.getByText(/2 check calls/).waitFor();
    const details = (await tool("individual_report", {version:check.id})).activity;
    assert.deepEqual(details.checkedInputs, { passed: 1, flagged: 1, unconfirmed: 0 });
    assert.deepEqual(details.checkedOutputs, { passed: 0, flagged: 0, unconfirmed: 2 });
    const evidence = await tool("work_evidence", {workId});
    const applied = evidence.attempts.find(a=>a.id===reviewer.current).checks[0];
    assert.deepEqual(applied.inputs, consumed.map((ref, i)=>({ref,verdict:i?"flag":"pass"})));
    assert.deepEqual(applied.outputs, []);
    await stats.getByText("Reviewed inputs").waitFor();
    await stats.getByText("Accepted outputs").waitFor();
    console.log(JSON.stringify({ checkedInputs: details.checkedInputs, checkedOutputs: details.checkedOutputs }));
    await stats.screenshot({ path: dir + "checks.png" });
  }
  for (const width of [1360, 320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await actual.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.equal(overflow, 0);
    await actual.screenshot({ path: dir + "actual-" + width + ".png" });
    console.log(JSON.stringify({ width, overflow }));
  }
  assert.equal((await tool("work_evidence", { workId })).reads.length, receiptCount);
  const entry = actual.locator("[data-learning=work]");
  await entry.focus();
  await page.keyboard.press("Enter");
  await modal.locator('[data-work-id="' + workId + '"][data-status=active]').waitFor();
  await modal.locator("[data-team-outcome]").getByText("Reviewer chose a matching answer").waitFor();
  await modal.locator(".output-source").first().locator("summary").click();
  assert.equal(await modal.locator(".original-copy").first().innerText(), expected);
  assert.equal(runtime.bus.deliveries.length, deliveryCount);
  console.log(JSON.stringify({ activity: final.activity, original: expected, extraDeliveries: 0 }));
  if (joint) {
    await page.click("#openContext");
    await tab("learning");
    const decide = async (op) => {
      await card(candidate).locator("[name=reason]").fill("Check both versions together");
      await learn(op);
    };
    await decide("undo");
    assert((await tool("learning_overview")).versions.every((v) => v.status === "retired" && !v.active));
    assert.equal((await tool("work_get", { workId })).state, "blocked");
    const retired = await tool("team_report", { version: candidate.id });
    assert.equal(retired.observations.declared, 1);
    assert.equal(retired.activity.scored, 0);
    assert.deepEqual(retired.activity.recent, []);
    await decide("rollback");
    assert.deepEqual((await tool("team_report", { version: candidate.id })).activity, final.activity);
    assert((await tool("learning_overview")).versions.every((v) => v.active));
    assert.equal((await tool("work_get", { workId })).state, "completed");
  }
  await tool("context_revoke", { grantId: sample.cases.at(-1) });
  if (joint) {
    await learn("refresh");
    assert.equal(await ui.locator("[data-state=suspended]").count(), 2);
    await ui.screenshot({ path: dir + "suspended.png" });
    await card(candidate).locator("[name=reason]").fill("Remove both after evidence revocation");
    await learn("withdraw");
    assert((await tool("learning_overview")).versions.every((v) => v.status === "withdrawn" && !v.active));
    assert.equal((await tool("work_get", { workId })).state, "blocked");
  } else {
    await page.click("#roomMoreMenu > summary");
    await page.click("#dlvRefreshBtn");
    await modal.getByText("blocked").first().waitFor();
    assert.equal(await modal.locator("[data-team-outcome]").count(), 0);
    await page.click("#openContext");
    await tab("learning");
    await ui.locator("[data-state=suspended]").waitFor();
  }
  assert.equal(await ui.locator("[data-launch]").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      stages: [
        "propose",
        "evaluate",
        "adopt",
        "preview",
        "edit",
        "start",
        "two answers",
        joint ? "apply reviewer check" : "overrule",
        "score",
        "accept",
        ...(joint ? ["undo", "restore both", "revoke", "withdraw both"] : ["revoke"]),
      ],
      widths,
      workWidth,
      errors,
      controls: final.comparisons,
      observations: final.observations,
    }),
  );
  console.log(JSON.stringify({ assets: resources() }));
});
