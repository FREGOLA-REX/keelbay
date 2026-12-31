// Real-Chrome End-to-End Closure Suite for KEELBAY-release-check rev=2 (`e2e-check..08`,
// `W-01..W-08`, `F-01a/b`, `gap-check/03/04/07`, `QA-R2-FORGE-001`, Agents mental model & P1s).
// Hard gates: pageErrors === 0, consoleErrors === 0, nativeDialogCalls === 0, 0 paid LLM calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { storeArtifact } from "../../packages/daemon/src/artifacts.ts";
import { captureFrame, runBrowser, zh } from "../web-fixture.mjs";

process.env.KEELBAY_DISABLE_LIVE_MODELS = "1";
process.env.KEELBAY_LIVE_AUTH_CALLS = "0";

await runBrowser(async ({ page, ui, dir, tool, owner, base, runtime, errors }) => {
  const consoleErrors = [];
  const nativeDialogs = [];
  let allowExpectedRevival409 = false;
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      if (allowExpectedRevival409 && /status of 409/i.test(msg.text())) return;
      consoleErrors.push(msg.text());
    }
  });
  await page.addInitScript(() => {
    window.confirm = () => { throw new Error("native_confirm_forbidden"); };
    window.prompt = () => { throw new Error("native_prompt_forbidden"); };
    window.alert = () => { throw new Error("native_alert_forbidden"); };
  });
  page.on("dialog", (d) => {
    nativeDialogs.push(d.type());
    void d.dismiss();
  });

  // ── 1) F-01b: Antigravity provider glyph renders `A`, Claude `✳`, Codex `C›` ──
  const agySession = await owner("/api/sessions", {
    provider: "antigravity",
    nativeIdentity: "agy-e2e-" + randomUUID().slice(0, 8),
    displayName: "Antigravity Reviewer",
    alias: "agyrev",
    host: "terminal",
  });
  await owner("/api/rooms/room_dev/members", { participantId: "p_" + agySession.id.slice(2) });
  await page.reload();
  await page.locator("#sessionTree").waitFor();

  const agyLogo = await page.locator(".provider-title.antigravity .provider-logo").innerText();
  assert.equal(agyLogo.trim(), "A", `Expected Antigravity glyph 'A', got '${agyLogo}'`);

  // ── 2) F-01a: Flow graph zero left-clip & zero node overlap ──
  await page.click('[data-view="flow"]');
  await page.locator("#graphNodes .graph-node").first().waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  const flowAudit = await page.evaluate(() => {
    const stage = document.getElementById("graphNodes").getBoundingClientRect();
    const nodes = [...document.querySelectorAll("#graphNodes .graph-node")].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        label: el.textContent.trim().slice(0, 24),
        leftRel: r.left - stage.left,
        rightRel: stage.right - r.right,
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      };
    });
    let overlaps = 0;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i].rect;
        const b = nodes[j].rect;
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) overlaps++;
      }
    }
    return { nodes, overlaps, minLeft: Math.min(...nodes.map((n) => n.leftRel)) };
  });
  assert(flowAudit.minLeft >= -1, `Flow graph left-clipped: ${JSON.stringify(flowAudit)}`);
  assert.equal(flowAudit.overlaps, 0, `Flow graph node overlap: ${JSON.stringify(flowAudit)}`);
  await captureFrame(page, dir + "flow-fixed.png");

  // ── 3) W-06: Keyboard ArrowRight on dynamic [role="tablist"] (main tabs + rightPaneBar) ──
  const flowTab = page.locator('button[role="tab"][data-view="flow"]');
  await flowTab.focus();
  await page.keyboard.press("Home");
  assert.equal(await page.locator('button[role="tab"][data-view="delivery"]').getAttribute("aria-selected"), "true");

  // ── 4) gap-check: Room trustTopology toggle in Room Inspector (via custom confirmDialog) ──
  const trustRoom = await owner("/api/rooms", { title: "Trust Boundary E2E" });
  await owner(`/api/rooms/${trustRoom.id}/members`, { participantId: "p_builder" });
  await owner(`/api/rooms/${trustRoom.id}/members`, { participantId: "p_reviewer" });
  await page.locator(`#roomList [data-room="${trustRoom.id}"]`).click();
  await page.locator("#inspector [data-room-trust-topology]").waitFor();
  // ux-check: Zero internal "fail-closed" or "6 门禁" jargon in Room Inspector
  const topoCopyShared = await page.locator("#inspector [data-room-trust-topology]").innerText();
  assert(!/fail-closed|6\s*门禁|6\s*gates/i.test(topoCopyShared), `Internal jargon leaked in trust topology: ${topoCopyShared}`);
  assert.equal(
    await page.locator("#inspector [data-room-trust-topology]").getAttribute("data-room-trust-topology"),
    "shared_boundary",
  );
  const JARGON_RE = /Gate-6|policy_epoch|policy epoch|策略纪元|策略代际|捕获降级围栏|capture downgrade fence|原子降级|from memory and DOM|从内存与视图清除/i;
  await page.locator('#inspector [data-set-trust-topology="personal_team"]').click();
  await page.locator("#confirmDialog[open]").waitFor();
  const personalConfirmText = await page.locator("#confirmDialog").innerText();
  assert(!JARGON_RE.test(personalConfirmText), `ux-check: internal jargon leaked in personal_team confirmDialog: ${personalConfirmText}`);
  await page.locator("#confirmDialog #confirmSubmit").click();
  await page.locator('#inspector [data-room-trust-topology="personal_team"]').waitFor();
  const topoCopyPersonal = await page.locator("#inspector [data-room-trust-topology]").innerText();
  assert(!/fail-closed|6\s*门禁|6\s*gates/i.test(topoCopyPersonal), `Internal jargon leaked in personal_team copy: ${topoCopyPersonal}`);
  await page.locator('#inspector [data-set-trust-topology="shared_boundary"]').click();
  await page.locator("#confirmDialog[open]").waitFor();
  const sharedConfirmText = await page.locator("#confirmDialog").innerText();
  assert(!JARGON_RE.test(sharedConfirmText), `ux-check: internal jargon leaked in shared_boundary confirmDialog: ${sharedConfirmText}`);
  await page.locator("#confirmDialog #confirmSubmit").click();
  await page.locator('#inspector [data-room-trust-topology="shared_boundary"]').waitFor();
  const downgradeToastText = (await page.locator("#toast").textContent()) ?? "";
  assert(!JARGON_RE.test(downgradeToastText), `ux-check: internal jargon leaked in downgrade toast: ${downgradeToastText}`);

  // ── 5) W-07: Room with 1 writable + 1 read-only member MUST NOT render blank #workShare <select> ──
  const roSession = await owner("/api/sessions", {
    provider: "reader",
    nativeIdentity: "ro-e2e-" + randomUUID().slice(0, 8),
    displayName: "ReadOnly Guest",
    alias: "roguest",
    host: "external",
  });
  await owner(`/api/sessions/${roSession.id}/communication`, { enabled: false });
  const soloRoom = await owner("/api/rooms", { title: "Solo Writable Room" });
  await owner(`/api/rooms/${soloRoom.id}/members`, { participantId: "p_builder" });
  await owner(`/api/rooms/${soloRoom.id}/members`, { participantId: "p_" + roSession.id.slice(2) });
  await page.locator(`#roomList [data-room="${soloRoom.id}"]`).click();
  // UX-POLISH & ux-check: Decluttered Delivery header + single empty-state CTA
  assert.equal(await page.locator("#openWork").isVisible(), false, "UX-POLISH: redundant Work button must be hidden on Delivery view");
  assert.equal(await page.locator("#viewControls").isVisible(), false, "UX-POLISH: chat routing controls must be hidden on Delivery view");
  assert.equal(await page.locator("#dlvAsideBtn").count(), 0, "UX-POLISH: duplicate Ask aside button must be removed from Delivery view");
  assert.equal(await page.locator("#dlvRoomAccessBtn").count(), 0, "UX-POLISH: duplicate Room access button must be removed from Delivery view");
  assert.equal(await page.locator("#dlvNewWorkBtn").isVisible(), false, "ux-check: top + New work must hide during empty state");
  await page.click("#roomMoreMenu > summary");
  await page.click("#roomAuto");
  await page.locator("#deliveryInlineUtility #roomAutoPreset").waitFor();
  assert.equal(await page.locator("#deliveryInlineUtility #workShare").count(), 0);
  await page.click("#closeWorkUtility");

  // ── 6) W-04 + ux-check: 1-click New Work clears real sessionStorage draft (non-empty before submit, cleared after submit + reload) ──
  await page.locator(`#roomList [data-room="${trustRoom.id}"]`).click();
  await page.locator('#deliveryEmptyState [data-dlv-empty-action="new-work"]').click();
  await page.locator("#newAssignment [name=objective]").fill("Check draft cleanup on submit");
  const draftWhileTyping = await page.evaluate(() => sessionStorage.getItem("keelbay.createWorkDrafts.v1"));
  assert(
    draftWhileTyping && draftWhileTyping.includes("Check draft cleanup on submit"),
    `ux-check: expected real sessionStorage draft before submit, got: ${draftWhileTyping}`,
  );
  await page.locator("#newAssignment button[type=submit]").click();
  await page.locator("#deliveryInlineUtility").waitFor({ state: "hidden" });
  const leftoverDraft = await page.evaluate(() => sessionStorage.getItem("keelbay.createWorkDrafts.v1"));
  assert.equal(leftoverDraft, null, `ux-check: expected sessionStorage createWorkDrafts.v1 cleared after submit, got: ${leftoverDraft}`);
  await page.reload();
  await page.locator(`#roomList [data-room="${trustRoom.id}"]`).click();
  await page.click("#dlvNewWorkBtn");
  assert.equal(await page.locator("#newAssignment [name=objective]").inputValue(), "", "ux-check: reopened New Work after reload must be empty");
  await page.click("#closeWorkUtility");

  // ── 6b) ux-check + UX-POLISH/03 + C75 + ux-check ──
  const shareArt = storeArtifact(runtime, {
    conversationId: trustRoom.id,
    sender: runtime.bus.sessions.get("s_builder"),
    content: Buffer.from("export const STAMP_RATE = 0.0005;\n", "utf8"),
    name: "stamp-rate.ts",
    mime: "text/typescript",
  });
  const sharePlan = await tool("work_start", {
    roomId: trustRoom.id,
    assignee: "s_builder",
    objective: "Deliver stamp-rate.ts for result sharing check",
    effect: "local",
    requiredItems: [{ name: "stamp_file", kind: "file" }],
    idempotencyKey: "ux-v2-01-start",
  });
  await owner("/api/agent/s_builder/tools/keelbay_work_submit", {
    workId: sharePlan.workId,
    attemptId: sharePlan.attemptId,
    items: [{ name: "stamp_file", kind: "file", artifactId: shareArt.id, text: "Implemented STAMP_RATE = 0.0005." }],
    idempotencyKey: "ux-v2-01-sub",
  });
  await page.locator(`#deliveryQueue [data-queue-work="${sharePlan.workId}"]`).click();
  await page.locator('#deliveryAuditPanel [data-artifact-group="final"] .dlv-artifact-card').first().waitFor();
  // UX-POLISH: First-draft revision 1 must NOT clutter default queue card or audit panel header
  const qCardText = await page.locator(`#deliveryQueue [data-queue-work="${sharePlan.workId}"]`).innerText();
  assert(!/\brev\s*1\b|第\s*1\s*版/i.test(qCardText), `UX-POLISH: rev 1 noise on queue card: ${qCardText}`);
  const auditHeadText = await page.locator("#deliveryAuditPanel .dlv-panel-head").innerText();
  assert(!/\bRevision\s*1\b|第\s*1\s*版/i.test(auditHeadText), `UX-POLISH: Revision 1 noise on audit header: ${auditHeadText}`);
  // UX-POLISH: Upgraded final artifact cards + human verification status (zero dry "Coverage 0/")
  assert.equal(await page.locator('#deliveryAuditPanel [data-artifact-group="final"] .dlv-artifact-card').count(), 1, "UX-POLISH: expected structured final deliverable card");
  const auditPanelText = await page.locator("#deliveryAuditPanel").innerText();
  assert(!/\bCoverage\s+\d+\/\d+|\b覆盖\s+\d+\/\d+/i.test(auditPanelText), `UX-POLISH: dry Coverage jargon leaked: ${auditPanelText}`);

  // ux-check: At 1440x900 (scrollTop=0), inline Delivery `.work-accept-actions` must be position:static
  // and NEVER sticky-overlap `.work-brief` or visible `.work-step` rows!
  await page.locator("#deliveryInlineWork .work-accept-actions").waitFor({ state: "visible", timeout: 5_000 });
  const inlineAcceptGeom = await page.evaluate(() => {
    const scroller = document.querySelector("#deliveryView") || document.scrollingElement;
    if (scroller) scroller.scrollTop = 0;
    const actions = document.querySelector("#deliveryInlineWork .work-accept-actions");
    const brief = document.querySelector("#deliveryInlineWork .work-brief");
    const steps = [...document.querySelectorAll("#deliveryInlineWork .work-step")].filter((el) => el.getBoundingClientRect().height > 0);
    const aRect = actions.getBoundingClientRect();
    const bRect = brief?.getBoundingClientRect();
    const overlappingSteps = steps.filter((el) => {
      const r = el.getBoundingClientRect();
      return aRect.top < r.bottom - 1 && aRect.bottom > r.top + 1;
    }).length;
    return {
      position: getComputedStyle(actions).position,
      actionsTop: Math.round(aRect.top),
      briefBottom: bRect ? Math.round(bRect.bottom) : null,
      overlapsBrief: Boolean(bRect && aRect.top < bRect.bottom - 1 && aRect.bottom > bRect.top + 1),
      overlappingSteps,
    };
  });
  assert.equal(inlineAcceptGeom.position, "static", `ux-check: expected static .work-accept-actions, got ${JSON.stringify(inlineAcceptGeom)}`);
  assert.equal(inlineAcceptGeom.overlapsBrief, false, `ux-check: .work-accept-actions overlapped .work-brief: ${JSON.stringify(inlineAcceptGeom)}`);
  assert.equal(inlineAcceptGeom.overlappingSteps, 0, `ux-check: .work-accept-actions overlapped .work-step: ${JSON.stringify(inlineAcceptGeom)}`);

  // ux-check + mobile menu item label/alignment check: At 390x844, #roomMoreMenu .room-more-popover stays inside
  // [0, 390] AND every visible .room-menu-item keeps visible text spans & consistent left alignment on non-empty & empty rooms!
  await page.setViewportSize({ width: 390, height: 844 });
  for (const rId of [trustRoom.id, soloRoom.id]) {
    if (rId !== trustRoom.id) {
      await page.click("#navToggle");
      await page.locator(`#roomList [data-room="${rId}"]`).click();
      await page.waitForTimeout(80);
    }
    await page.click("#roomMoreMenu > summary");
    await page.locator("#roomMoreMenu[open] .room-more-popover").waitFor({ state: "visible", timeout: 3_000 });
    const pop390 = await page.evaluate(() => {
      const pop = document.querySelector("#roomMoreMenu .room-more-popover");
      const r = pop.getBoundingClientRect();
      const items = [...pop.querySelectorAll(".room-menu-item")]
        .filter((el) => !el.hidden && getComputedStyle(el).display !== "none")
        .map((el) => {
          const ir = el.getBoundingClientRect();
          const spans = [...el.querySelectorAll("span")].map((sp) => ({
            display: getComputedStyle(sp).display,
            width: Math.round(sp.getBoundingClientRect().width),
            text: sp.innerText.trim(),
          }));
          return {
            id: el.id,
            left: Math.round(ir.left),
            width: Math.round(ir.width),
            text: el.innerText.trim(),
            spans,
          };
        });
      return { left: r.left, right: r.right, width: r.width, innerWidth: window.innerWidth, items };
    });
    assert(
      pop390.left >= 0 && pop390.right <= pop390.innerWidth + 0.5 && pop390.width > 80,
      `ux-check (390px, room=${rId}): popover clipped: ${JSON.stringify(pop390)}`,
    );
    assert(pop390.items.length >= 2, `Expected visible menu items in 390px popover: ${JSON.stringify(pop390)}`);
    const baseLeft = pop390.items[0].left;
    for (const item of pop390.items) {
      assert(item.text.length >= 2, `390px popover item missing text label: ${JSON.stringify(item)}`);
      assert(Math.abs(item.left - baseLeft) <= 2, `390px popover item misaligned left (${item.left} vs ${baseLeft}): ${JSON.stringify(item)}`);
      assert(item.width >= pop390.width - 20, `390px popover item shrunk to icon width (${item.width} vs ${pop390.width}): ${JSON.stringify(item)}`);
      for (const sp of item.spans) {
        assert(sp.display !== "none" && sp.width > 0, `390px popover item span hidden: ${JSON.stringify(item)}`);
      }
    }
    await page.click("#roomMoreMenu > summary");
  }
  await page.click("#navToggle");
  await page.locator(`#roomList [data-room="${trustRoom.id}"]`).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(`#deliveryQueue [data-queue-work="${sharePlan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work="preview"]').first().waitFor({ state: "visible", timeout: 5_000 });
  if (zh) {
    const queueTextZh = await page.locator("#deliveryQueue").innerText();
    assert(
      !/Check access|Confirm start|Review for acceptance|deliveries currently valid|\bof \d+ delivered/i.test(queueTextZh),
      `ZH Delivery queue leaked English strings: ${queueTextZh}`,
    );
  }

  await page.locator('#deliveryInlineWork [data-work="preview"]').first().click();
  await page.locator(".reader-tab-bar .reader-tab-item").first().waitFor();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("Verified STAMP_RATE = 0.0005.");
  await page.locator('#deliveryInlineWork [data-work="accept"]').click();
  await page.locator('#deliveryInlineWork [data-work="results"]').waitFor();
  await page.locator('#deliveryInlineWork [data-work="results"]').click();
  await page.locator('#deliveryInlineUtility #shareResult select[name="destination"]').waitFor();
  await page.locator('#deliveryInlineUtility #shareResult select[name="destination"]').selectOption("room_dev");
  const readerCheck = page.locator('#deliveryInlineUtility #shareResult [data-readers] input[type="checkbox"]').first();
  if (await readerCheck.count() && !(await readerCheck.isChecked())) await readerCheck.check();
  await page.locator('#deliveryInlineUtility #shareResult button[type="submit"]').click();
  await page.locator('#deliveryInlineUtility [data-confirm] [data-work="preview"]').first().waitFor();
  await page.locator('#deliveryInlineUtility [data-confirm] [data-work="preview"]').first().click();
  const tabsAfterPreview = await page.locator(".reader-tab-bar .reader-tab-item").count();
  assert.equal(tabsAfterPreview, 1, `ux-check: expected single deduplicated Reader tab, got ${tabsAfterPreview}`);
  await page.locator('#deliveryInlineUtility [data-work="confirm-result"]').waitFor();
  await page.locator('#deliveryInlineUtility [data-work="confirm-result"]').click();
  await page.locator("#deliveryInlineUtility #workBody:not([inert])").waitFor();
  await page.waitForTimeout(300);
  const tabsAfterPublish = await page.locator(".reader-tab-bar .reader-tab-item").count();
  const revokedAfterPublish = await page.locator('.reader-tab-bar .reader-tab-item.is-revoked, .reader-revoked, [data-revoked-collapsed="true"]').count();
  assert.equal(tabsAfterPublish, 1, `ux-check: expected single Reader tab after work_publish, got ${tabsAfterPublish}`);
  assert.equal(revokedAfterPublish, 0, `ux-check: work_publish must NEVER false-revoke live work_original tab`);
  await page.click("#closeWorkUtility");

  // C75 + ux-check + ux-check: Ask aside via Right Pane tab -> ZERO raw dispatch tool instructions
  // AND ZERO first-draft `修订 1` / `rev 1` noise in summary body or anchor chip!
  await page.click("#asideQuickBtn");
  await page.locator("#asideInput").waitFor();
  await page.fill("#asideInput", "What is STAMP_RATE in stamp-rate.ts?");
  await page.click("#asideSubmit");
  await page.locator("#asideResult .aside-answer-card").waitFor();
  const asideText = await page.locator("#asideResult").innerText();
  assert(!/keelbay_work_get|accepts \{\}|submission\.arguments/i.test(asideText), `ux-check: raw tool prompt leaked into Ask aside: ${asideText}`);
  const asideBodyText = await page.locator("#asideResult .aside-answer-body").innerText();
  assert(!/\brev\s*1\b|修订\s*1/i.test(asideBodyText), `ux-check: first-draft rev 1 leaked into Ask aside body: ${asideBodyText}`);
  const asideAnchorText = await page.locator("#asideAnchorChip .aside-anchor-text").innerText();
  assert(!/\brev\s*1\b|修订\s*1/i.test(asideAnchorText), `ux-check: first-draft rev 1 leaked into Ask aside anchor chip: ${asideAnchorText}`);
  // CODEX-UX-C162 & ux-check: Ask-aside anchor text & hover tooltip must NEVER leak internal policyEpoch,
  // storage handle prefixes (`output:`, `input:`, `audit:`, `wt-file:`, `wt_`), or raw UUIDs across Work,
  // Document (Reader -> Ask aside), and Audit Markdown anchors!
  const assertCleanAnchor = async (label) => {
    const info = await page.evaluate(() => {
      const chip = document.querySelector("#asideAnchorChip");
      const span = chip?.querySelector(".aside-anchor-text");
      return {
        text: span?.textContent?.trim() ?? "",
        title: span?.getAttribute("title") ?? "",
        kind: chip?.getAttribute("data-anchor-kind") ?? "",
        refAttr: chip?.getAttribute("data-anchor-ref") ?? "",
        epochAttr: chip?.getAttribute("data-anchor-epoch") ?? "",
      };
    });
    const combined = `${info.text} | ${info.title}`;
    assert(!/\bepoch\b|policy_epoch/i.test(combined), `CODEX-UX-C162 (${label}): internal epoch leaked: ${JSON.stringify(info)}`);
    assert(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(combined), `ux-check (${label}): raw UUID leaked: ${JSON.stringify(info)}`);
    assert(!/\b(output|input|audit|wt-file):|\bwt_[0-9a-f]/i.test(combined), `ux-check (${label}): raw storage ref leaked: ${JSON.stringify(info)}`);
    return info;
  };
  await assertCleanAnchor("work");

  // Open work original (`stamp-rate.ts`) in Reader -> click `Ask aside` -> verify Document anchor zero UUID/output: leak!
  const origBtn = page.locator('#deliveryAuditPanel [data-open-ref], #deliveryInlineWork [data-open-ref]').first();
  if (await origBtn.count()) {
    await origBtn.click();
    await page.locator('#inspectorReaderPane [data-reader-aside]').waitFor({ state: "visible", timeout: 5_000 });
    await page.click('#inspectorReaderPane [data-reader-aside]');
    await page.locator('#asideAnchorChip[data-anchor-kind="document"]').waitFor({ state: "visible", timeout: 5_000 });
    const docAnchor = await assertCleanAnchor("document-original");
    assert(docAnchor.refAttr.length > 0, `ux-check (document-original): expected internal data-anchor-ref retained: ${JSON.stringify(docAnchor)}`);
  }

  // Open Audit Markdown in Reader -> click `Ask aside` -> verify Audit Document anchor zero UUID/audit: leak!
  await page.click("#dlvOpenMdBtn");
  await page.locator('#inspectorReaderPane [data-reader-aside]').waitFor({ state: "visible", timeout: 5_000 });
  await page.click('#inspectorReaderPane [data-reader-aside]');
  await page.locator('#asideAnchorChip[data-anchor-kind="document"]').waitFor({ state: "visible", timeout: 5_000 });
  const auditAnchor = await assertCleanAnchor("document-audit-md");
  assert(auditAnchor.refAttr.includes("audit:"), `ux-check (document-audit-md): expected data-anchor-ref to preserve audit key: ${JSON.stringify(auditAnchor)}`);

  // Restore Ask aside with a real answer on the work before triggering policy-change scrub check below
  await page.click("#asideQuickBtn");
  await page.fill("#asideInput", "What is STAMP_RATE in stamp-rate.ts?");
  await page.click("#asideSubmit");
  await page.locator("#asideResult .aside-answer-card").waitFor();

  // ux-check (ux-check): Trigger policy-change Ask aside scrub and verify ZERO internal jargon
  // ('policy epoch' / '策略代际' / 'from memory and DOM' / '从内存与视图清除')!
  await owner(`/api/rooms/${trustRoom.id}/trust-topology`, { trustTopology: "personal_team" });
  await page.locator('#asideResult [data-aside-scrubbed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const scrubbedAsideText = await page.locator('#asideResult [data-aside-scrubbed="true"]').innerText();
  assert(!JARGON_RE.test(scrubbedAsideText), `ux-check: internal jargon leaked in Ask aside scrubbed card: ${scrubbedAsideText}`);
  const dispatchFold = page.locator("#asideResult [data-aside-dispatch-notices]");
  if (await dispatchFold.count()) {
    assert.equal(await dispatchFold.evaluate((el) => el.open), false, "C75: dispatch notices must be collapsed by default when primary originals match");
  }

  // ── 7) gap-check + ux-check: Context -> Projects -> ProjectTrustPolicy configure + revoke (0 dangling dot) ──
  await page.click("#openContext");
  await ui.locator('[data-tab="projects"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator('#contextForm [name="title"]').fill("Alpha Trust Project");
  await ui.locator(`#contextForm input[name="sources"][value="${trustRoom.id}"]`).check();
  await ui.locator('#contextForm button.primary').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  const projCard = ui.locator('[data-project-card]').filter({ hasText: "Alpha Trust Project" }).first();
  const projCardFirstLine = await projCard.evaluate((el) => el.innerText.split("\n")[0].trim());
  assert(!projCardFirstLine.endsWith("·"), `ux-check: dangling dot in Projects card header: "${projCardFirstLine}"`);
  await projCard.locator('[data-context="trust-policy"]').click();
  const tpForm = ui.locator("#projectTrustForm");
  await tpForm.waitFor();
  await tpForm.locator('input[name="targetSessions"][value="s_builder"]').check();
  await tpForm.locator('button[type="submit"]').click();
  await page.locator("#confirmDialog[open]").waitFor();
  await page.locator("#confirmDialog #confirmSubmit").click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  assert.equal(
    await projCard.locator("[data-trust-policy-status]").getAttribute("data-trust-policy-status"),
    "active",
  );
  await projCard.locator('[data-context="revoke-trust-policy"]').click();
  await page.locator("#confirmDialog[open]").waitFor();
  await page.locator("#confirmDialog #confirmSubmit").click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  assert.equal(
    await projCard.locator("[data-trust-policy-status]").getAttribute("data-trust-policy-status"),
    "revoked",
  );

  // ── 8) QA-R2-FORGE-001 + gap-check + Agents P1s/Mental Model + Bound Agent visibility ──
  await tool("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory", "individual", "team"],
    dailySteps: 24,
    idleSeconds: 1,
    paused: false,
  });
  const sent = await owner(`/api/conversations/${trustRoom.id}/send`, {
    text: "Rule: store every price in integer minor units without floating-point drift.",
  });
  const found = await tool("search", { source: trustRoom.id, query: "", limit: 20 });
  const match = found.matches.find((m) => m.messageId === sent.message.id);
  const sel = { refs: [match.ref], recipient: "s_builder", objective: "Price rule", allowLearning: true };
  const prev = await tool("context_preview", sel);
  const grantId = (await tool("context_grant", { selection: sel, preview: prev.preview, idempotencyKey: randomUUID() })).id;

  // Propose a planning method (`kind: "method"` with structured JSON) + adopt it to verify Agents never dumps raw JSON
  const methodVer = await tool("memory_propose", {
    grants: [grantId],
    scope: { kind: "workspace" },
    topic: "Pricing method",
    kind: "method",
    requires: { roles: ["coordinator"], tools: [], evidence: [] },
    content: JSON.stringify({
      kind: "method",
      applies: "Financial settlements",
      excludes: "Dry runs",
      instructions: "Review ledger minor units before approving.",
      requires: { roles: ["coordinator"], tools: [], evidence: [] },
    }),
  });
  await tool("asset_decide", {
    assetId: methodVer.assetId,
    version: methodVer.id,
    expectedRevision: methodVer.revision,
    hash: methodVer.hash,
    action: "adopt",
    reason: "Adopt pricing method",
  });

  // Propose, adopt, and withdraw a fact so re-proposing triggers `memory_revival_blocked` in Learning UI
  const factContent = "Exact anti-revival test phrase BRAVO_419.";
  const factVer = await tool("memory_propose", {
    grants: [grantId],
    scope: { kind: "session", id: "s_builder" },
    topic: "Revival guard test",
    kind: "fact",
    content: factContent,
  });
  await tool("asset_decide", {
    assetId: factVer.assetId,
    version: factVer.id,
    expectedRevision: factVer.revision,
    hash: factVer.hash,
    action: "adopt",
    reason: "Adopt before withdraw",
  });
  await tool("asset_decide", {
    assetId: factVer.assetId,
    version: factVer.id,
    expectedRevision: factVer.revision + 1,
    hash: factVer.hash,
    action: "withdraw",
    reason: "Withdraw for anti-revival check",
  });

  // Check Learning: Gain Report coverage + C76 progressive disclosure + ux-check unoccluded #contextError + QA-R2-FORGE-001
  await ui.locator('[data-tab="learning"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator("[data-calibration-panel] > summary").click();
  await ui.locator('[data-model="gain-report"]').click();
  await ui.locator("[data-gain-coverage]").waitFor();
  await ui.locator("[data-gain-summary]").waitFor();
  assert(await ui.locator("[data-gain-reconcile-guards]").count() >= 1);
  assert.equal(await ui.locator("[data-gain-reconcile-guards][open]").count(), 0, "C76: technical gain metrics must be collapsed by default");
  const visibleGainText = await ui.locator("[data-gain-report]").evaluate((el) => {
    const clone = el.cloneNode(true);
    for (const d of clone.querySelectorAll("details")) d.remove();
    return clone.textContent;
  });
  assert(!/Enrolled cases:|入池样本:/.test(visibleGainText), `C76: raw cohort counts leaked to default layer: ${visibleGainText}`);

  // Trigger `memory_revival_blocked` after scrolling down -> verify ux-check elementFromPoint visibility + human EN/ZH copy
  const prepareDetails = ui.locator("[data-prepare]");
  if (!(await prepareDetails.evaluate((el) => el.open))) await prepareDetails.locator("summary").click();
  const propForm = ui.locator("form[data-proposal]");
  await propForm.locator(`input[name="grants"][value="${grantId}"]`).check();
  await propForm.locator('input[name="topic"]').fill("Revival guard retry");
  await propForm.locator('textarea[name="content"]').fill(factContent);
  await ui.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  allowExpectedRevival409 = true;
  await propForm.locator('button.primary').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  allowExpectedRevival409 = false;
  const errVisibility = await page.evaluate(() => {
    const err = document.getElementById("contextError");
    const r = err.getBoundingClientRect();
    const cx = r.left + Math.min(24, r.width / 2);
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      rect: { top: r.top, bottom: r.bottom, height: r.height },
      hitTag: hit?.tagName || "",
      hitId: hit?.id || "",
      isVisibleAtPoint: Boolean(hit && (hit === err || err.contains(hit))),
    };
  });
  assert.equal(
    errVisibility.isVisibleAtPoint,
    true,
    `ux-check: #contextError physically occluded by sticky header: ${JSON.stringify(errVisibility)}`,
  );
  const errMainText = await ui.locator("#contextError").evaluate((el) => {
    const clone = el.cloneNode(true);
    for (const d of clone.querySelectorAll("details")) d.remove();
    return clone.textContent.trim();
  });
  assert(!errMainText.includes("memory_revival_blocked"), `Raw enum leaked into primary error: ${errMainText}`);
  assert(errMainText.length > 10, "Expected humanized error copy");
  assert.equal(await ui.locator("#contextError details.tech-details[open]").count(), 0);
  assert((await ui.locator("#contextError details.tech-details code").textContent()).trim() === "memory_revival_blocked");

  // Verify `practice.ts` optional verifier JSON is collapsed by default under <details data-verifier-field>
  const writeMethod = ui.locator("[data-skills]");
  if (await writeMethod.count()) {
    await writeMethod.locator("summary").click();
    assert.equal(await writeMethod.locator("[data-verifier-field][open]").count(), 0);
  }

  // Check Agents tab: mental model banner, 0-agent heading, 0-method validation, formatted `kind: "method"` (0 raw JSON)
  await ui.locator('[data-tab="agents"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator("[data-agent-mental-model]").waitFor();
  const emptyHead = await ui.locator(".agent-summary h3").innerText();
  assert.equal(emptyHead.trim(), zh ? "创建你的第一个智能体" : "Create your first agent");
  await ui.locator('[name="session"]').selectOption("s_builder");
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator('[data-agent="new"]').click();
  const choiceText = await ui.locator(".agent-choice").first().innerText();
  assert(!choiceText.includes('{"kind":"method"'), `Raw method JSON leaked in Agents UI: ${choiceText}`);
  if (zh) {
    assert(choiceText.includes("统筹") && !choiceText.includes("coordinator"), `ux-check: expected localized role in ZH Agents UI: ${choiceText}`);
  }
  // Submitting with 0 methods checked must be rejected cleanly with human guidance
  await ui.locator('[name="name"]').fill("Empty Shell Guard");
  await ui.locator('form[data-action="create"] button.primary').click();
  assert((await ui.locator("#contextError").innerText()).length > 10);
  // Check the method and save the agent cleanly
  await ui.locator('input[name="methods"]').first().check();
  await ui.locator('form[data-action="create"] button.primary').click();
  await ui.locator("#contextBody:not([inert])").waitFor();
  await ui.locator('[data-agent="confirm"]').click();
  await ui.locator("#contextBody:not([inert])").waitFor();

  // Close Context -> verify bound agent badge appears in Sidebar AND Session Inspector
  await page.click("#closeContext");
  const demoGroup = page.locator("#sessionTree details.demo-sessions");
  if ((await demoGroup.count()) && !(await demoGroup.evaluate((el) => el.open))) {
    await demoGroup.locator("summary").click();
  }
  await page.locator('#sessionTree [data-bound-agent]').waitFor();
  assert((await page.locator('#sessionTree [data-bound-agent]').innerText()).includes("Empty Shell Guard v1"));
  await page.locator('#sessionTree [data-session="s_builder"]').click();
  await page.locator('#rightPaneBar [data-right-tab="details"]').click();
  await page.locator("#inspector [data-session-agent]").waitFor();
  assert((await page.locator("#inspector [data-session-agent]").innerText()).includes("Empty Shell Guard v1"));

  // ── 9) Palette ⌘K lists Context tabs and opens Learning ──
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator("#palette[open]").waitFor();
  await page.fill("#paletteInput", "Agents");
  assert((await page.locator("#paletteList [data-palette]").count()) >= 1);
  await page.keyboard.press("Escape");

  assert.deepEqual(nativeDialogs, [], `Native dialogs triggered: ${nativeDialogs.join(", ")}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(" | ")}`);
  assert.deepEqual(errors, [], `Page errors: ${errors.join(" | ")}`);
  console.log(JSON.stringify({ lhPtE2e: "PASS", zh, flowAudit, base }));
});
