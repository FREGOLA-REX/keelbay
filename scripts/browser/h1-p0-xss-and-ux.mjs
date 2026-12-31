// RELEASE rev=5 Real-Chrome E2E Verification:
// 1) KEELBAY-P0-001: Real Chromium stored-XSS negative proof across all 5 rendering surfaces
//    (Chat header/meta, Office workstations, Inspector room overview, Inspector session detail,
//    Sidebar archived sessions) loaded from a restarted legacy SQLite DB containing a malicious
//    session `host` payload, plus live HTTP 422 rejection on `POST /api/sessions`.
// 2) DTS-P-UX-12: Hidden-tab zero-redraw (MutationObserver === 0 across hidden main views on
//    unrelated room traffic), Delivery dirty-cursor gate (0 redundant worktree/diff/work_get/
//    audit_projection/handoff_brief calls across 12 unrelated chat messages, refreshing cleanly
//    on a real Work mutation), and Flow `#traceFilter` focus preservation under traffic.
// 3) DTS-P-UX-13 (partial): `1–4` shortcuts match exact visual order `delivery -> room -> chat -> flow`,
//    and focusing `#sessionSearch` filters the sidebar directly without hijacking focus into `#palette`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../packages/daemon/src/server.ts";
import { fixtureRequest } from "../fixture-http.ts";
import { pairedBrowser } from "../web-fixture.mjs";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay H1 Test",
      GIT_AUTHOR_EMAIL: "h1@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay H1 Test",
      GIT_COMMITTER_EMAIL: "h1@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

const tempRoot = mkdtempSync(join(tmpdir(), "keelbay-h1-chrome-"));
const isolatedHome = realpathSync(mkdtempSync(join(tempRoot, "home-")));
const repoRoot = join(tempRoot, "repo");
const isolationRoot = join(tempRoot, "worktrees");
mkdirSync(repoRoot, { recursive: true });
mkdirSync(isolationRoot, { recursive: true });

process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));

git(repoRoot, ["init", "-b", "main"]);
writeFileSync(join(repoRoot, "README.md"), "# H1 Test Repo\nline 1\n", "utf8");
git(repoRoot, ["add", "."]);
git(repoRoot, ["commit", "-m", "initial"]);
const canonicalRepo = realpathSync(repoRoot);

const xssHostActive = '"><img src=x onerror=window.__pgXss=1>';
const xssHostArchived = '"><img src=x onerror=window.__pgXss=2>';

process.env.KEELBAY_HOME = isolatedHome;

// Phase A: Seed demo room + inject legacy dirty SQLite rows (simulating pre-fix persisted DB) and restart cleanly.
{
  const seed = await startServer(0, { seedDemo: true, native: () => [] });
  try {
    seed.runtime.bus.registerSession({
      session: {
        id: "s_xss_active",
        provider: "codex",
        harness: "cli",
        host: xssHostActive,
        nativeIdentity: "xss-active-native",
        displayName: "LegacyXSSActive",
        alias: "legacy-xss-active",
        communicationEnabled: true,
      },
      participantId: "p_xss_active",
    });
    seed.runtime.bus.joinRoom({ conversationId: "room_dev", participantId: "p_xss_active", historyScope: "full" });
    await seed.runtime.bus.send({
      conversationId: "room_dev",
      target: { kind: "room", id: "room_dev" },
      senderId: "s_xss_active",
      text: "Message from legacy dirty-host session for XSS negative proof.",
      idempotencyKey: "h1-xss-msg-1",
    });

    seed.runtime.bus.registerSession({
      session: {
        id: "s_xss_archived",
        provider: "claude",
        harness: "cli",
        host: xssHostArchived,
        nativeIdentity: "xss-archived-native",
        displayName: "LegacyXSSArchived",
        alias: "legacy-xss-archived",
        communicationEnabled: true,
      },
      participantId: "p_xss_archived",
    });
    seed.runtime.bus.updateSession({ sessionId: "s_xss_archived", archived: true });
    seed.runtime.persist();
  } finally {
    seed.server.closeAllConnections();
    await new Promise((r) => seed.server.close(r));
    seed.runtime.modules.close();
    seed.runtime.store.close();
  }
}

