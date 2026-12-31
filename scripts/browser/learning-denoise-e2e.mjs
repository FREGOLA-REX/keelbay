// Chrome E2E: Learning tab denoising — sample sufficiency transparency,
// scope-grouped collapsible pending suggestions with deferral toggle (preserving direct visibility
// of [data-versions="memory"] and [data-versions="evolution"]), and zero coupling between Room Auto
// and paused / --off Learning.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { captureFrame, runBrowser, zh } from "../web-fixture.mjs";

// ── Part 1: Pure auto-delivered workspace + pending suggestions + evolution paused ──
await runBrowser(async ({ page, dir, ui, tool, call, runtime }) => {
  const roomId = "room_dev";
  const lead = "s_lead";
  const worker = "s_builder";
  const badStatuses = [];
  page.on("response", (res) => {
    if (res.url().includes("/api/") && res.status() >= 400) {
      badStatuses.push(`${res.status()} ${res.url()}`);
    }
  });

  // Enable memory + individual + team (zero external model calls!)
  const curPol = (await tool("learning_overview")).policy;
  await tool("learning_configure", {
    expectedRevision: curPol.revision,
    enabled: ["memory", "individual", "team"],
    autoCapture: true,
    dailySteps: 80,
    idleSeconds: 60,
    paused: false,
  });

  // 1) Create 3 pure auto-delivered works, submit all 3, and read their delivery notices (0 formal acceptances!)
  const deliveredIds = [];
  for (let i = 1; i <= 3; i++) {
    const w = await tool("work_start", {
      roomId,
      assignee: worker,
      objective: `Auto delivered invoice batch ${i}`,
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["result"],
      idempotencyKey: `f3-learn-auto-${i}`,
    });
    await call(worker, "work_submit", {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "result", text: `Clean auto-delivered summary ${i}.` }],
      idempotencyKey: `f3-learn-sub-${i}`,
    });
    deliveredIds.push(w.workId);
  }

  // Click delivery notice / open details to mark read (still 0 formal acceptances!)
  const notifs = (await tool("work_notifications")).notifications;
  assert.equal(notifs.length, 3);
  for (const n of notifs) {
    await tool("work_notification_read", { deliveryId: n.deliveryId });
  }
  for (const id of deliveredIds) {
    assert.equal((await tool("work_get", { workId: id })).accepted, undefined);
  }

  // 2) Seed pending candidate suggestions across multiple scopes (room + project + workspace)
  //    PLUS an active memory & an evolution candidate so memory/evolution cards stay directly visible!
  const proj = await tool("project_set", { title: "Settlement Project", sources: [roomId] });
  const sendGrant = async (text, objective, projectId) => {
    const { message } = await runtime.bus.send({
      conversationId: roomId,
      senderId: "user",
      source: "user",
      text,
      target: { kind: "participant", id: "user" },
      idempotencyKey: randomBytes(12).toString("hex"),
    });
    const row = (await tool("search", { roomId, query: "" })).matches.find((m) => m.messageId === message.id);
    const selection = {
      source: roomId,
      refs: [row.ref],
      recipient: worker,
      allowLearning: true,
      objective,
      ...(projectId ? { projectId } : {}),
    };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: message.id })).id;
  };

  const gRoom = await sendGrant("Room rule: always quote invoice currency explicitly.", "room cand");
  const gProj = await sendGrant("Project rule: keep ledger cents as integers.", "proj cand", proj.id);
  const gWs = await sendGrant("Workspace rule: never modify production credentials.", "ws cand");
  const gEvo = await sendGrant("Skill rule: include summary and checks headings.", "evo cand");

  const vActive = await tool("memory_propose", {
    topic: "Active Room Note",
    kind: "fact",
    scope: { kind: "room", id: roomId },
    grants: [gRoom],
    content: "Always quote invoice currency explicitly.",
  });
  await tool("asset_decide", {
    assetId: vActive.assetId,
    version: vActive.id,
    hash: vActive.hash,
    expectedRevision: vActive.revision,
    action: "adopt",
    reason: "Seed active memory",
  });

  const vCandProj = await tool("memory_propose", {
    topic: "Project Integer Cents",
    kind: "decision",
    scope: { kind: "project", id: proj.id },
    grants: [gProj],
    content: "Keep ledger cents as integers.",
  });
  const vCandWs = await tool("memory_propose", {
    topic: "Workspace Credential Boundary",
    kind: "pitfall",
    scope: { kind: "workspace" },
    grants: [gWs],
    content: "Never modify production credentials.",
  });
  const vCandEvo = await tool("individual_propose", {
    scope: { kind: "room", id: roomId },
    topic: "Structured Report Skill",
    grants: [gEvo],
    method: {
      kind: "playbook",
      applies: "Audit summaries",
      excludes: "One-line replies",
      instructions: "Include Summary and Checks headings.",
      rules: [{ id: "r1", principle: "Add headings", except: "Pings", verify: "Check headings", stop: "Missing" }],
    },
  });

  // 3) Open Learning tab -> verify sample sufficiency + grouped pending suggestions + deferral toggle
  await page.click("#openContext");
  await ui.locator("[data-tab=learning]").click();
  await ui.locator("#contextBody:not([inert])").waitFor();

  // Sample sufficiency banner
  const suff = ui.locator("[data-sample-sufficiency]").first();
  await suff.waitFor();
  const suffText = await suff.innerText();
  const counts = suff.locator("[data-sample-counts]");
  assert.equal(await counts.isVisible(), false);
  await suff.locator("summary").click();
  assert.equal(await counts.isVisible(), true);
  assert.match(await counts.innerText(), /A\/A/);
  await suff.locator("summary").click();
  assert.ok(
    suffText.includes(zh ? "样本不足，尚未验证" : "Insufficient samples, not yet verified"),
    "Expected sample sufficiency banner copy, got: " + suffText,
  );
  assert.equal(await suff.getAttribute("data-excluded-no-acceptance"), "3");
  assert.equal(await suff.getAttribute("data-effective-protection"), "0");
  assert.equal(await suff.getAttribute("data-effective-real-aa"), "0");
  // Calm styling (must NOT be an aggressive .decision-warning nagging for sign-off!)
  assert.equal(await suff.evaluate((el) => el.classList.contains("decision-warning")), false);

  // Also check inside calibration-inspect & gain-report (QA-R2-REAL-007: zero duplicate full banner & zero raw English source string!)
  await ui.locator('[data-calibration-panel] > summary').click();
  await ui.locator('[data-model="calibration-inspect"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator("[data-calibration-status] [data-sample-sufficiency]").waitFor();
  await ui.locator('[data-model="gain-report"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator("[data-gain-report] [data-sample-sufficiency]").waitFor();
  const gainReportText = await ui.locator("[data-gain-report]").innerText();
  assert.equal(
    gainReportText.includes("Calibration.report().qualified"),
    false,
    `QA-R2-REAL-007: gain report must never leak raw English source string, got: ${gainReportText}`,
  );
  if (zh) {
    assert.ok(
      gainReportText.includes("评审模型尚未校准，暂时无法判断改进效果"),
      `QA-R2-REAL-007: expected localized Chinese gain-gate reason, got: ${gainReportText}`,
    );
    assert.equal(
      await ui.locator('[data-gain-report] [data-model="calibration-inspect"]').count(),
      1,
      "QA-R2-REAL-007: expected 1-click calibration progress shortcut inside uncalibrated gain report",
    );
  }
  const learningPaneText = await ui.locator(".learning-pane").innerText();
  const bannerNeedle = zh ? "样本不足，尚未验证" : "Insufficient samples, not yet verified";
  const bannerOccurrences = learningPaneText.split(bannerNeedle).length - 1;
  assert.equal(
    bannerOccurrences,
    1,
    `QA-R2-REAL-007: expected exactly 1 full "${bannerNeedle}" card on screen (no duplicate), found ${bannerOccurrences}`,
  );

  // Pending suggestions grouped cleanly by scope with deferral toggle
  const pendingBox = ui.locator("[data-pending-suggestions]");
  await pendingBox.waitFor();
  await pendingBox.locator("summary").click();
  const scopeGroups = pendingBox.locator("[data-suggestion-scope]");
  assert.ok((await scopeGroups.count()) >= 3, "Expected >=3 scope groups (project, workspace, room)");

  // Memory & Evolution cards MUST remain directly visible BEFORE deferral toggle
  await ui.locator(`[data-versions="memory"] [data-version="${vActive.id}"]`).waitFor();
  await ui.locator(`[data-versions="memory"] [data-version="${vCandProj.id}"]`).waitFor();
  await ui.locator(`[data-versions="memory"] [data-version="${vCandWs.id}"]`).waitFor();
  await ui.locator(`[data-versions="evolution"] [data-version="${vCandEvo.id}"]`).waitFor();

  // Toggle deferral -> collapses/defers suggestions calmly without hiding memory/evolution cards!
  const deferBtn = pendingBox.locator("[data-defer-suggestions]");
  await deferBtn.click();
  assert.equal(await pendingBox.getAttribute("data-deferred"), "true");
  assert.equal(await ui.locator(`[data-versions="memory"] [data-version="${vActive.id}"]`).isVisible(), true);
  assert.equal(await ui.locator(`[data-versions="evolution"] [data-version="${vCandEvo.id}"]`).isVisible(), true);

  // Responsive check at 1440px and 320px
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await page.waitForTimeout(80);
    const overflow = await ui.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, `Expected 0 horizontal overflow in Learning tab at ${width}px, got ${overflow}`);
  }
  await captureFrame(page, dir + "learning-denoise-320.png");
  await page.setViewportSize({ width: 1440, height: 930 });

  // 4) Pause evolution + enable Room Auto -> ZERO coupling
  await ui.locator('[data-learning="toggle-evolution"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  const polPaused = (await tool("learning_overview")).policy;
  assert.equal(polPaused.evolutionPaused, true);
  const revBeforeAuto = polPaused.revision;
  await page.click("#closeContext");

  await page.click("#roomMoreMenu > summary");
  await page.click("#roomAuto");
  await page.locator("#roomAutoPreset").waitFor();
  await page.locator('#roomAutoPreset select[name="delegate"]').selectOption(lead);
  await page.locator('#roomAutoPreset button[type="submit"][value="enable"]').click();
  await page.locator("#workBody:not([inert])").waitFor();
  await page.click("#closeWorkUtility");
  await page.click("#roomMoreMenu > summary");
  await page.locator("#roomAuto").filter({ hasText: /@lead/ }).waitFor();
  await page.click("#roomMoreMenu > summary");

  // Verify learning policy untouched after Room Auto toggle
  const polAfterAuto = (await tool("learning_overview")).policy;
  assert.equal(polAfterAuto.revision, revBeforeAuto);
  assert.equal(polAfterAuto.evolutionPaused, true);
  assert.deepEqual(badStatuses, [], "Expected 0 4xx/5xx API errors in Part 1: " + JSON.stringify(badStatuses));
});

