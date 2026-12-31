// Real-browser E2E verification for STREAM-KEELBAY-01 + B0-CX-04:
// 1) 1B/2B split Chinese/Emoji + 210,000 B UTF-8 head truncation (0 U+FFFD, <= 65,536 B, truncated=true)
// 2) ACP session/load 20-message historical replay -> 0 leaked into live progress, deliveryConfirmed false->true
// 3) Mid-turn revocation (native-access=false, rebind, interrupt, uncertain_delivery) -> < 200ms DOM wipe & stays gone on reload
// 4) 30Hz burst + disconnect/reconnect -> 0 extra POST /api/snapshot during Lane 2 burst, Last-Event-ID 0 lost BusEvents, 0 duplicate text
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NativeTurnAdapter,
  antigravityCli,
  antigravityDialect,
  codexCli,
  codexDialect,
} from "../../packages/adapters/src/index.ts";
import { seedHome } from "../../packages/adapters/src/native/fixtures/antigravity-session.ts";
import { runBrowser, zh } from "../web-fixture.mjs";

function makeScript(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return path;
}

function seedCodexRollout(home, id, cwd) {
  const day = join(home, "sessions", "2026", "12", "27");
  mkdirSync(day, { recursive: true });
  const path = join(day, `rollout-2026-12-27T01-00-00-${id}.jsonl`);
  const lines = [
    { timestamp: "2026-12-27T01:00:00Z", type: "session_meta", payload: { id, cwd, originator: "codex_exec" } },
    {
      timestamp: "2026-12-27T01:00:01Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "init" }] },
    },
    {
      timestamp: "2026-12-27T01:00:02Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const old = new Date(Date.now() - 600_000);
  utimesSync(path, old, old);
  return path;
}

let codexWorkdir = "";
let agyWorkdir = "";
let codexReleaseFile = "";
let agyConfirmFile = "";
let agyFinishFile = "";
let codexBin = "";
let agyBin = "";

await runBrowser(
  async ({ page, runtime, owner }) => {
    const { bus } = runtime;
    const room = "room_dev";
    let snapshotPosts = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/snapshot") {
        snapshotPosts += 1;
      }
    });

    // Register real Codex + Antigravity sessions backed by isolated fake binaries
    const codexSession = await owner("/api/sessions", {
      provider: "codex",
      host: "headless",
      adapterId: "codex-native",
      nativeIdentity: "stream-codex-1",
      displayName: "Stream Codex",
      workdir: codexWorkdir,
    });
    const codexParticipant = [...bus.participants.values()].find((p) => p.sessionId === codexSession.id).id;
    await owner(`/api/rooms/${room}/members`, { participantId: codexParticipant });

    const agySession = await owner("/api/sessions", {
      provider: "antigravity",
      host: "terminal",
      adapterId: "antigravity-native",
      nativeIdentity: "stream-acp-1",
      displayName: "Stream ACP",
      workdir: agyWorkdir,
    });
    const agyParticipant = [...bus.participants.values()].find((p) => p.sessionId === agySession.id).id;
    await owner(`/api/rooms/${room}/members`, { participantId: agyParticipant });
    await owner(`/api/sessions/${agySession.id}/native-access`, { epoch: 1, revision: 0, enabled: true });

    await page.click("[data-view=chat]");
    await page.locator("#messages").waitFor();

    // ── Scenario 1: 1B/2B split Chinese/Emoji + 210,000 B UTF-8 truncation ──
    await bus.send({
      conversationId: room,
      senderId: "user",
      target: { kind: "participant", id: codexParticipant },
      text: "运行 UTF-8 分块与 210KB 截断压测",
      idempotencyKey: "e2e_stream_codex_1",
    });

    const codexCard = page.locator(`#turnProgressBar [data-session-id="${codexSession.id}"]`);
    await codexCard.waitFor({ state: "visible", timeout: 10_000 });
    try {
      await page.waitForFunction(
        (sid) => {
          const card = document.querySelector(`#turnProgressBar [data-session-id="${sid}"]`);
          return card?.getAttribute("data-truncated") === "true" && (card.querySelector(".tp-text")?.textContent ?? "").includes("尾标END_210K🚀");
        },
        codexSession.id,
        { timeout: 10_000 },
      );
    } catch (err) {
      const diag = await page.evaluate((sid) => {
        const card = document.querySelector(`#turnProgressBar [data-session-id="${sid}"]`);
        return {
          truncated: card?.getAttribute("data-truncated"),
          stage: card?.getAttribute("data-stage"),
          seq: card?.getAttribute("data-seq"),
          textLen: card?.querySelector(".tp-text")?.textContent?.length,
          tail: card?.querySelector(".tp-text")?.textContent?.slice(-80),
        };
      }, codexSession.id);
      console.error("CODEX_CARD_DIAG", diag, "HUB_SNAPSHOT", runtime.turnProgress.snapshot().map(s => ({ sid: s.sessionId, seq: s.seq, truncated: s.truncated, textBytes: s.textBytes, tail: s.text.slice(-40) })));
      throw err;
    }

    const codexDomText = await codexCard.locator(".tp-text").textContent();
    const codexDomBytes = Buffer.byteLength(codexDomText ?? "", "utf8");
    assert(!codexDomText.includes("\uFFFD"), "Codex stream preview must contain zero U+FFFD");
    assert(codexDomBytes <= 65_536, `Codex stream preview bytes ${codexDomBytes} exceeded 65,536`);
    assert(codexDomText.includes("尾标END_210K🚀"), "Codex stream preview must preserve tail Chinese + Emoji");
    assert(!(await codexCard.innerText()).includes("PRIVATE_REASONING_LEAK"), "Must never leak reasoning");
    // Release Codex child so turn completes cleanly
    writeFileSync(codexReleaseFile, "done");
    await codexCard.waitFor({ state: "detached", timeout: 10_000 });

    // ── Scenario 2: ACP 20-message session/load replay -> 0 leaked, deliveryConfirmed false -> true ──
    const sendAcpPromise = bus.send({
      conversationId: room,
      senderId: "user",
      target: { kind: "participant", id: agyParticipant },
      text: "验证 ACP 围栏与实时撤权",
      idempotencyKey: "e2e_stream_acp_1",
    });

    const agyCard = page.locator(`#turnProgressBar [data-session-id="${agySession.id}"]`);
    await agyCard.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(
      (sid) => {
        const card = document.querySelector(`#turnProgressBar [data-session-id="${sid}"]`);
        return (card?.querySelector(".tp-text")?.textContent ?? "").includes("ACP确认前中文");
      },
      agySession.id,
      { timeout: 10_000 },
    );
    assert.equal(await agyCard.getAttribute("data-delivery-confirmed"), "false");
    const preText = await agyCard.innerText();
    assert(!preText.includes("HIST_OLD_MSG_"), "0 of 20 historical ACP messages may leak into live progress");
    assert(!preText.includes("SECRET_THOUGHT_LEAK"), "agent_thought_chunk must be dropped");
    assert(!preText.includes("SECRET_ARG_LEAK"), "raw tool arguments must be dropped");
    assert(!preText.includes("SYNTHETIC_INPUT.csv"), "B1-CX-03: free-text title path must never leak into tool pills");
    const agyToolPills = await agyCard.locator(".tp-tool").allTextContents();
    assert.deepEqual(
      agyToolPills,
      ["keelbay_room", "tool", "Search Docs 索引"],
      "B1-CX-03: status-only update must keep keelbay_room, title-only falls back to tool, spaced/Chinese name preserved",
    );
    assert.equal(await agyCard.locator(".tp-tool").first().getAttribute("data-tool-status"), "completed");

    // Now allow ACP fixture to write USER_INPUT to transcript so deliveryConfirmed flips true!
    writeFileSync(agyConfirmFile, "confirm");
    await sendAcpPromise;
    await page.waitForFunction(
      (sid) => {
        const card = document.querySelector(`#turnProgressBar [data-session-id="${sid}"]`);
        return card?.getAttribute("data-delivery-confirmed") === "true";
      },
      agySession.id,
      { timeout: 10_000 },
    );

    // ── Scenario 3: Mid-turn revocation (native-access=false) -> < 200ms DOM wipe & stays gone on reload ──
    const revokeStart = performance.now();
    await owner(`/api/sessions/${agySession.id}/native-access`, { epoch: 1, revision: 1, enabled: false });
    await agyCard.waitFor({ state: "detached", timeout: 2000 });
    const revokeElapsedMs = performance.now() - revokeStart;
    assert(revokeElapsedMs < 200, `native-access=false revocation wipe took ${revokeElapsedMs.toFixed(1)}ms (>= 200ms)`);
    assert.equal(runtime.turnProgress.stats().totalBytes, 0);

    // Reload page -> verify stale revoked preview NEVER reappears!
    await page.reload();
    await page.locator(`#roomList [data-room="${room}"]`).click();
    await page.click("[data-view=chat]");
    await page.locator("#messages").waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.locator("#turnProgressBar .tp-card").count(), 0);

    // Also test interrupt, rebind, and uncertain_delivery wipe latencies (< 200ms each)
    const revResults = {};
    for (const [label, trigger] of [
      [
        "interrupt",
        async () => {
          await owner(`/api/sessions/s_lead/interrupt`, {});
        },
      ],
      [
        "rebind",
        async () => {
          await owner(`/api/sessions/s_builder/rebind`, { nativeIdentity: "rebound-builder-e2e" });
        },
      ],
      [
        "uncertain_delivery",
        async () => {
          runtime.turnProgress.revoke("s_reviewer", {
            turnRunId: "run_rev_uncertain_delivery",
            reason: "uncertain_delivery",
          });
        },
      ],
    ]) {
      const sid = label === "interrupt" ? "s_lead" : label === "rebind" ? "s_builder" : "s_reviewer";
      const runId = `run_rev_${label}`;
      runtime.turnProgress.ingest({
        sessionId: sid,
        conversationId: room,
        turnRunId: runId,
        attemptId: `att_${label}`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: `待撤销内容_${label}` },
        at: Date.now(),
      });
      runtime.turnProgress.flush(runId);
      const card = page.locator(`#turnProgressBar [data-turn-progress="${runId}"]`);
      await card.waitFor({ state: "visible", timeout: 5000 });
      const t0 = performance.now();
      await trigger();
      await card.waitFor({ state: "detached", timeout: 2000 });
      const ms = performance.now() - t0;
      revResults[label] = Number(ms.toFixed(1));
      assert(ms < 200, `${label} revocation wipe took ${ms.toFixed(1)}ms (>= 200ms)`);
    }

    // ── Scenario 4: 30Hz burst (90 deltas) -> 0 extra POST /api/snapshot + reconnect 0 duplicate text / 0 lost BusEvents ──
    await page.waitForTimeout(250); // let any pending bus-triggered refresh settle
    const snapshotsBeforeBurst = snapshotPosts;
    const burstRunId = "run_burst_30hz";
    const expectedChunks = [];
    for (let i = 0; i < 90; i += 1) {
      const piece = `[${i}]中`;
      expectedChunks.push(piece);
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: burstRunId,
        attemptId: "att_burst_30hz",
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: piece },
        at: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 10));
    }
    runtime.turnProgress.flush(burstRunId);
    const burstCard = page.locator(`#turnProgressBar [data-turn-progress="${burstRunId}"]`);
    await page.waitForFunction(
      (runId) => {
        const el = document.querySelector(`#turnProgressBar [data-turn-progress="${runId}"] .tp-text`);
        return (el?.textContent ?? "").includes("[89]中");
      },
      burstRunId,
      { timeout: 5000 },
    );
    const burstDomText = await burstCard.locator(".tp-text").textContent();
    assert.equal(burstDomText, expectedChunks.join(""), "30Hz burst must reconstruct exact text with 0 dupes/gaps");
    const snapshotsDuringBurst = snapshotPosts - snapshotsBeforeBurst;
    assert.equal(
      snapshotsDuringBurst,
      0,
      `30Hz Lane 2 burst triggered ${snapshotsDuringBurst} POST /api/snapshot requests (expected 0)`,
    );

    // Simulate SSE reconnect + authoritative BusEvent while active -> 0 lost BusEvents, 0 duplicate stream text!
    await page.evaluate(() => {
      document.getElementById("reconnect")?.click();
    });
    const postReconnectMsg = await bus.send({
      conversationId: room,
      senderId: "user",
      target: { kind: "room", id: room },
      text: "断线重连后权威消息零丢失",
      idempotencyKey: "e2e_reconnect_bus_msg",
    });
    await page.locator(`[data-id="${postReconnectMsg.message.id}"]`).waitFor({ timeout: 5000 });
    // Verify text on active burst card was NOT duplicated after reconnect turn_progress_snapshot!
    const afterReconnectText = await burstCard.locator(".tp-text").textContent();
    assert.equal(afterReconnectText, expectedChunks.join(""), "Reconnect snapshot must not duplicate stream text");

    runtime.turnProgress.finish("s_lead", { turnRunId: burstRunId, reason: "completed" });
    await burstCard.waitFor({ state: "detached", timeout: 5000 });

    // ── Scenario 5 (B1-CX-01): Staggered Chrome tab joining inside 33ms coalesce window + tool update + legitimate duplicate text ──
    const runStagger = "run_b1_cx01";
    // 1) Ingest "已核" into pending buffer (coalesceMs=33 — NOT flushed yet!)
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: runStagger,
      attemptId: "att_b1_cx01",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "已核" },
      at: Date.now(),
    });
    // Trigger an immediate SSE reconnect inside the 33ms window, then ingest "三笔" + tool!
    await page.evaluate(() => {
      document.getElementById("reconnect")?.click();
    });
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: runStagger,
      attemptId: "att_b1_cx01",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "三笔" },
      at: Date.now(),
    });
    const staggerCard = page.locator(`#turnProgressBar [data-turn-progress="${runStagger}"]`);
    await page.waitForFunction(
      (id) => (document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent ?? "").includes("三笔"),
      runStagger,
      { timeout: 5000 },
    );
    assert.equal(await staggerCard.locator(".tp-text").textContent(), "已核三笔", "B1-CX-01: must never duplicate pending text on connect/reconnect");

    // 2) Tool-only update in next batch must keep exact "已核三笔" (no duplication)
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: runStagger,
      attemptId: "att_b1_cx01",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "tool", tool: { id: "tool_cx01", name: "keelbay_room", status: "running" } },
      at: Date.now(),
    });
    await staggerCard.locator(".tp-tool").waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await staggerCard.locator(".tp-text").textContent(), "已核三笔");

    // 3) Legitimate repeated text ("已核") must be preserved verbatim
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: runStagger,
      attemptId: "att_b1_cx01",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "已核" },
      at: Date.now(),
    });
    await page.waitForFunction(
      (id) => document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent === "已核三笔已核",
      runStagger,
      { timeout: 5000 },
    );
    runtime.turnProgress.finish("s_lead", { turnRunId: runStagger, reason: "completed" });
    await staggerCard.waitFor({ state: "detached", timeout: 5000 });

    // ── Scenario 6 (B1-CX-02): Room progress MUST NOT bleed into another room or into direct session view ──
    const secondRoom = await owner("/api/rooms", { title: "Second Room" });
    const directConv = await owner(`/api/sessions/${codexSession.id}/direct`, {});
    const roomRunId = "run_b1_cx02_room";
    const dmRunId = "run_b1_cx02_dm";
    runtime.turnProgress.ingest({
      sessionId: codexSession.id,
      conversationId: room,
      turnRunId: roomRunId,
      attemptId: "att_room_only",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "ROOM_DEV_ONLY_PREVIEW" },
      at: Date.now(),
    });
    runtime.turnProgress.flush(roomRunId);
    const roomOnlyCard = page.locator(`#turnProgressBar [data-turn-progress="${roomRunId}"]`);
    await roomOnlyCard.waitFor({ state: "visible", timeout: 5000 });

    // Switch to secondRoom -> room_dev preview MUST disappear!
    await page.locator(`#roomList [data-room="${secondRoom.id}"]`).click();
    await page.click("[data-view=chat]");
    assert.equal(await page.locator("#turnProgressBar .tp-card").count(), 0, "Room preview must not bleed into another room");

    // Switch to direct session codexSession -> room_dev preview MUST NOT bleed into direct chat!
    await page.locator(`#sessionTree [data-session="${codexSession.id}"]`).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator("#turnProgressBar .tp-card").count(), 0, "B1-CX-02: room preview must never bleed into direct session view");

    // Ingest direct-conversation progress for codexSession -> visible ONLY in its direct view!
    runtime.turnProgress.ingest({
      sessionId: codexSession.id,
      conversationId: directConv.id,
      turnRunId: dmRunId,
      attemptId: "att_dm_only",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "DIRECT_DM_ONLY_PREVIEW" },
      at: Date.now(),
    });
    runtime.turnProgress.flush(dmRunId);
    const dmCard = page.locator(`#turnProgressBar [data-turn-progress="${dmRunId}"]`);
    await dmCard.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await dmCard.locator(".tp-text").textContent(), "DIRECT_DM_ONLY_PREVIEW");

    // Switch back to room_dev -> shows ONLY room preview, NEVER direct DM preview!
    await page.locator(`#roomList [data-room="${room}"]`).click();
    await page.click("[data-view=chat]");
    await roomOnlyCard.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await dmCard.count(), 0, "Direct DM preview must not bleed into room view");

    // ── Scenario 6b (B1-V2-03): Single-turn interrupt on room_dev MUST NOT clear concurrent DM turn on same session! ──
    const singleIntStart = performance.now();
    runtime.turnProgress.revoke(codexSession.id, { turnRunId: roomRunId, conversationId: room, reason: "interrupted" });
    await roomOnlyCard.waitFor({ state: "detached", timeout: 2000 });
    const singleIntMs = performance.now() - singleIntStart;
    assert(singleIntMs < 200, `Single-turn interrupt took ${singleIntMs.toFixed(1)}ms (>= 200ms)`);
    // Switch to codexSession direct chat -> dmRunId MUST STILL BE VISIBLE!
    await page.locator(`#sessionTree [data-session="${codexSession.id}"]`).click();
    await dmCard.waitFor({ state: "visible", timeout: 3000 });
    assert.equal(await dmCard.locator(".tp-text").textContent(), "DIRECT_DM_ONLY_PREVIEW", "B1-V2-03: single-turn interrupt must not wipe DM turn");
    runtime.turnProgress.finish(codexSession.id, { turnRunId: dmRunId, reason: "completed" });
    await dmCard.waitFor({ state: "detached", timeout: 3000 });
    await page.locator(`#roomList [data-room="${room}"]`).click();
    await page.click("[data-view=chat]");

    // ── Scenario 6c (B1-V2-04 + B1-V2-06 + B1-CX-06 / UX-METHOD-01):
    // Fresh zero-manual-scroll tail visibility (Range intersection + elementFromPoint hit) across ALL 4 viewports,
    // bilingual plan status, concurrent multi-card focus & unread indicator (0 scroll fighting),
    // inner .tp-text scroll-up respect + resume, AND outer #turnProgressBar scroll-up respect + resume!
    const inspectTailVisibility = async (runId, needle) =>
      page.evaluate(
        ({ id, textNeedle }) => {
          const barEl = document.getElementById("turnProgressBar");
          const msgEl = document.getElementById("messages");
          const compEl = document.getElementById("composer");
          const cardEl = barEl?.querySelector(`[data-turn-progress="${id}"]`);
          const headEl = cardEl?.querySelector(".tp-head");
          const badgeEl = cardEl?.querySelector(".tp-badge");
          const submetaEl = cardEl?.querySelector(".tp-submeta");
          const textEl = cardEl?.querySelector(".tp-text");
          if (!barEl || !msgEl || !compEl || !cardEl || !headEl || !badgeEl || !textEl) {
            return { ok: false, reason: "missing_elements" };
          }
          const bar = barEl.getBoundingClientRect();
          const msg = msgEl.getBoundingClientRect();
          const comp = compEl.getBoundingClientRect();
          const card = cardEl.getBoundingClientRect();
          const head = headEl.getBoundingClientRect();
          const badge = badgeEl.getBoundingClientRect();
          const txt = textEl.getBoundingClientRect();
          const docOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
          const cardOverflow = Math.max(0, Math.round(cardEl.scrollHeight - cardEl.clientHeight));

          // UX-B1-05: Focused card MUST NOT scroll or clip `.tp-head` / `.tp-badge`!
          const clipTop = Math.max(0, bar.top, card.top);
          const clipBottom = Math.min(window.innerHeight, comp.top, bar.bottom, card.bottom);
          const clipLeft = Math.max(0, bar.left, card.left);
          const clipRight = Math.min(window.innerWidth, bar.right, card.right);
          const headFullyVisible =
            head.height > 0 &&
            head.top >= clipTop - 1 &&
            head.bottom <= clipBottom + 1 &&
            head.left >= clipLeft - 1 &&
            head.right <= clipRight + 1;
          const headHitEl = document.elementFromPoint(head.left + Math.min(head.width / 2, 16), head.top + head.height / 2);
          const headHitSelf = Boolean(headHitEl && (headHitEl === headEl || headEl.contains(headHitEl)));
          const badgeFullyVisible =
            badge.height > 0 &&
            badge.width > 0 &&
            badge.top >= clipTop - 1 &&
            badge.bottom <= clipBottom + 1 &&
            badge.left >= clipLeft - 1 &&
            badge.right <= clipRight + 1;
          const badgeHitEl = document.elementFromPoint(badge.left + badge.width / 2, badge.top + badge.height / 2);
          const badgeHitSelf = Boolean(badgeHitEl && (badgeHitEl === badgeEl || badgeEl.contains(badgeHitEl)));

          // UX-B1-05b: When compact horizontal submeta overflows, verify right-edge fade mask is active.
          const submetaOverflowing = Boolean(
            submetaEl &&
              !submetaEl.hidden &&
              getComputedStyle(submetaEl).display !== "none" &&
              submetaEl.scrollWidth - submetaEl.scrollLeft - submetaEl.clientWidth > 2,
          );
          const submetaStyle = submetaEl ? getComputedStyle(submetaEl) : null;
          const submetaMask = submetaStyle ? (submetaStyle.maskImage || submetaStyle.webkitMaskImage || "none") : "none";
          const submetaMaskedOk = !submetaOverflowing || (submetaEl?.dataset.overflowX === "true" && submetaMask !== "none");

          // Verify interactive composer & audience controls remain genuinely visible & clickable!
          const hitCheck = (sel) => {
            const el = document.querySelector(sel);
            if (!el || el.hidden) return { visible: false, hit: false };
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) return { visible: false, hit: false };
            if (r.top < -1 || r.bottom > window.innerHeight + 1 || r.left < -1 || r.right > window.innerWidth + 1) {
              return { visible: false, hit: false };
            }
            const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
            const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
            const h = document.elementFromPoint(cx, cy);
            const hit = Boolean(h && (h === el || el.contains(h) || h.contains(el)));
            return { visible: true, hit };
          };
          const controls = {
            sendTarget: hitCheck("#sendTarget"),
            sendButton: hitCheck("#sendButton"),
            previewQuery: hitCheck("#previewQuery"),
            attachFile: hitCheck("#attachFile"),
            chatContext: hitCheck("#chatContext"),
          };
          const attachEl = document.querySelector("#attachmentPreview");
          if (attachEl && !attachEl.hidden) {
            controls.attachmentPreview = hitCheck("#attachmentPreview");
            controls.removeAttachment = hitCheck("#removeAttachment");
          }
          const controlsAllHit = Object.values(controls).every((c) => c.visible && c.hit);

          // B1-CX-07: Compute TRUE visible intersection of #messages across ALL clipping ancestors
          // (including .workspace-scroll) + viewport + above #turnProgressBar / #composer, AND verify
          // elementFromPoint actually hits #messages (zero false-green from raw offscreen rect.height!).
          let msgVisTop = Math.max(0, msg.top);
          let msgVisBottom = Math.min(window.innerHeight, bar.top, comp.top, msg.bottom);
          let msgVisLeft = Math.max(0, msg.left);
          let msgVisRight = Math.min(window.innerWidth, msg.right);
          for (let cur = msgEl.parentElement; cur && cur !== document.documentElement; cur = cur.parentElement) {
            const cs = getComputedStyle(cur);
            const clipsY = cs.overflowY !== "visible" || cs.overflow !== "visible";
            const clipsX = cs.overflowX !== "visible" || cs.overflow !== "visible";
            const r = cur.getBoundingClientRect();
            if (clipsY) {
              msgVisTop = Math.max(msgVisTop, r.top);
              msgVisBottom = Math.min(msgVisBottom, r.bottom);
            }
            if (clipsX) {
              msgVisLeft = Math.max(msgVisLeft, r.left);
              msgVisRight = Math.min(msgVisRight, r.right);
            }
          }
          const msgVisibleHeight = Math.max(0, Math.round(msgVisBottom - msgVisTop));
          const msgVisibleWidth = Math.max(0, Math.round(msgVisRight - msgVisLeft));
          let msgHitCount = 0;
          let msgRowHitCount = 0;
          if (msgVisibleHeight >= 10 && msgVisibleWidth >= 10) {
            for (const yFrac of [0.25, 0.5, 0.75]) {
              const py = msgVisTop + msgVisibleHeight * yFrac;
              for (const xFrac of [0.25, 0.5, 0.75]) {
                const px = msgVisLeft + msgVisibleWidth * xFrac;
                const hit = document.elementFromPoint(px, py);
                if (hit && (hit === msgEl || msgEl.contains(hit))) {
                  msgHitCount += 1;
                  if (hit.closest?.(".message")) msgRowHitCount += 1;
                }
              }
            }
          }

          const density = barEl.dataset.density || "full";
          const toggleEl = cardEl.querySelector(".tp-toggle");
          const toggleHit =
            toggleEl && !toggleEl.hidden
              ? (() => {
                  const r = toggleEl.getBoundingClientRect();
                  const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                  return r.width > 0 && r.height > 0 && Boolean(h && (h === toggleEl || toggleEl.contains(h)));
                })()
              : false;

          let inIntersection = false;
          let hitText = false;
          let hitTag = null;
          let rangeTop = 0;
          let rangeBottom = 0;
          let visTop = 0;
          let visBottom = 0;
          if (density !== "strip") {
            const content = textEl.textContent ?? "";
            const startIdx = content.lastIndexOf(textNeedle);
            if (startIdx < 0 || !textEl.firstChild) return { ok: false, reason: "needle_not_found" };
            const range = document.createRange();
            range.setStart(textEl.firstChild, startIdx);
            range.setEnd(textEl.firstChild, startIdx + textNeedle.length);
            const rr = range.getBoundingClientRect();
            visTop = Math.max(0, bar.top, txt.top);
            visBottom = Math.min(window.innerHeight, comp.top, bar.bottom, txt.bottom);
            const visLeft = Math.max(0, bar.left, txt.left);
            const visRight = Math.min(window.innerWidth, bar.right, txt.right);
            inIntersection =
              rr.width > 0 &&
              rr.height > 0 &&
              rr.top >= visTop - 1 &&
              rr.bottom <= visBottom + 1 &&
              rr.left >= visLeft - 1 &&
              rr.right <= visRight + 1;
            const midX = (Math.max(rr.left, visLeft) + Math.min(rr.right, visRight)) / 2;
            const midY = (Math.max(rr.top, visTop) + Math.min(rr.bottom, visBottom)) / 2;
            const hitEl = document.elementFromPoint(midX, midY);
            hitText = Boolean(hitEl && (hitEl === textEl || textEl.contains(hitEl)));
            hitTag = hitEl ? `${hitEl.tagName}.${hitEl.className}` : null;
            rangeTop = Math.round(rr.top);
            rangeBottom = Math.round(rr.bottom);
            visTop = Math.round(visTop);
            visBottom = Math.round(visBottom);
          }

          const previewOk = density === "strip" ? toggleHit : inIntersection && hitText;
          return {
            ok:
              previewOk &&
              msgHitCount > 0 &&
              cardOverflow <= 1 &&
              headFullyVisible &&
              headHitSelf &&
              badgeFullyVisible &&
              badgeHitSelf &&
              submetaMaskedOk &&
              controlsAllHit,
            density,
            toggleHit,
            controlsAllHit,
            controls,
            inIntersection,
            hitText,
            hitTag,
            cardOverflow,
            headFullyVisible,
            headHitSelf,
            badgeFullyVisible,
            badgeHitSelf,
            submetaOverflowing,
            submetaMaskedOk,
            barHeight: Math.round(bar.height),
            barBottom: Math.round(bar.bottom),
            barScrollTop: Math.round(barEl.scrollTop),
            barOverflow: Math.max(0, Math.round(barEl.scrollHeight - barEl.clientHeight)),
            msgHeight: Math.round(msg.height),
            msgVisibleHeight,
            msgHitCount,
            msgRowHitCount,
            composerTop: Math.round(comp.top),
            docOverflow,
            textGap: density === "strip" ? 0 : Math.round(textEl.scrollHeight - textEl.scrollTop - textEl.clientHeight),
            rangeTop,
            rangeBottom,
            visTop,
            visBottom,
          };
        },
        { id: runId, textNeedle: needle },
      );

    const initialLines = Array.from({ length: 24 }, (_, idx) => `Line ${idx + 1}: streaming output check 中文预览`).join("\n");
    // Build a >65,536 B Chinese prefix to exercise real 64KB head truncation (`truncated: true`, `.tp-notice` visible)
    // alongside 2 tools + 3-step plan + 25 lines in BOTH single-card and dual-card full-load checks (`UX-B1-05`).
    const fullLoadPrefix = "满载截断测试内容".repeat(3000) + "\n";
    const viewportMetrics = {};
    for (const [label, size, maxBarHeight, minMsgVisibleHeight] of [
      ["desktop1440", { width: 1440, height: 930 }, 245, 180],
      ["mobile390", { width: 390, height: 844 }, 158, 120],
      ["narrow320", { width: 320, height: 720 }, 158, 70],
      ["zoom200_720x465", { width: 720, height: 465 }, 112, 110],
    ]) {
      // Fresh zero-manual-scroll check at each exact viewport BEFORE cards mount!
      await page.setViewportSize(size);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const runA = `run_b1_cx06_${label}_a`;
      const runB = `run_b1_cx06_${label}_b`;
      // Step 1: Mount SINGLE full-load card A (2 tools + 3-step plan + 64KB truncation notice + 25 lines)
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: runA,
        attemptId: `att_${label}_a`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "tool", tool: { id: `t1_${label}`, name: "keelbay_room", status: "completed" } },
        at: Date.now(),
      });
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: runA,
        attemptId: `att_${label}_a`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "tool", tool: { id: `t2_${label}`, name: "Search Docs 索引", status: "running" } },
        at: Date.now(),
      });
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: runA,
        attemptId: `att_${label}_a`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: {
          kind: "host_plan",
          ephemeral: true,
          items: [
            { id: "p1", title: "Step A", status: "completed" },
            { id: "p2", title: "Step B", status: "in_progress" },
            { id: "p3", title: "Step C", status: "pending" },
          ],
        },
        at: Date.now(),
      });
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: runA,
        attemptId: `att_${label}_a`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: `${fullLoadPrefix}${initialLines}\nLine 25: AUTO_BOTTOM_TAIL` },
        at: Date.now(),
      });
      runtime.turnProgress.flush(runA);
      const cardA = page.locator(`#turnProgressBar [data-turn-progress="${runA}"]`);
      await cardA.waitFor({ state: "visible", timeout: 5000 });
      await page.waitForFunction(
        (id) => {
          const el = document.querySelector(`#turnProgressBar [data-turn-progress="${id}"]`);
          return el?.getAttribute("data-truncated") === "true" && (el.querySelector(".tp-text")?.textContent ?? "").includes("AUTO_BOTTOM_TAIL");
        },
        runA,
        { timeout: 5000 },
      );
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const visSingle = await inspectTailVisibility(runA, "AUTO_BOTTOM_TAIL");
      assert(visSingle.ok, `${label} [single full-load]: failed UX-B1-05/05b/B1-CX-06/07 check: ${JSON.stringify(visSingle)}`);
      assert(visSingle.cardOverflow <= 1, `${label} [single full-load]: cardOverflow=${visSingle.cardOverflow}`);
      assert(visSingle.headFullyVisible && visSingle.headHitSelf, `${label} [single full-load]: .tp-head clipped/unhittable: ${JSON.stringify(visSingle)}`);
      assert(visSingle.badgeFullyVisible && visSingle.badgeHitSelf, `${label} [single full-load]: .tp-badge clipped/unhittable: ${JSON.stringify(visSingle)}`);
      assert(visSingle.msgVisibleHeight >= minMsgVisibleHeight, `${label} [single full-load]: msgVisibleHeight=${visSingle.msgVisibleHeight} < ${minMsgVisibleHeight}`);

      // Step 2: Add concurrent card B (dual full-load!) -> verify zero clipping on head/badge/tail & #messages!
      runtime.turnProgress.ingest({
        sessionId: codexSession.id,
        conversationId: room,
        turnRunId: runB,
        attemptId: `att_${label}_b`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: initialLines },
        at: Date.now(),
      });
      runtime.turnProgress.flush();
      const cardB = page.locator(`#turnProgressBar [data-turn-progress="${runB}"]`);
      await cardB.waitFor({ state: "visible", timeout: 5000 });

      if (label === "desktop1440") {
        // Verify B1-V2-06 localized plan statuses (zero raw snake_case!)
        const planText = await cardA.locator(".tp-plan").innerText();
        if (zh) {
          assert(planText.includes("已完成") && planText.includes("进行中") && planText.includes("待开始"), `Expected ZH plan statuses, got: ${planText}`);
          assert(!planText.includes("in_progress") && !planText.includes("completed") && !planText.includes("pending"), `Raw EN status leaked in ZH UI: ${planText}`);
        } else {
          assert(planText.includes("completed") && planText.includes("in progress") && planText.includes("pending"), `Expected EN plan statuses, got: ${planText}`);
          assert(!planText.includes("in_progress"), `Raw snake_case leaked in EN UI: ${planText}`);
        }
      }

      // Append fresh tail line under dual full-load with ZERO manual scrolling!
      runtime.turnProgress.ingest({
        sessionId: "s_lead",
        conversationId: room,
        turnRunId: runA,
        attemptId: `att_${label}_a`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: "\nLine 25b: AUTO_BOTTOM_DUAL_TAIL" },
        at: Date.now(),
      });
      runtime.turnProgress.flush(runA);
      await page.waitForFunction(
        (id) => (document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent ?? "").includes("AUTO_BOTTOM_DUAL_TAIL"),
        runA,
        { timeout: 5000 },
      );
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const vis = await inspectTailVisibility(runA, "AUTO_BOTTOM_DUAL_TAIL");
      viewportMetrics[label] = { single: visSingle, dual: vis };
      assert(vis.barHeight <= maxBarHeight, `${label}: barHeight ${vis.barHeight} > ${maxBarHeight}`);
      assert(vis.cardOverflow <= 1, `${label}: focused card overflowed (${vis.cardOverflow}px)`);
      assert(vis.headFullyVisible && vis.headHitSelf, `${label}: .tp-head clipped/unhittable: ${JSON.stringify(vis)}`);
      assert(vis.badgeFullyVisible && vis.badgeHitSelf, `${label}: .tp-badge clipped/unhittable: ${JSON.stringify(vis)}`);
      assert(vis.submetaMaskedOk, `${label}: overflowing submeta missing fade mask: ${JSON.stringify(vis)}`);
      assert(vis.msgVisibleHeight >= minMsgVisibleHeight, `${label}: msgVisibleHeight ${vis.msgVisibleHeight} < ${minMsgVisibleHeight} (raw=${vis.msgHeight})`);
      assert(vis.msgHitCount >= 3, `${label}: elementFromPoint hit #messages only ${vis.msgHitCount} times (${JSON.stringify(vis)})`);
      assert(vis.msgRowHitCount >= 1, `${label}: elementFromPoint hit 0 .message rows (${JSON.stringify(vis)})`);
      assert(vis.barBottom <= vis.composerTop + 1, `${label}: barBottom ${vis.barBottom} occluded behind composerTop ${vis.composerTop}`);
      assert.equal(vis.docOverflow, 0, `${label}: docOverflow=${vis.docOverflow}`);
      assert(vis.textGap <= 24, `${label}: inner .tp-text gap ${vis.textGap} > 24`);
      assert(vis.inIntersection, `${label}: AUTO_BOTTOM_DUAL_TAIL out of visible intersection: ${JSON.stringify(vis)}`);
      assert(vis.hitText, `${label}: elementFromPoint missed .tp-text: ${JSON.stringify(vis)}`);

      // At mobile390, verify multi-card non-fighting, unread badge, click-to-focus, and inner scroll-up + resume!
      if (label === "mobile390") {
        const scrollBeforeB = await cardA.locator(".tp-text").evaluate((el) => el.scrollTop);
        runtime.turnProgress.ingest({
          sessionId: codexSession.id,
          conversationId: room,
          turnRunId: runB,
          attemptId: `att_${label}_b`,
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "\nLine 25B: CONCURRENT_CARD_B_UPDATE" },
          at: Date.now(),
        });
        runtime.turnProgress.flush(runB);
        await page.waitForFunction(
          (id) => document.querySelector(`#turnProgressBar [data-turn-progress="${id}"]`)?.getAttribute("data-has-updates") === "true",
          runB,
          { timeout: 5000 },
        );
        // Card A MUST keep focus & untouched scroll position while Card B shows unread badge!
        assert.equal(await cardA.getAttribute("data-focused"), "true", "Concurrent card B update must not steal focus");
        assert.equal(await cardB.getAttribute("data-focused"), "false");
        assert.equal(await cardA.locator(".tp-text").evaluate((el) => el.scrollTop), scrollBeforeB, "Concurrent card B must not fight card A scroll");

        // Inner user scroll-up on Card A MUST NOT be yanked; scrolling back to bottom resumes follow!
        await cardA.locator(".tp-text").evaluate((el) => {
          el.scrollTop = 0;
          el.dispatchEvent(new Event("scroll"));
        });
        runtime.turnProgress.ingest({
          sessionId: "s_lead",
          conversationId: room,
          turnRunId: runA,
          attemptId: `att_${label}_a`,
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "\nLine 26: USER_SCROLLED_UP" },
          at: Date.now(),
        });
        runtime.turnProgress.flush(runA);
        await page.waitForFunction(
          (id) => (document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent ?? "").includes("USER_SCROLLED_UP"),
          runA,
          { timeout: 5000 },
        );
        assert.equal(await cardA.locator(".tp-text").evaluate((el) => el.scrollTop), 0, "User scrolling up .tp-text must not be yanked back");

        await cardA.locator(".tp-text").evaluate((el) => {
          el.scrollTop = el.scrollHeight;
          el.dispatchEvent(new Event("scroll"));
        });
        runtime.turnProgress.ingest({
          sessionId: "s_lead",
          conversationId: room,
          turnRunId: runA,
          attemptId: `att_${label}_a`,
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "\nLine 27: RESUMED_FOLLOW_TAIL" },
          at: Date.now(),
        });
        runtime.turnProgress.flush(runA);
        await page.waitForFunction(
          (id) => (document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent ?? "").includes("RESUMED_FOLLOW_TAIL"),
          runA,
          { timeout: 5000 },
        );
        const visResume = await inspectTailVisibility(runA, "RESUMED_FOLLOW_TAIL");
        assert(visResume.ok, `Expected resumed inner follow tail visible & hit, got ${JSON.stringify(visResume)}`);

        // Click Card B -> switches focus, clears unread indicator, displays CONCURRENT_CARD_B_UPDATE in view!
        await cardB.click();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.equal(await cardB.getAttribute("data-focused"), "true");
        assert.equal(await cardB.getAttribute("data-has-updates"), "false");
        assert.equal(await cardA.getAttribute("data-focused"), "false");
        assert((await cardA.locator(".tp-text").textContent()).includes("RESUMED_FOLLOW_TAIL"), "Collapsed card A must retain full text");
        const visB = await inspectTailVisibility(runB, "CONCURRENT_CARD_B_UPDATE");
        assert(visB.ok, `Clicked card B tail must be visible & hit, got ${JSON.stringify(visB)}`);
      }

      // At short 720x465, verify outer #turnProgressBar manual scroll-up respect & resume with 5 concurrent cards!
      if (label === "zoom200_720x465") {
        const extraRuns = [
          ["s_builder", "run_b1_cx06_extra_c"],
          ["s_reviewer", "run_b1_cx06_extra_d"],
          [codexSession.id, "run_b1_cx06_extra_e"],
        ];
        for (const [sid, eid] of extraRuns) {
          runtime.turnProgress.ingest({
            sessionId: sid,
            conversationId: room,
            turnRunId: eid,
            attemptId: `att_${eid}`,
            bindingEpoch: sid === "s_builder" ? 2 : 1,
            deliveryConfirmed: true,
            delta: { kind: "text_delta", text: `${initialLines}\nLine 25: OUTER_EXTRA_${eid}` },
            at: Date.now(),
          });
        }
        runtime.turnProgress.flush();
        const cardE = page.locator(`#turnProgressBar [data-turn-progress="run_b1_cx06_extra_e"]`);
        await cardE.waitFor({ state: "visible", timeout: 5000 });
        await cardE.click();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const visE1 = await inspectTailVisibility("run_b1_cx06_extra_e", "OUTER_EXTRA_run_b1_cx06_extra_e");
        assert(visE1.ok, `Focused bottom card E must be scrolled into outer bar view, got ${JSON.stringify(visE1)}`);

        // Manually scroll outer #turnProgressBar up to top -> new delta on card E MUST NOT yank outer bar!
        await page.evaluate(() => {
          const bar = document.getElementById("turnProgressBar");
          bar.scrollTop = 0;
          bar.dispatchEvent(new Event("scroll"));
        });
        runtime.turnProgress.ingest({
          sessionId: codexSession.id,
          conversationId: room,
          turnRunId: "run_b1_cx06_extra_e",
          attemptId: "att_run_b1_cx06_extra_e",
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "\nLine 26: OUTER_USER_UP" },
          at: Date.now(),
        });
        runtime.turnProgress.flush("run_b1_cx06_extra_e");
        await page.waitForFunction(
          () => (document.querySelector('#turnProgressBar [data-turn-progress="run_b1_cx06_extra_e"] .tp-text')?.textContent ?? "").includes("OUTER_USER_UP"),
          null,
          { timeout: 5000 },
        );
        const outerTopWhileUp = await page.evaluate(() => document.getElementById("turnProgressBar").scrollTop);
        assert.equal(outerTopWhileUp, 0, "User scrolling outer #turnProgressBar up must not be yanked back");

        // Scroll outer #turnProgressBar back to bottom -> follow resumes cleanly!
        await page.evaluate(() => {
          const bar = document.getElementById("turnProgressBar");
          bar.scrollTop = bar.scrollHeight;
          bar.dispatchEvent(new Event("scroll"));
        });
        runtime.turnProgress.ingest({
          sessionId: codexSession.id,
          conversationId: room,
          turnRunId: "run_b1_cx06_extra_e",
          attemptId: "att_run_b1_cx06_extra_e",
          bindingEpoch: 1,
          deliveryConfirmed: true,
          delta: { kind: "text_delta", text: "\nLine 27: OUTER_RESUMED_TAIL" },
          at: Date.now(),
        });
        runtime.turnProgress.flush("run_b1_cx06_extra_e");
        await page.waitForFunction(
          () => (document.querySelector('#turnProgressBar [data-turn-progress="run_b1_cx06_extra_e"] .tp-text')?.textContent ?? "").includes("OUTER_RESUMED_TAIL"),
          null,
          { timeout: 5000 },
        );
        const visE3 = await inspectTailVisibility("run_b1_cx06_extra_e", "OUTER_RESUMED_TAIL");
        assert(visE3.ok, `Outer bar scroll-back must resume follow, got ${JSON.stringify(visE3)}`);

        for (const [sid, eid] of extraRuns) {
          runtime.turnProgress.finish(sid, { turnRunId: eid, reason: "completed" });
        }
      }

      runtime.turnProgress.finish("s_lead", { turnRunId: runA, reason: "completed" });
      runtime.turnProgress.finish(codexSession.id, { turnRunId: runB, reason: "completed" });
      await cardA.waitFor({ state: "detached", timeout: 5000 });
    }

    // Continuous boundary-viewport & height-monotonicity sweep (B1-CX-07 + UX-B1-05):
    // Mount dual full-load cards once and resize smoothly across critical boundary heights/widths
    // (including 320x568, 667x375, 844x390, 720x520->521->540->560->561->575->600->640) to prove
    // zero height cliffs, strictly monotonic #messages visibility, and zero card overflow.
    const sweepRunA = "run_b1_sweep_a";
    const sweepRunB = "run_b1_sweep_b";
    await page.setViewportSize({ width: 720, height: 465 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: sweepRunA,
      attemptId: "att_sweep_a",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "tool", tool: { id: "t1_sweep", name: "keelbay_room", status: "completed" } },
      at: Date.now(),
    });
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: sweepRunA,
      attemptId: "att_sweep_a",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "tool", tool: { id: "t2_sweep", name: "Search Docs 索引", status: "running" } },
      at: Date.now(),
    });
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: sweepRunA,
      attemptId: "att_sweep_a",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: {
        kind: "host_plan",
        ephemeral: true,
        items: [
          { id: "p1", title: "Step A", status: "completed" },
          { id: "p2", title: "Step B", status: "in_progress" },
          { id: "p3", title: "Step C", status: "pending" },
        ],
      },
      at: Date.now(),
    });
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: sweepRunA,
      attemptId: "att_sweep_a",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: `${fullLoadPrefix}${initialLines}\nLine 25b: AUTO_BOTTOM_DUAL_TAIL` },
      at: Date.now(),
    });
    runtime.turnProgress.ingest({
      sessionId: codexSession.id,
      conversationId: room,
      turnRunId: sweepRunB,
      attemptId: "att_sweep_b",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: initialLines },
      at: Date.now(),
    });
    runtime.turnProgress.flush();
    const sweepCardA = page.locator(`#turnProgressBar [data-turn-progress="${sweepRunA}"]`);
    await sweepCardA.waitFor({ state: "visible", timeout: 5000 });
    await page.waitForFunction(
      (id) => (document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-text`)?.textContent ?? "").includes("AUTO_BOTTOM_DUAL_TAIL"),
      sweepRunA,
      { timeout: 5000 },
    );

    const continuousSweepMetrics = {};
    const sweepCases = [
      ["land_667x375", 667, 375, 45],
      ["land_844x390", 844, 390, 55],
      ["zoom_720x465", 720, 465, 110],
      ["vga_640x480", 640, 480, 110],
      ["edge_720x520", 720, 520, 130],
      ["edge_720x521", 720, 521, 130],
      ["edge_720x540", 720, 540, 140],
      ["edge_720x560", 720, 560, 145],
      ["edge_720x561", 720, 561, 145],
      ["edge_720x575", 720, 575, 150],
      ["edge_720x600", 720, 600, 160],
      ["edge_720x640", 720, 640, 175],
      ["se_320x568", 320, 568, 100],
      ["mob_390x568", 390, 568, 130],
      ["se_320x640", 320, 640, 130],
    ];
    for (const [key, width, height, minMsg] of sweepCases) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const m = await inspectTailVisibility(sweepRunA, "AUTO_BOTTOM_DUAL_TAIL");
      continuousSweepMetrics[key] = {
        ok: m.ok,
        barHeight: m.barHeight,
        barOverflow: m.barOverflow,
        cardOverflow: m.cardOverflow,
        msgVisibleHeight: m.msgVisibleHeight,
        msgHitCount: m.msgHitCount,
        msgRowHitCount: m.msgRowHitCount,
        inIntersection: m.inIntersection,
        hitText: m.hitText,
        headFullyVisible: m.headFullyVisible,
        badgeFullyVisible: m.badgeFullyVisible,
        submetaMaskedOk: m.submetaMaskedOk,
      };
      assert(m.ok, `continuous sweep ${key}: failed UX/B1 check: ${JSON.stringify(m)}`);
      assert(m.cardOverflow <= 1, `continuous sweep ${key}: cardOverflow=${m.cardOverflow}`);
      assert(m.headFullyVisible && m.headHitSelf, `continuous sweep ${key}: .tp-head clipped/unhittable`);
      assert(m.badgeFullyVisible && m.badgeHitSelf, `continuous sweep ${key}: .tp-badge clipped/unhittable`);
      assert(m.submetaMaskedOk, `continuous sweep ${key}: submeta fade mask missing`);
      assert(m.msgVisibleHeight >= minMsg, `continuous sweep ${key}: msgVisibleHeight=${m.msgVisibleHeight} < ${minMsg}`);
      assert(m.msgHitCount >= 3 && m.msgRowHitCount >= 1, `continuous sweep ${key}: msgHit=${m.msgHitCount}, msgRowHit=${m.msgRowHitCount}`);
      assert(m.barBottom <= m.composerTop + 1, `continuous sweep ${key}: barBottom ${m.barBottom} > composerTop ${m.composerTop}`);
      assert.equal(m.docOverflow, 0, `continuous sweep ${key}: docOverflow=${m.docOverflow}`);
      assert(m.inIntersection && m.hitText, `continuous sweep ${key}: tail out of intersection / unhittable`);
    }
    // Verify strict height monotonicity along fixed width=720 from 465px -> 640px (ZERO cliff at 520->521 or 560->561!)
    const mono720 = ["zoom_720x465", "edge_720x520", "edge_720x521", "edge_720x540", "edge_720x560", "edge_720x561", "edge_720x575", "edge_720x600", "edge_720x640"];
    for (let i = 1; i < mono720.length; i++) {
      const prevKey = mono720[i - 1];
      const currKey = mono720[i];
      const prevH = continuousSweepMetrics[prevKey].msgVisibleHeight;
      const currH = continuousSweepMetrics[currKey].msgVisibleHeight;
      assert(currH >= prevH - 2, `Non-monotonic #messages cliff between ${prevKey} (${prevH}px) and ${currKey} (${currH}px)`);
    }

    // ── B1-CX-07b Adversarial Attachment + Multi-line Draft + Short Landscape Matrix ──
    // Proves ResizeObserver dynamic height budgeting preserves readable #messages + clickable
    // audience/send controls across short EN & long CJK attachments, multi-line drafts,
    // attachment removal, disclosure expand/collapse, and user scroll-up preservation!
    const attachmentMatrix = {};
    const waitFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
    const inputEl = page.locator("#messageInput");

    const attachCases = [
      ["land_568x320", 568, 320, 44],
      ["land_640x360", 640, 360, 48],
      ["land_720x360", 720, 360, 48],
      ["land_667x375", 667, 375, 50],
      ["land_812x375", 812, 375, 50],
      ["land_844x390", 844, 390, 52],
      ["zoom_720x465", 720, 465, 80],
      ["edge_720x521", 720, 521, 100],
      ["edge_720x561", 720, 561, 110],
      ["edge_720x575", 720, 575, 115],
      ["edge_720x640", 720, 640, 140],
      ["se_320x568", 320, 568, 80],
      ["narrow_320x720", 320, 720, 140],
      ["mobile_390x844", 390, 844, 220],
      ["desktop_1440x930", 1440, 930, 240],
    ];
    for (const [key, width, height, minMsg] of attachCases) {
      await page.setViewportSize({ width, height });
      await waitFrames();
      const row = {};

      // 1) Initial (empty draft, no attachment)
      await inputEl.fill("");
      if (await page.locator("#removeAttachment").isVisible()) await page.click("#removeAttachment");
      await waitFrames();
      const mInit = await inspectTailVisibility(sweepRunA, "AUTO_BOTTOM_DUAL_TAIL");
      assert(mInit.ok, `attachMatrix ${key} [initial]: failed: ${JSON.stringify(mInit)}`);
      assert(mInit.msgVisibleHeight >= minMsg && mInit.msgRowHitCount >= 1, `attachMatrix ${key} [initial]: msgVisibleHeight=${mInit.msgVisibleHeight} < ${minMsg}, rows=${mInit.msgRowHitCount}`);
      assert(mInit.controlsAllHit, `attachMatrix ${key} [initial]: controls blocked: ${JSON.stringify(mInit.controls)}`);
      row.initial = { density: mInit.density, msg: mInit.msgVisibleHeight, bar: mInit.barHeight, rows: mInit.msgRowHitCount };

      // 2) Single-line draft + 10B EN file (`fees-example.txt`, exact pb1-sweep-0606 counterexample!)
      await inputEl.fill("Please verify fees-example.txt before shipping");
      await page.setInputFiles("#fileInput", {
        name: "fees-example.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("0123456789"),
      });
      await page.locator("#attachmentPreview").waitFor({ state: "visible", timeout: 5000 });
      await waitFrames();
      const mShortFile = await inspectTailVisibility(sweepRunA, "AUTO_BOTTOM_DUAL_TAIL");
      assert(mShortFile.ok, `attachMatrix ${key} [file_short]: failed: ${JSON.stringify(mShortFile)}`);
      assert(mShortFile.msgVisibleHeight >= minMsg && mShortFile.msgRowHitCount >= 1, `attachMatrix ${key} [file_short]: msgVisibleHeight=${mShortFile.msgVisibleHeight} < ${minMsg}, rows=${mShortFile.msgRowHitCount}`);
      assert(mShortFile.controlsAllHit, `attachMatrix ${key} [file_short]: controls blocked: ${JSON.stringify(mShortFile.controls)}`);
      assert.equal(mShortFile.docOverflow, 0, `attachMatrix ${key} [file_short]: docOverflow=${mShortFile.docOverflow}`);
      row.fileShort = { density: mShortFile.density, msg: mShortFile.msgVisibleHeight, bar: mShortFile.barHeight, rows: mShortFile.msgRowHitCount };

      // 3) Long Chinese filename + 5-line draft (simultaneous worst-case composer expansion!)
      if (key === "land_568x320" || key === "land_640x360" || key === "land_667x375" || key === "land_720x360" || key === "land_812x375" || key === "se_320x568") {
        await inputEl.fill("第一行草稿说明\n第二行补充边界\n第三行核对受众\n第四行确认附件\n第五行继续输入");
        await page.setInputFiles("#fileInput", {
          name: "2026年12月跨境结算与多维度费率对照及历史复核归档说明样本文件.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("中文费率示例内容"),
        });
        await waitFrames();
        const mMultiLong = await inspectTailVisibility(sweepRunA, "AUTO_BOTTOM_DUAL_TAIL");
        assert(mMultiLong.ok, `attachMatrix ${key} [multiline+long_zh]: failed: ${JSON.stringify(mMultiLong)}`);
        assert(mMultiLong.msgVisibleHeight >= 40 && mMultiLong.msgRowHitCount >= 1, `attachMatrix ${key} [multiline+long_zh]: msgVisibleHeight=${mMultiLong.msgVisibleHeight}, rows=${mMultiLong.msgRowHitCount}`);
        assert(mMultiLong.controlsAllHit, `attachMatrix ${key} [multiline+long_zh]: controls blocked: ${JSON.stringify(mMultiLong.controls)}`);
        assert.equal(mMultiLong.docOverflow, 0, `attachMatrix ${key} [multiline+long_zh]: docOverflow=${mMultiLong.docOverflow}`);
        row.multilineLongZh = { density: mMultiLong.density, msg: mMultiLong.msgVisibleHeight, bar: mMultiLong.barHeight, rows: mMultiLong.msgRowHitCount };
      }

      // 4) Remove attachment via clickable #removeAttachment -> returns smoothly to draft state
      await page.click("#removeAttachment");
      await page.locator("#attachmentPreview").waitFor({ state: "hidden", timeout: 5000 });
      await inputEl.fill("Draft restored after removing attachment");
      await waitFrames();
      const mRemoved = await inspectTailVisibility(sweepRunA, "AUTO_BOTTOM_DUAL_TAIL");
      assert(mRemoved.ok, `attachMatrix ${key} [removed_file]: failed: ${JSON.stringify(mRemoved)}`);
      assert(mRemoved.msgVisibleHeight >= minMsg && mRemoved.msgRowHitCount >= 1, `attachMatrix ${key} [removed_file]: msgVisibleHeight=${mRemoved.msgVisibleHeight} < ${minMsg}`);
      assert(mRemoved.controlsAllHit, `attachMatrix ${key} [removed_file]: controls blocked: ${JSON.stringify(mRemoved.controls)}`);
      row.removed = { density: mRemoved.density, msg: mRemoved.msgVisibleHeight, bar: mRemoved.barHeight, rows: mRemoved.msgRowHitCount };

      attachmentMatrix[key] = row;
    }

    // 5) Verify interactive disclosure toggle + user scroll-up preservation across attachment add/remove on 667x375 & 568x320!
    await page.setViewportSize({ width: 667, height: 375 });
    await inputEl.fill("");
    await waitFrames();
    assert.equal(await page.locator("#turnProgressBar").getAttribute("data-density"), "full", "667x375 without attachment should restore full density");
    // Manually scroll up .tp-text on 667x375 -> attach file (full -> compact-meta) -> remove file (compact-meta -> full) -> scrollTop MUST stay 0!
    await sweepCardA.locator(".tp-text").evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.setInputFiles("#fileInput", {
      name: "fees-example.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("0123456789"),
    });
    await page.locator("#attachmentPreview").waitFor({ state: "visible", timeout: 5000 });
    await waitFrames();
    const densityWithFile667 = await page.locator("#turnProgressBar").getAttribute("data-density");
    assert(densityWithFile667 === "compact-meta" || densityWithFile667 === "strip", `Expected compact/strip on 667x375 w/ file, got ${densityWithFile667}`);
    if (densityWithFile667 === "compact-meta") {
      assert.equal(await sweepCardA.locator(".tp-text").evaluate((el) => el.scrollTop), 0, "Attaching file must NOT yank manually scrolled-up .tp-text");
      // Click Details/详情 toggle to expand submeta on demand, then collapse back
      const toggleBtn = sweepCardA.locator(".tp-toggle");
      await toggleBtn.click();
      await waitFrames();
      assert.equal(await toggleBtn.getAttribute("aria-expanded"), "true");
      assert.equal(await sweepCardA.getAttribute("data-submeta-expanded"), "true");
      await toggleBtn.click();
      await waitFrames();
      assert.equal(await toggleBtn.getAttribute("aria-expanded"), "false");
    }
    await page.click("#removeAttachment");
    await page.locator("#attachmentPreview").waitFor({ state: "hidden", timeout: 5000 });
    await waitFrames();
    assert.equal(await page.locator("#turnProgressBar").getAttribute("data-density"), "full", "Removing attachment on 667x375 must smoothly expand back to full");
    assert.equal(await sweepCardA.locator(".tp-text").evaluate((el) => el.scrollTop), 0, "Removing file must NOT yank manually scrolled-up .tp-text");

    // Verify strip Expand / Collapse toggle on 568x320 with attachment
    await page.setViewportSize({ width: 568, height: 320 });
    await page.setInputFiles("#fileInput", {
      name: "fees-example.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("0123456789"),
    });
    await page.locator("#attachmentPreview").waitFor({ state: "visible", timeout: 5000 });
    await waitFrames();
    assert.equal(await page.locator("#turnProgressBar").getAttribute("data-density"), "strip", "568x320 w/ attachment should enter strip density");
    const stripToggle = sweepCardA.locator(".tp-toggle");
    await stripToggle.click();
    await waitFrames();
    assert.equal(await stripToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#turnProgressBar").getAttribute("data-density"), "compact-meta");
    await stripToggle.click();
    await waitFrames();
    assert.equal(await page.locator("#turnProgressBar").getAttribute("data-density"), "strip");
    await page.click("#removeAttachment");
    await page.locator("#attachmentPreview").waitFor({ state: "hidden", timeout: 5000 });
    await inputEl.fill("");
    await waitFrames();

    runtime.turnProgress.finish("s_lead", { turnRunId: sweepRunA, reason: "completed" });
    runtime.turnProgress.finish(codexSession.id, { turnRunId: sweepRunB, reason: "completed" });
    await sweepCardA.waitFor({ state: "detached", timeout: 5000 });
    await page.setViewportSize({ width: 1440, height: 930 });

    // ── Scenario 6d (b1-wait-0427): Silent waiting_host/running_silent elapsed ticker advances smoothly with 0 snapshots ──
    const silentRunId = "run_b1_wait_0427";
    const snapsBeforeSilentTick = snapshotPosts;
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: silentRunId,
      attemptId: "att_silent_tick",
      bindingEpoch: 1,
      deliveryConfirmed: false,
      delta: { kind: "stage", stage: "waiting_host" },
      at: Date.now() - 1000,
    });
    runtime.turnProgress.flush(silentRunId);
    const silentCard = page.locator(`#turnProgressBar [data-turn-progress="${silentRunId}"]`);
    await silentCard.waitFor({ state: "visible", timeout: 5000 });
    const initialElapsedLabel = (await silentCard.locator(".tp-meta").textContent()) ?? "";
    const initialSeconds = Number.parseInt(initialElapsedLabel, 10);
    assert(Number.isFinite(initialSeconds) && initialSeconds >= 1, `Expected >=1s initial elapsed label, got "${initialElapsedLabel}"`);
    await page.waitForFunction(
      ({ id, minSec }) => {
        const txt = document.querySelector(`#turnProgressBar [data-turn-progress="${id}"] .tp-meta`)?.textContent ?? "";
        const val = Number.parseInt(txt, 10);
        return Number.isFinite(val) && val >= minSec;
      },
      { id: silentRunId, minSec: initialSeconds + 2 },
      { timeout: 4500 },
    );
    assert.equal(snapshotPosts - snapsBeforeSilentTick, 0, "Elapsed ticker must trigger 0 POST /api/snapshot requests");
    runtime.turnProgress.finish("s_lead", { turnRunId: silentRunId, reason: "completed" });
    await silentCard.waitFor({ state: "detached", timeout: 5000 });

    // ── Scenario 7 (pagehide / pageshow lifecycle): hides stale preview & releases SSE, reconnects cleanly on pageshow ──
    const phRunId = "run_pagehide_lifecycle";
    runtime.turnProgress.ingest({
      sessionId: "s_lead",
      conversationId: room,
      turnRunId: phRunId,
      attemptId: "att_pagehide",
      bindingEpoch: 1,
      deliveryConfirmed: true,
      delta: { kind: "text_delta", text: "BEFORE_PAGEHIDE" },
      at: Date.now(),
    });
    runtime.turnProgress.flush(phRunId);
    const phCard = page.locator(`#turnProgressBar [data-turn-progress="${phRunId}"]`);
    await phCard.waitFor({ state: "visible", timeout: 5000 });
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    await phCard.waitFor({ state: "detached", timeout: 2000 });
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await phCard.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await phCard.locator(".tp-text").textContent(), "BEFORE_PAGEHIDE");
    runtime.turnProgress.finish("s_lead", { turnRunId: phRunId, reason: "completed" });
    await phCard.waitFor({ state: "detached", timeout: 5000 });

    console.log(
      JSON.stringify({
        ok: true,
        codexDomBytes,
        revokeNativeAccessMs: Number(revokeElapsedMs.toFixed(1)),
        revResults,
        snapshotsDuring90Burst: snapshotsDuringBurst,
        b1Cx01Verified: true,
        b1Cx02Verified: true,
        b1Cx03Verified: true,
        b1V203Verified: true,
        b1V204ViewportMetrics: viewportMetrics,
        b1Cx07ContinuousSweep: continuousSweepMetrics,
        b1Cx07bAttachmentMatrix: attachmentMatrix,
        b1V206PlanI18nVerified: true,
        b1Wait0427ElapsedTickerVerified: true,
        pagehideLifecycleVerified: true,
      }),
    );
  },
  {
    seedDemo: true,
    native: (home, onTurnEnd, mcp) => {
      const codexHome = join(home, "codex-home");
      codexWorkdir = join(home, "codex-work");
      mkdirSync(codexWorkdir, { recursive: true });
      seedCodexRollout(codexHome, "stream-codex-1", codexWorkdir);
      codexReleaseFile = join(home, "codex-release.flag");

      codexBin = makeScript(
        home,
        "fake-stream-codex.mjs",
        `
        import { existsSync } from "node:fs";
        const releaseFile = ${JSON.stringify(codexReleaseFile)};
        process.stdin.resume();
        process.stdin.on("end", async () => {
          const writeBuf = async (buf) => {
            if (!process.stdout.write(buf)) await new Promise((r) => process.stdout.once("drain", r));
          };
          await writeBuf(Buffer.from(JSON.stringify({ type: "turn.started" }) + "\\n", "utf8"));
          await writeBuf(Buffer.from(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "PRIVATE_REASONING_LEAK" } }) + "\\n", "utf8"));
          // 1B/2B split multi-byte Chinese & Emoji
          const splitLine = Buffer.from(JSON.stringify({ type: "item.agent_message.delta", item_id: "c1", delta: "中文分片测试🚀🧪" }) + "\\n", "utf8");
          for (let i = 0; i < splitLine.length; i += (i % 2 === 0 ? 1 : 2)) {
            await writeBuf(splitLine.subarray(i, Math.min(splitLine.length, i + (i % 2 === 0 ? 1 : 2))));
          }
          // Single 210,000 B Chinese burst + tail marker
          const huge = "汉".repeat(70_000) + "尾标END_210K🚀";
          await writeBuf(Buffer.from(JSON.stringify({ type: "item.agent_message.delta", item_id: "c1", delta: huge }) + "\\n", "utf8"));
          while (!existsSync(releaseFile)) await new Promise((r) => setTimeout(r, 25));
          await writeBuf(Buffer.from(JSON.stringify({ type: "turn.completed" }) + "\\n", "utf8"));
          process.stdout.end();
        });
        `,
      );

      const agyHome = join(home, "antigravity-cli");
      agyWorkdir = join(home, "agy-work");
      mkdirSync(agyWorkdir, { recursive: true });
      seedHome(agyHome, "stream-acp-1", { workdir: agyWorkdir });
      agyConfirmFile = join(home, "agy-confirm.flag");
      agyFinishFile = join(home, "agy-finish.flag");

      agyBin = makeScript(
        home,
        "fake-stream-acp.mjs",
        `
        import { appendFileSync, existsSync } from "node:fs";
        import { spawn } from "node:child_process";
        import { createInterface } from "node:readline";
        import { join } from "node:path";
        const agyHome = ${JSON.stringify(agyHome)};
        const confirmFile = ${JSON.stringify(agyConfirmFile)};
        const finishFile = ${JSON.stringify(agyFinishFile)};
        const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
        let sessionId = "";
        let transcriptPath = "";
        let mcpClient;
        async function attachMcp(mcp) {
          mcpClient = spawn(mcp.command, mcp.args, { stdio: ["pipe", "pipe", "ignore"] });
          const push = (v) => mcpClient.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\\n");
          push({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stream-e2e", version: "1" } } });
          for await (const line of createInterface({ input: mcpClient.stdout })) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              push({ method: "notifications/initialized" });
              push({ id: 2, method: "tools/list" });
            } else if (msg.id === 2) {
              return;
            }
          }
        }
        for await (const line of createInterface({ input: process.stdin })) {
          const frame = JSON.parse(line);
          if (frame.method === "initialize") {
            send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          } else if (frame.method === "session/load") {
            sessionId = frame.params.sessionId;
            transcriptPath = join(agyHome, "brain", sessionId, ".system_generated/logs/transcript_full.jsonl");
            if (frame.params.mcpServers?.[0]) await attachMcp(frame.params.mcpServers[0]);
            for (let i = 0; i < 20; i += 1) {
              send({
                method: "session/update",
                params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HIST_OLD_MSG_" + i } } },
              });
            }
            send({ id: frame.id, result: { sessionId, models: { currentModelId: "default", availableModels: [{ modelId: "default" }] } } });
          } else if (frame.method === "session/prompt") {
            const promptText = frame.params.prompt[0].text;
            send({
              method: "session/update",
              params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_THOUGHT_LEAK" } } },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "t_room",
                  rawInput: { ServerName: "keelbay", ToolName: "keelbay_room", Arguments: { secret: "SECRET_ARG_LEAK" } },
                },
              },
            });
            // B1-CX-03: status-only update preserves "keelbay_room"; title-only hides path; spaced/Chinese preserved
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "t_room",
                  status: "completed",
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "t_title_only",
                  title: "Read /example/SYNTHETIC_INPUT.csv",
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "t_spaced",
                  rawInput: { ToolName: "Search Docs 索引" },
                },
              },
            });
            send({
              method: "session/update",
              params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP确认前中文" } } },
            });
            (async () => {
              while (!existsSync(confirmFile)) await new Promise((r) => setTimeout(r, 20));
              appendFileSync(
                transcriptPath,
                JSON.stringify({
                  step_index: 2,
                  created_at: new Date().toISOString(),
                  type: "USER_INPUT",
                  status: "DONE",
                  content: "<USER_REQUEST>\\n" + promptText + "\\n</USER_REQUEST>",
                }) + "\\n",
              );
              while (!existsSync(finishFile)) await new Promise((r) => setTimeout(r, 30));
              send({ id: 3, result: { stopReason: "end_turn" } });
            })();
          } else if (frame.method === "session/cancel") {
            mcpClient?.stdin.end();
            send({ id: 3, result: { stopReason: "cancelled" } });
            process.exit(0);
          }
        }
        `,
      );

      return [
        new NativeTurnAdapter({
          id: "codex-native",
          dialect: codexDialect(join(codexHome, "sessions")),
          cli: { ...codexCli, binary: async () => codexBin },
          mcp,
          onTurnEnd,
          startTimeoutMs: 15000,
          recentWriteMs: 0,
        }),
        new NativeTurnAdapter({
          id: "antigravity-native",
          dialect: antigravityDialect(agyHome),
          cli: { ...antigravityCli, binary: async () => agyBin },
          mcp,
          onTurnEnd,
          startTimeoutMs: 20000,
          recentWriteMs: 0,
        }),
      ];
    },
  },
);