// Phase B: Restart fresh daemon hydrating from the dirty SQLite snapshot and run full real-Chrome verification.
const restarted = await startServer(0, { seedDemo: false, native: () => [] });
const summary = {
  xssSurfacesChecked: [],
  postSessionRejected422: false,
  shortcutsOrder: [],
  sessionSearchKeptPaletteClosed: false,
  deliveryHiddenMutationCount: -1,
  deliveryRedundantFetchCount: -1,
  deliveryPostMutationFetchCount: -1,
  chatHiddenMutationCount: -1,
  flowTraceFilterKeptFocus: false,
  consoleErrors: [],
};

try {
  await pairedBrowser(
    async ({ page, base, owner, tool, call }) => {
      page.on("console", (msg) => {
        if (msg.type() === "error") summary.consoleErrors.push(msg.text());
      });

      const assertNoXss = async (surface) => {
        const res = await page.evaluate(() => ({
          flag: window.__pgXss,
          badImgs: document.querySelectorAll('img[src="x"]').length,
          badScripts: document.querySelectorAll("script").length,
        }));
        assert.equal(res.flag, undefined, `XSS executed on ${surface}!`);
        assert.equal(res.badImgs, 0, `Injected <img> found on ${surface}!`);
        summary.xssSurfacesChecked.push(surface);
      };

      // 1) Live API 422 check on POST /api/sessions
      const badRes = await fixtureRequest(`${base}/api/sessions`, {
        method: "POST",
        body: JSON.stringify({
          provider: "codex",
          nativeIdentity: "live-xss-reject",
          host: xssHostActive,
          harness: "cli",
        }),
      });
      assert.equal(badRes.status, 422, "POST /api/sessions must reject malicious host with 422");
      summary.postSessionRejected422 = true;

      // Navigate into room_dev
      await page.locator('[data-room="room_dev"]').first().click();
      await page.waitForTimeout(250);

      // 2) DTS-P-UX-13: Verify 1–4 shortcuts strictly match visual order `delivery -> room -> chat -> flow`
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      for (const [key, expectedView] of [
        ["1", "delivery"],
        ["2", "room"],
        ["3", "chat"],
        ["4", "flow"],
      ]) {
        await page.keyboard.press(key);
        await page.waitForTimeout(150);
        const activeView = await page.evaluate(
          () => document.querySelector('[data-view][aria-selected="true"]')?.getAttribute("data-view") ?? "",
        );
        assert.equal(activeView, expectedView, `Shortcut '${key}' must activate '${expectedView}', got '${activeView}'`);
        summary.shortcutsOrder.push(`${key}:${activeView}`);
      }

      // 3) DTS-P-UX-13: Focusing `#sessionSearch` MUST NOT open `#palette` (WCAG 3.2.1) and MUST filter sidebar
      await page.locator("#sessionSearch").click();
      await page.waitForTimeout(150);
      assert.equal(
        await page.evaluate(() => Boolean(document.getElementById("palette")?.hasAttribute("open"))),
        false,
        "Focusing #sessionSearch must NOT open #palette dialog",
      );
      await page.fill("#sessionSearch", "LegacyXSS");
      await page.waitForTimeout(150);
      assert.equal(
        await page.evaluate(() => Boolean(document.getElementById("palette")?.hasAttribute("open"))),
        false,
        "Typing in #sessionSearch must NOT open #palette dialog",
      );
      const filteredText = await page.locator("#sessionTree").innerText();
      assert.ok(filteredText.includes("LegacyXSSActive"), "Sidebar search must keep matching session visible");
      summary.sessionSearchKeptPaletteClosed = true;

      // 4) KEELBAY-P0-001 Surface Check 1: Sidebar Archived List (`render.ts:196`)
      await page.evaluate(() => {
        const d = document.getElementById("archivedSessions");
        if (d) d.open = true;
      });
      await page.waitForTimeout(150);
      const archivedText = await page.locator("#archivedList").innerText();
      assert.ok(archivedText.includes("LegacyXSSArchived"), "Archived legacy session must render");
      assert.ok(archivedText.includes("<img src=x onerror=window.__pgXss=2>"), "Archived host must render literally escaped");
      await assertNoXss("sidebar-archived");

      // Clear search and blur input
      await page.fill("#sessionSearch", "");
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await page.waitForTimeout(150);

      // KEELBAY-P0-001 Surface Check 2: Office (`office.ts:46`)
      await page.keyboard.press("2"); // room
      await page.waitForTimeout(250);
      const officeText = await page.locator("#workstations").innerText();
      assert.ok(officeText.includes("LegacyXSSActive"), "Office must render active legacy session");
      assert.ok(officeText.includes("<img src=x onerror=window.__pgXss=1>"), "Office host must render literally escaped");
      await assertNoXss("office-workstations");

      // KEELBAY-P0-001 Surface Check 3: Inspector Room Overview (`inspector.ts:106`)
      const detailsTab = page.locator('[data-right-tab="details"]');
      if (!(await detailsTab.isVisible())) {
        await page.locator("#showInspector").click();
        await page.waitForTimeout(150);
      }
      await detailsTab.click();
      await page.waitForTimeout(200);
      const inspRoomText = await page.locator("#inspector").innerText();
      assert.ok(inspRoomText.includes("LegacyXSSActive"), "Inspector room overview must render legacy member");
      assert.ok(inspRoomText.includes("<img src=x onerror=window.__pgXss=1>"), "Inspector room member host must render escaped");
      await assertNoXss("inspector-room-overview");

      // KEELBAY-P0-001 Surface Check 4: Chat (`chat.ts:318,414`)
      await page.keyboard.press("3"); // chat
      await page.waitForTimeout(250);
      const chatText = await page.locator("#messages").innerText();
      assert.ok(chatText.includes("Message from legacy dirty-host session"), "Chat must display message from dirty-host session");
      await assertNoXss("chat-room");

      // KEELBAY-P0-001 Surface Check 5: Direct Session Chat + Inspector Session Detail (`chat.ts:318` + `inspector.ts:288`)
      await page.locator('[data-session="s_xss_active"]').first().click();
      await page.waitForTimeout(250);
      const directInspText = await page.locator("#inspector").innerText();
      assert.ok(directInspText.includes("<img src=x onerror=window.__pgXss=1>"), "Inspector session detail must render escaped host");
      await assertNoXss("session-direct-and-inspector-detail");

      // Return to room_dev for DTS-P-UX-12 tests
      await page.locator('[data-room="room_dev"]').first().click();
      await page.waitForTimeout(200);

      // 5) DTS-P-UX-12: Seed a real Work + bound Git Worktree so Delivery view loads real diff/audit/handoff
      const builderId = "s_xss_active";
      const plan = await tool("plan_set", {
        roomId: "room_dev",
        objective: "Verify Delivery dirty cursor and hidden-tab zero-redraw",
        autoDispatch: false,
        steps: [{ id: "build", title: "Build change", assignee: builderId, effect: "local", produces: ["summary"] }],
        idempotencyKey: "h1-ux12-plan-1",
      });
      const wt = await tool("worktree_create", {
        repoRoot: canonicalRepo,
        isolationRoot,
        slug: "h1-ux12",
        boundWorkId: plan.workId,
        boundSessionId: builderId,
      });
      writeFileSync(join(wt.worktreePath, "README.md"), "# H1 Test Repo\nline 1\nline 2 added for diff\n", "utf8");

      // Switch to Delivery (`1`) and wait for initial fetches to settle
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await page.keyboard.press("1");
      await page.waitForTimeout(900);

      // Install MutationObserver on hidden main views AND fetch counter on Delivery endpoints
      await page.evaluate(() => {
        window.__hiddenMutCount = 0;
        window.__hiddenMutLog = [];
        const hiddenIds = ["workstations", "activityList", "traceFilter", "graphNodes", "flowTimeline", "messages"];
        window.__hiddenObs = new MutationObserver((records) => {
          for (const rec of records) {
            window.__hiddenMutCount += 1;
            const target = rec.target instanceof Element ? rec.target.id || rec.target.className : rec.target.nodeName;
            window.__hiddenMutLog.push(`${rec.type}:${target}:${rec.attributeName ?? ""}`);
          }
        });
        for (const id of hiddenIds) {
          const el = document.getElementById(id);
          if (el) window.__hiddenObs.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
        }

        window.__deliveryFetchUrls = [];
        const origFetch = window.fetch.bind(window);
        window.__origFetch = origFetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          if (/\/api\/worktrees|keelbay_work_overview|keelbay_work_get|keelbay_audit_projection|keelbay_handoff_brief/.test(url)) {
            window.__deliveryFetchUrls.push(url);
          }
          return origFetch(input, init);
        };
      });

      // Post 12 unrelated chat messages into room_dev and wait for SSE snapshots to process
      for (let i = 1; i <= 12; i++) {
        await owner("/api/conversations/room_dev/send", {
          text: `Unrelated chat chatter #${i} while owner sits on Delivery view.`,
        });
      }
      await page.waitForTimeout(900);

      const afterChatStats = await page.evaluate(() => ({
        hiddenMutCount: window.__hiddenMutCount,
        hiddenMutLog: window.__hiddenMutLog.slice(0, 10),
        deliveryFetchUrls: [...window.__deliveryFetchUrls],
      }));
      summary.deliveryHiddenMutationCount = afterChatStats.hiddenMutCount;
      summary.deliveryRedundantFetchCount = afterChatStats.deliveryFetchUrls.length;
      assert.equal(
        afterChatStats.hiddenMutCount,
        0,
        `Hidden tabs mutated on Delivery view during chat traffic: ${JSON.stringify(afterChatStats.hiddenMutLog)}`,
      );
      assert.equal(
        afterChatStats.deliveryFetchUrls.length,
        0,
        `Delivery view made redundant backend fetches on unrelated chat messages: ${JSON.stringify(afterChatStats.deliveryFetchUrls)}`,
      );

      // Now trigger a REAL Work mutation (dispatch + submit) -> Delivery dirty cursor MUST advance and fetch fresh data!
      const wNow = await tool("work_get", { workId: plan.workId });
      const disp = await tool("work_dispatch", {
        workId: plan.workId,
        expectedRevision: wNow.revision,
        stepId: "build",
        idempotencyKey: "h1-ux12-disp-1",
      });
      await call(builderId, "work_submit", {
        workId: plan.workId,
        attemptId: disp.attemptId,
        items: [{ name: "summary", text: "Completed change with verified dirty cursor." }],
        idempotencyKey: "h1-ux12-sub-1",
      });
      await page.waitForTimeout(900);

      const postMutFetches = await page.evaluate(() => {
        window.__hiddenObs?.disconnect();
        if (window.__origFetch) window.fetch = window.__origFetch;
        return [...window.__deliveryFetchUrls];
      });
      summary.deliveryPostMutationFetchCount = postMutFetches.length;
      assert.ok(
        postMutFetches.length > 0,
        "Delivery view must refresh automatically once a real Work mutation advances deliveryRevision",
      );

      // 6) Hidden-tab zero-redraw while sitting on Chat (`3`)
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await page.keyboard.press("3"); // chat
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        window.__chatHiddenMutCount = 0;
        const hiddenIds = ["deliveryBoard", "workstations", "activityList", "graphNodes", "flowTimeline"];
        window.__chatHiddenObs = new MutationObserver((records) => {
          window.__chatHiddenMutCount += records.length;
        });
        for (const id of hiddenIds) {
          const el = document.getElementById(id);
          if (el) window.__chatHiddenObs.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      });
      for (let i = 1; i <= 6; i++) {
        await owner("/api/conversations/room_dev/send", { text: `Active chat traffic #${i}` });
      }
      await page.waitForTimeout(600);
      const chatHiddenMut = await page.evaluate(() => {
        window.__chatHiddenObs?.disconnect();
        return window.__chatHiddenMutCount;
      });
      summary.chatHiddenMutationCount = chatHiddenMut;
      assert.equal(chatHiddenMut, 0, `Hidden tabs mutated while sitting on Chat view: ${chatHiddenMut}`);

      // 7) Flow `#traceFilter` focus preservation under incoming room traffic (`DTS-P-UX-12`)
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await page.keyboard.press("4"); // flow
      await page.waitForTimeout(250);
      await page.locator("#traceFilter").focus();
      for (let i = 1; i <= 3; i++) {
        await owner("/api/conversations/room_dev/send", { text: `Flow traffic while #traceFilter focused #${i}` });
      }
      await page.waitForTimeout(500);
      const focusedId = await page.evaluate(() => document.activeElement?.id ?? "");
      assert.equal(focusedId, "traceFilter", `#traceFilter lost focus during room traffic (focused=${focusedId})`);
      summary.flowTraceFilterKeptFocus = true;

      await assertNoXss("final-check");
      assert.deepEqual(summary.consoleErrors, [], `Console errors observed: ${JSON.stringify(summary.consoleErrors)}`);
    },
    { runtime: restarted.runtime, port: restarted.port, seedDemo: false, dir: tempRoot + "/" },
  );
} finally {
  restarted.server.closeAllConnections();
  await new Promise((r) => restarted.server.close(r));
  restarted.runtime.modules.close();
  restarted.runtime.store.close();
}

console.log(JSON.stringify({ ok: true, summary }, null, 2));