// ── Part 2: Room Auto enabled + Learning `--off` (intelligenceDisabled: true) ──
await runBrowser(
  async ({ page, ui, tool, call }) => {
    const roomId = "room_dev";
    const lead = "s_lead";
    const worker = "s_builder";
    const badStatuses = [];
    page.on("response", (res) => {
      if (res.url().includes("/api/") && res.status() >= 400) {
        badStatuses.push(`${res.status()} ${res.url()}`);
      }
    });

    // Enable Room Auto via UI under --off
    await page.click("#roomMoreMenu > summary");
    await page.click("#roomAuto");
    await page.locator("#roomAutoPreset").waitFor();
    await page.locator('#roomAutoPreset select[name="delegate"]').selectOption(lead);
    await page.locator('#roomAutoPreset button[type="submit"][value="enable"]').click();
    await page.locator("#workBody:not([inert])").waitFor();
    await page.click("#closeWorkUtility");
    await page.click("#roomMoreMenu > summary");
    await page.locator("#roomAuto").filter({ hasText: /@lead/ }).waitFor();
    await page.click("#roomMoreMenu > summary");

    // Local delivery works cleanly under --off
    const w = await tool("work_start", {
      roomId,
      assignee: worker,
      objective: "Auto delivery under --off",
      effect: "local",
      completionPolicy: "delivery",
      requiredItems: ["result"],
      idempotencyKey: "f3-off-work",
    });
    await call(worker, "work_submit", {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "result", text: "Delivered cleanly while learning is off." }],
      idempotencyKey: "f3-off-submit",
    });
    await page.locator("#deliveryNotice").waitFor();

    // Open Learning tab -> clean --off message, 0 errors, 0 overflow at 1440 & 320
    await page.click("#openContext");
    await ui.locator("[data-tab=learning]").click();
    await ui.locator("#contextBody:not([inert])").waitFor();
    await page.waitForTimeout(200);
    const offText = await ui.innerText();
    assert.match(offText, /disabled|已禁用|已关闭|--off|KEELBAY_DISABLE_INTELLIGENCE/i, "Expected graceful --off state: " + offText);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 840 });
      const overflow = await ui.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(overflow <= 1, `Expected 0 overflow under --off at ${width}px, got ${overflow}`);
    }
    assert.deepEqual(badStatuses, [], "Expected ZERO 4xx/5xx API errors under --off + Room Auto: " + JSON.stringify(badStatuses));
    console.log(JSON.stringify({
      learningDenoise: "ok",
      lang: zh ? "zh" : "en",
      dark: process.argv.includes("--dark"),
    }));
  },
  { intelligenceDisabled: true },
);
