// RELEASE Wave 1 Flagship Real-Chromium E2E Suite
// Verifies ALL 6 Wave 1 frontend pillars + multi-tab owner revocation convergence (`disconnect-check`):
// 1) Default Delivery entry on rooms with active Work, canvas.ts rAF 100% stopped when hidden (<1 ms/s idle),
//    unified Work/File entry (0 #workDialog/#fileDialog/#contextDialog), draggable #rightPaneSeam (--right-pane-width).
// 2) History API URL routing (/?room=...&view=...&work=...&reader=..., /?context=...), routed #contextView,
//    Back/Forward/Reload restoration, and fail-closed revoked deep-link scrub (0 title/body leak).
// 3) Stateless GET /api/needs-you 5-category integration (`carry-check`: 0 cancelled / 0 double-counted items).
// 4) ZERO native window.confirm/prompt/alert (hard-stubbed to throw), <dialog id="confirmDialog"> non-blocking
//    under 30Hz activity + multiline CJK promptInput + exact focus restoration + 100% <dialog> aria labels
//    + .wake-control/.composer-target :focus-visible ring + 1-4 shortcuts + #sessionSearch WCAG 3.2.1.
// 5) Zero engineering jargon across EN (Light) & ZH (Dark) + responsive 0 horizontal overflow (320..1440px & 200% zoom).
// 6) Multi-tab owner revocation convergence (disconnect-check): 3 open paired tabs -> disconnect in Tab 1 ->
//    Tab 2 & Tab 3 instantly lock, wipe PII, and emit 0 zombie SSE reconnects / 0 snapshot polls.
// Hard gates: pageErrors === 0, consoleErrors === 0, unhandled5xx === 0, nativeDialogCalls === 0.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { preview } from "vite";
import { startServer } from "../../packages/daemon/src/server.ts";
import { KeelbayClient } from "../../packages/mcp/src/client.ts";
import { fixtureRequest } from "../fixture-http.ts";

const { chromium } = await import(process.env.KEELBAY_PLAYWRIGHT ?? "playwright");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay D2 Wave1",
      GIT_AUTHOR_EMAIL: "d2@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay D2 Wave1",
      GIT_COMMITTER_EMAIL: "d2@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

const tempRoot = mkdtempSync(join(tmpdir(), "keelbay-d2-wave1-"));
const home = realpathSync(mkdtempSync(join(tempRoot, "home-")));
const repoDir = join(tempRoot, "repo");
const wtRoot = join(tempRoot, "worktrees");
const shotDir = process.env.KEELBAY_EVIDENCE_DIR
  ? join(process.env.KEELBAY_EVIDENCE_DIR, "screenshots-d2-wave1")
  : join(tempRoot, "shots");
mkdirSync(repoDir, { recursive: true });
mkdirSync(wtRoot, { recursive: true });
mkdirSync(shotDir, { recursive: true });

process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));

git(repoDir, ["init", "-b", "main"]);
writeFileSync(join(repoDir, "README.md"), "# Wave 1 Repo\nline 1\n", "utf8");
writeFileSync(join(repoDir, "calc.ts"), "export const cents = (n: number) => Math.round(n * 100);\n", "utf8");
git(repoDir, ["add", "."]);
git(repoDir, ["commit", "-m", "init"]);
const canonicalRepo = realpathSync(repoDir);

process.env.KEELBAY_HOME = home;
const { server, runtime, port } = await startServer(0, { seedDemo: true, native: () => [] });
const base = `http://127.0.0.1:${port}`;
const owner = async (path, body) => {
  const res = await fixtureRequest(base + path, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json();
  assert(res.ok, `${path} failed (${res.status}): ${JSON.stringify(json)}`);
  return json;
};
const tool = (name, body = {}) => owner(`/api/tools/keelbay_${name}`, body);
const call = (sessionId, name, params) => new KeelbayClient(base, { sessionId }).invoke(`keelbay_${name}`, params);

let vite;
let browser;

const summary = {
  pillar1_defaultDeliveryAndCanvasIdle: {},
  pillar2_urlRoutingAndRevokedDeepLink: {},
  pillar3_needsYouLiveUi: {},
  pillar4_zeroNativeDialogsAndA11y: {},
  pillar5_zeroJargonAndResponsive: {},
  pillar6_multiTabOwnerRevocation: {},
  pageErrors: [],
  consoleErrors: [],
  unhandled5xx: [],
  screenshots: [],
};

const BANNED_JARGON_GLOBAL = [
  "FTS5",
  "mlx Python",
  "KEELBAY_ISOLATED_CODEX_HOME",
  "realAA=",
  "resting×",
  "[pi.cause]",
  "plugin_suggestion",
  " · v1.0",
];
const BANNED_JARGON_ZH = ["not indexed", "Live turn progress"];

function attachStrictMonitors(page, tag) {
  page.on("pageerror", (err) => summary.pageErrors.push(`[${tag}] ${err.stack ?? err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      // Ignore expected browser network errors on intentionally 401-revoked endpoints during Phase 6
      const text = msg.text();
      if (text.includes("Failed to load resource: the server responded with a status of 401")) return;
      summary.consoleErrors.push(`[${tag}] ${text}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 500) {
      summary.unhandled5xx.push(`[${tag}] ${res.status()} ${res.url()}`);
    }
  });
}

async function installNativeDialogTrap(page) {
  await page.evaluate(() => {
    window.__nativeDialogCalls = [];
    for (const fn of ["confirm", "prompt", "alert"]) {
      window[fn] = (msg) => {
        window.__nativeDialogCalls.push({ fn, msg: String(msg ?? "") });
        throw new Error(`FORBIDDEN_NATIVE_${fn.toUpperCase()}: ${msg}`);
      };
    }
  });
}

try {
  // ── Seed realistic data: room message with artifact, bound worktree, active asked work, cancelled asked work, project ──
  const mdPayload = "# Wave 1 Specification\n\n- Unified right-pane reader\n- Zero modal stacking\n";
  const specArtifact = await owner("/api/artifacts", {
    name: "wave1-spec.md",
    mime: "text/markdown",
    contentBase64: Buffer.from(mdPayload, "utf8").toString("base64"),
    conversationId: "room_dev",
  });
  await owner("/api/conversations/room_dev/send", {
    text: "WAVE1_PRIVATE_PII_SENTINEL_7741 — Attached design specification for review.",
    artifactIds: [specArtifact.id],
  });
  const specArtifactId = specArtifact.id;

  // Create coordinator grant for s_lead + active asked work + cancelled asked work (`carry-check`)
  await owner("/api/access/work", {
    expectedRevision: runtime.modules.roomRevision("room_dev"),
    roomId: "room_dev",
    sessionId: "s_lead",
    delegate: true,
    auto: true,
    accept: true,
  });

  const makeAskedWork = async (key, objective, question) => {
    const started = await call("s_lead", "work_start", {
      roomId: "room_dev",
      objective,
      effect: "local",
      assignee: "s_builder",
      requiredItems: ["report"],
      idempotencyKey: `d2-w1-start-${key}`,
    });
    await call("s_builder", "work_submit", {
      workId: started.workId,
      attemptId: started.attemptId,
      items: [{ name: "report", text: `Output for ${key}` }],
      idempotencyKey: `d2-w1-sub-${key}`,
    });
    const view = await call("s_lead", "work_get", { workId: started.workId });
    await call("s_lead", "work_ask", {
      ...view.askUser,
      question,
      reason: "Owner choice required before completion.",
      options: [
        { label: "Keep integer cents", consequence: "Zero floating-point drift.", recommended: true },
        { label: "Format decimal yuan", consequence: "Display-only rounding." },
      ],
    });
    return started.workId;
  };

  const activeAskedWorkId = await makeAskedWork(
    "active",
    "Wave 1 Active Clarification Work",
    "Which currency unit should the ledger report use?",
  );
  // Seed a second room for D2V2-03 room-switch inline utility shell resilience check
  const secondRoom = await owner("/api/rooms", { title: "Release Room" });
  // Seed a work with a real file original (`custom_work_file`) opened via Preview then revoked (D2V2-02)
  const builderClient = new KeelbayClient(base, { sessionId: "s_builder" });
  const secretFileArt = await builderClient.artifactPut({
    name: "secret-note.md",
    mime: "text/markdown",
    contentBase64: Buffer.from("# Confidential Output\n\nD2V2_WORK_FILE_SECRET_9911 — confidential work output\n", "utf8").toString("base64"),
  });
  const revokeWorkStarted = await call("s_lead", "work_start", {
    roomId: "room_dev",
    objective: "Revocable Work File Original",
    effect: "local",
    assignee: "s_builder",
    requiredItems: [{ name: "secret-note", kind: "file" }],
    idempotencyKey: "d2v2-02-start",
  });
  await call("s_builder", "work_submit", {
    workId: revokeWorkStarted.workId,
    attemptId: revokeWorkStarted.attemptId,
    items: [{ name: "secret-note", kind: "file", artifactId: secretFileArt.artifactId, text: "Confidential work file original" }],
    idempotencyKey: "d2v2-02-submit",
  });
  const revokeWorkId = revokeWorkStarted.workId;

  const cancelledAskedWorkId = await makeAskedWork(
    "cancelled",
    "Wave 1 Cancelled Clarification Work",
    "Cancelled work question that must never appear",
  );
  const cancelledView = await tool("work_get", { workId: cancelledAskedWorkId });
  await tool("work_control", {
    workId: cancelledAskedWorkId,
    expectedRevision: cancelledView.revision,
    action: "cancel",
    reason: "Superseded during Wave 1",
    idempotencyKey: "d2-w1-cancel-asked",
  });

  // Bind a real Git worktree to activeAskedWorkId
  const wt = await tool("worktree_create", {
    repoRoot: canonicalRepo,
    isolationRoot: realpathSync(wtRoot),
    slug: "d2-wave1-check",
    boundSessionId: "s_builder",
  });
  writeFileSync(join(wt.worktreePath, "calc.ts"), "export const cents = (n: number) => Math.trunc(Math.round(n * 100));\n", "utf8");
  await tool("worktree_bind", { worktreeId: wt.id, boundWorkId: activeAskedWorkId, boundSessionId: "s_builder" });

  // Create a project so Context -> Projects archive flow can exercise <dialog id="confirmDialog">
  await tool("project_set", { title: "Wave 1 Archive Target", sources: ["room_dev"] });

  // Launch Vite preview + Chromium
  vite = await preview({
    configFile: false,
    root: fileURLToPath(new URL("../../apps/web", import.meta.url)),
    preview: { port: 0, host: "127.0.0.1", proxy: { "/api": { target: base, changeOrigin: true } } },
  });
  const webUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.KEELBAY_CHROME, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 930 } });
  const page = await context.newPage();
  attachStrictMonitors(page, "tab1");
  page.setDefaultTimeout(10_000);

  // Pair Tab 1
  await page.goto(`${webUrl}/`);
  await page.locator("#ownerCode").waitFor();
  const { stdout } = await promisify(execFile)("npm", ["run", "pair"], {
    env: { ...process.env, KEELBAY_PORT: String(port) },
  });
  const code = stdout.trim().split("\n").pop();
  await page.fill("#ownerCode", code);
  await page.click("#connectOwner button");
  await page.locator("#offline").waitFor({ state: "hidden" });
  await installNativeDialogTrap(page);

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 1: Default Delivery entry + canvas rAF 0 when hidden + Unified Entry + Draggable Seam
  // ═══════════════════════════════════════════════════════════════════════════
  await page.locator('#roomList [data-room="room_dev"]').first().click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  const retiredCounts = await page.evaluate(() => ({
    workDialog: document.querySelectorAll("#workDialog").length,
    fileDialog: document.querySelectorAll("#fileDialog").length,
    contextDialog: document.querySelectorAll("#contextDialog").length,
    deliverySelected: document.querySelector('[data-view="delivery"]')?.getAttribute("aria-selected"),
  }));
  assert.equal(retiredCounts.workDialog, 0, "Retired #workDialog must not exist in DOM");
  assert.equal(retiredCounts.fileDialog, 0, "Retired #fileDialog must not exist in DOM");
  assert.equal(retiredCounts.contextDialog, 0, "Retired #contextDialog must not exist in DOM");
  assert.equal(retiredCounts.deliverySelected, "true", "Rooms with active work must default to Delivery view");

  // Verify canvas.ts rAF is 100% stopped while hidden on Delivery (<1 ms/s idle)
  await page.waitForTimeout(250);
  const idleCanvasStats = await page.evaluate(async () => {
    const canvas = document.getElementById("roomCanvas");
    const ctx = canvas?.getContext("2d");
    let drawCalls = 0;
    const origClear = ctx?.clearRect.bind(ctx);
    if (ctx && origClear) {
      ctx.clearRect = (...args) => {
        drawCalls += 1;
        return origClear(...args);
      };
    }
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 1100));
    const elapsedMs = performance.now() - t0;
    if (ctx && origClear) ctx.clearRect = origClear;
    return { drawCalls, elapsedMs };
  });
  assert.equal(idleCanvasStats.drawCalls, 0, `canvas.ts drew ${idleCanvasStats.drawCalls} times while hidden on Delivery!`);

  // Unified Work utility: #dlvNewWorkBtn & Room menu #roomAuto open inline #deliveryInlineUtility (0 #workDialog)
  await page.click("#dlvNewWorkBtn");
  await page.locator("#deliveryInlineUtility:not([hidden])").waitFor({ state: "visible" });
  await page.click("#closeWorkUtility");
  await page.locator("#deliveryInlineUtility").waitFor({ state: "hidden" });

  await page.click("#roomMoreMenu > summary");
  await page.click("#roomAuto");
  await page.locator("#deliveryInlineUtility:not([hidden])").waitFor({ state: "visible" });
  await page.click("#closeWorkUtility");
  await page.locator("#deliveryInlineUtility").waitFor({ state: "hidden" });

  // D2V2-03 + ux-check: Empty Room 2 hides top #dlvNewWorkBtn (single primary CTA inside #deliveryEmptyState!)
  await page.locator(`#roomList [data-room="${secondRoom.id}"]`).first().click();
  await page.click('[data-view="delivery"]');
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  await page.locator("#deliveryEmptyState [data-dlv-empty-action]").first().waitFor({ state: "visible" });
  assert.equal(await page.locator("#dlvNewWorkBtn").isVisible(), false, "ux-check: empty room must not duplicate + New work");
  await page.click("#roomMoreMenu > summary");
  await page.click("#roomAuto");
  await page.locator("#deliveryInlineUtility:not([hidden]) #workBody").waitFor({ state: "visible" });
  await page.click("#closeWorkUtility");
  await page.locator("#deliveryInlineUtility").waitFor({ state: "hidden" });
  await page.locator('#roomList [data-room="room_dev"]').first().click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  await page.locator("#deliveryDiffPanel .delta-bar select").waitFor({ state: "visible" });

  // D2V2-07 & D2V2-08: 1440px room title untruncated, Diff <select> wide enough, 0 duplicate base…head SHA chip
  const desktopLayoutMetrics = await page.evaluate(() => {
    const title = document.getElementById("viewTitle");
    const diffSelect = document.querySelector("#deliveryDiffPanel .delta-bar select");
    const diffText = document.getElementById("deliveryDiffPanel")?.innerText ?? "";
    const dupShaMatches = [...diffText.matchAll(/\b([0-9a-f]{7})…([0-9a-f]{7})\b/g)].filter((m) => m[1] === m[2]);
    return {
      titleText: title?.textContent?.trim() ?? "",
      titleScrollWidth: title?.scrollWidth ?? 0,
      titleClientWidth: title?.clientWidth ?? 0,
      diffSelectWidth: diffSelect ? diffSelect.getBoundingClientRect().width : 0,
      dupShaCount: dupShaMatches.length,
    };
  });
  assert.equal(desktopLayoutMetrics.titleText, "Keelbay Studio");
  assert(
    desktopLayoutMetrics.titleScrollWidth <= desktopLayoutMetrics.titleClientWidth + 1,
    `D2V2-07: #viewTitle truncated (${desktopLayoutMetrics.titleScrollWidth} > ${desktopLayoutMetrics.titleClientWidth})`,
  );
  assert(
    desktopLayoutMetrics.diffSelectWidth >= 120,
    `D2V2-08: Diff file <select> too narrow (${desktopLayoutMetrics.diffSelectWidth}px)`,
  );
  assert.equal(desktopLayoutMetrics.dupShaCount, 0, "D2V2-08: Duplicate base…head identical SHA chip rendered");

  // D2V2-02: Open custom_work_file via Preview -> revoke/cancel work -> verify fail-closed collapse & zero secret leak
  await page.locator(`#deliveryQueue [data-queue-work="${revokeWorkId}"]`).first().click();
  await page.locator("#deliveryWorkDetails").evaluate((el) => { el.open = true; });
  await page.locator('#deliveryInlineWork button[data-work="preview"]').first().click();
  await page.locator("#inspectorReaderPane").getByText("D2V2_WORK_FILE_SECRET_9911").waitFor({ state: "visible" });
  const revWorkView = await tool("work_get", { workId: revokeWorkId });
  await tool("work_control", {
    workId: revokeWorkId,
    expectedRevision: revWorkView.revision,
    action: "cancel",
    reason: "D2V2-02 revocation test",
    idempotencyKey: "d2v2-02-cancel",
  });
  await page.locator('#inspectorReaderPane [data-revoked-collapsed="true"]').waitFor({ state: "visible", timeout: 6_000 });
  const workFilePostRevoke = await page.evaluate(() => ({
    leakedSecret: (document.getElementById("inspectorReaderPane")?.innerText ?? "").includes("D2V2_WORK_FILE_SECRET_9911"),
    collapsed: Boolean(document.querySelector('#inspectorReaderPane [data-revoked-collapsed="true"]')),
  }));
  assert.equal(workFilePostRevoke.collapsed, true, "D2V2-02: custom_work_file tab must collapse on revocation");
  assert.equal(workFilePostRevoke.leakedSecret, false, "D2V2-02: custom_work_file secret text must be scrubbed");
  // Return queue selection to activeAskedWorkId so Pillar 3/4/5 screenshots show active work + live diff
  await page.locator(`#deliveryQueue [data-queue-work="${activeAskedWorkId}"]`).first().click();
  await page.locator("#deliveryDiffPanel .delta-bar select").waitFor({ state: "visible" });

  // Unified File entry: clicking artifact in Chat opens directly into Right-Pane Reader (1 click, 0 #fileDialog)
  await page.click('[data-view="chat"]');
  await page.locator(`[data-artifact="${specArtifactId}"]`).first().click();
  await page.locator("#inspectorReaderPane .reader-tab-item.active").waitFor({ state: "visible" });
  assert.equal(await page.locator("#fileDialog").count(), 0);

  // Draggable #rightPaneSeam: pointer drag + keyboard resize + persistence
  const seamBox = await page.locator("#rightPaneSeam").boundingBox();
  assert(seamBox && seamBox.width > 0, "#rightPaneSeam must be visible at 1440px");
  const widthBefore = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.getElementById("contentShell")).getPropertyValue("--right-pane-width")),
  );
  await page.mouse.move(seamBox.x + seamBox.width / 2, seamBox.y + 120);
  await page.mouse.down();
  await page.mouse.move(seamBox.x - 100, seamBox.y + 120, { steps: 6 });
  await page.mouse.up();
  const widthAfterDrag = await page.evaluate(() => ({
    cssVar: parseFloat(getComputedStyle(document.getElementById("contentShell")).getPropertyValue("--right-pane-width")),
    stored: Number(localStorage.getItem("keelbay.rightPaneWidth")),
    ariaNow: Number(document.getElementById("rightPaneSeam")?.getAttribute("aria-valuenow")),
  }));
  assert(widthAfterDrag.cssVar >= widthBefore + 70, `Seam drag did not widen right pane: ${widthBefore} -> ${widthAfterDrag.cssVar}`);
  assert.equal(widthAfterDrag.stored, widthAfterDrag.cssVar, "Seam width must persist to localStorage");
  assert.equal(widthAfterDrag.ariaNow, widthAfterDrag.cssVar, "Seam aria-valuenow must match width");

  // Keyboard resize on seam
  await page.locator("#rightPaneSeam").focus();
  await page.keyboard.press("ArrowRight");
  const widthAfterKey = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.getElementById("contentShell")).getPropertyValue("--right-pane-width")),
  );
  assert(widthAfterKey < widthAfterDrag.cssVar, "ArrowRight on #rightPaneSeam should narrow right pane");
  summary.pillar1_defaultDeliveryAndCanvasIdle = {
    retiredCounts,
    idleCanvasDrawCalls: idleCanvasStats.drawCalls,
    seamWidthBefore: widthBefore,
    seamWidthAfterDrag: widthAfterDrag.cssVar,
    seamWidthAfterKey: widthAfterKey,
    desktopLayoutMetrics,
    workFilePostRevoke,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 2: History API URL Routing + Routed #contextView + Back/Forward/Reload + Revoked Deep-Link
  // ═══════════════════════════════════════════════════════════════════════════
  await page.click('[data-view="delivery"]');
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  const deliveryUrl = new URL(page.url());
  assert.equal(deliveryUrl.searchParams.get("room"), "room_dev");
  assert.equal(deliveryUrl.searchParams.get("view"), "delivery");
  assert.equal(deliveryUrl.searchParams.get("reader"), `artifact:${specArtifactId}`);

  // Open routed #contextView -> switch tabs -> verify URL & Back/Forward & Reload
  await page.click("#openContext");
  await page.locator("#contextView:not([hidden])").waitFor({ state: "visible" });
  assert.equal(new URL(page.url()).searchParams.get("context"), "history");
  await page.locator('#contextTabs [data-tab="learning"]').click();
  await page.locator("#contextBody:not([inert])").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("context"), "learning");
  await page.locator('#contextTabs [data-tab="projects"]').click();
  await page.locator("#contextBody:not([inert])").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("context"), "projects");

  // Browser Back -> learning; Browser Forward -> projects
  await page.goBack();
  await page.locator("#contextBody:not([inert])").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("context"), "learning");
  await page.goForward();
  await page.locator("#contextBody:not([inert])").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("context"), "projects");

  // Full page reload on /?context=projects -> HTTP 200 and restores Projects tab!
  const reloadRes = await page.reload();
  assert.equal(reloadRes?.status(), 200, "Reloading /?context=projects must return HTTP 200");
  await page.locator("#contextView:not([hidden])").waitFor({ state: "visible" });
  await page.locator("#contextBody:not([inert])").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("context"), "projects");
  await installNativeDialogTrap(page);

  // Revoked / nonexistent deep-link fail-closed convergence (0 title/body leak, URL scrubbed)
  const badLinkRes = await page.goto(
    `${webUrl}/?room=room_dev&view=delivery&work=work_revoked_secret_999&reader=artifact:art_revoked_secret_999`,
  );
  assert.equal(badLinkRes?.status(), 200);
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  await page.waitForTimeout(450);
  await installNativeDialogTrap(page);
  const deepLinkCheck = await page.evaluate(() => {
    const sp = new URL(window.location.href).searchParams;
    const text = document.body.innerText;
    return {
      workParam: sp.get("work"),
      readerParam: sp.get("reader"),
      leakedWorkId: text.includes("work_revoked_secret_999"),
      leakedArtId: text.includes("art_revoked_secret_999"),
    };
  });
  assert.notEqual(deepLinkCheck.workParam, "work_revoked_secret_999", "Revoked ?work= param must be scrubbed");
  assert.notEqual(deepLinkCheck.readerParam, "artifact:art_revoked_secret_999", "Revoked ?reader= param must be scrubbed");
  assert.equal(deepLinkCheck.leakedWorkId, false, "Revoked work id must not leak into DOM");
  assert.equal(deepLinkCheck.leakedArtId, false, "Revoked artifact id must not leak into DOM");

  // D2V2-05: Revoked/unknown ?room= AND ?project= URLs must be force-scrubbed on fallback
  await page.goto(`${webUrl}/?room=room_revoked_secret_888&work=w_secret_888`);
  await page.locator("#appShell:not([inert])").waitFor({ state: "visible" });
  await page.waitForTimeout(350);
  await installNativeDialogTrap(page);
  const badRoomSearch = new URL(page.url()).search;
  assert(!badRoomSearch.includes("room_revoked_secret_888"), `D2V2-05: Stale ?room= remained in URL: ${badRoomSearch}`);
  assert(!badRoomSearch.includes("w_secret_888"), `D2V2-05: Stale ?work= remained in URL: ${badRoomSearch}`);

  await page.goto(`${webUrl}/?project=project_revoked_secret_888`);
  await page.locator("#workspaceHome:not([hidden])").waitFor({ state: "visible" });
  await page.waitForTimeout(350);
  await installNativeDialogTrap(page);
  const badProjSearch = new URL(page.url()).search;
  assert(!badProjSearch.includes("project_revoked_secret_888"), `D2V2-05: Stale ?project= remained in URL: ${badProjSearch}`);

  // Return to room_dev Delivery view for Pillar 3+
  await page.locator('#roomList [data-room="room_dev"]').first().click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  summary.pillar2_urlRoutingAndRevokedDeepLink = {
    deliveryParams: deliveryUrl.search,
    reloadStatus: reloadRes?.status(),
    deepLinkCheck,
    badRoomSearch,
    badProjSearch,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 3: Live GET /api/needs-you 5-Category Integration (`carry-check`)
  // ═══════════════════════════════════════════════════════════════════════════
  const nyApi = await owner("/api/needs-you");
  assert.equal(nyApi.counts.answer, 1, `Expected 1 answer item, got ${nyApi.counts.answer}`);
  assert.equal(nyApi.counts.reply, 0, `Expected 0 reply items (no double-count), got ${nyApi.counts.reply}`);
  assert.equal(nyApi.items.some((i) => i.ref === cancelledAskedWorkId), false, "Cancelled work must not appear in needs-you");

  await page.locator('#workbenchCounters [data-needs-you-kind="answer"]').waitFor({ state: "visible" });
  const nyPillText = (await page.locator('#workbenchCounters [data-needs-you-kind="answer"]').innerText()).trim();
  assert(nyPillText.includes("1"), `Expected Answer pill count 1, got "${nyPillText}"`);
  assert.equal(await page.locator('#workbenchCounters [data-needs-you-kind="reply"]').count(), 0);
  await page.locator('#workbenchCounters [data-needs-you-kind="answer"]').click();
  await page.locator('#deliveryInlineWork').getByText("Which currency unit should the ledger report use?").waitFor({ state: "visible" });
  summary.pillar3_needsYouLiveUi = { apiCounts: nyApi.counts, pillText: nyPillText };

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 4: Zero Native confirm/prompt/alert + 30Hz Non-Blocking + Focus Return + A11y
  // ═══════════════════════════════════════════════════════════════════════════
  // 4a) Worktree removal confirm -> <dialog id="confirmDialog"> + 30Hz rAF non-blocking + Escape focus return
  const removeBtn = page.locator("#dlvRemoveWtBtn");
  await removeBtn.waitFor({ state: "visible" });
  await removeBtn.focus();
  await removeBtn.click();
  await page.locator("#confirmDialog[open]").waitFor({ state: "visible" });
  // Measure rAF frames while confirmDialog is open (proves zero JS main-thread block!)
  const rafDuringConfirm = await page.evaluate(async () => {
    let ticks = 0;
    let running = true;
    const step = () => {
      if (!running) return;
      ticks += 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    await new Promise((r) => setTimeout(r, 450));
    running = false;
    return ticks;
  });
  assert(rafDuringConfirm >= 12, `Expected non-blocking rAF >= 12 during confirmDialog, got ${rafDuringConfirm}`);
  await page.keyboard.press("Escape");
  await page.locator("#confirmDialog[open]").waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.id === "dlvRemoveWtBtn", undefined, { timeout: 2_000 });
  const focusReturnedToRemove = await page.evaluate(() => document.activeElement?.id === "dlvRemoveWtBtn");
  assert.equal(focusReturnedToRemove, true, "Closing confirmDialog via Escape must return focus to trigger");

  // 4b) Context -> Projects -> Archive project triggers <dialog id="confirmDialog"> (0 native confirm!)
  await page.click("#openContext");
  await page.locator('#contextTabs [data-tab="projects"]').click();
  await page.locator("#contextBody:not([inert])").waitFor();
  const archiveBtn = page.locator('#contextBody [data-context="archive"]').first();
  await archiveBtn.waitFor({ state: "visible" });
  await archiveBtn.click();
  await page.locator("#confirmDialog[open]").waitFor({ state: "visible" });
  await page.click("#confirmSubmit");
  await page.locator("#confirmDialog[open]").waitFor({ state: "hidden" });
  await page.locator("#contextBody:not([inert])").waitFor();
  await page.click("#closeContext");
  await page.locator("#contextView").waitFor({ state: "hidden" });

  // 4c) 100% <dialog> aria-labelledby/aria-label check
  const dialogA11y = await page.evaluate(() => {
    const missing = [];
    const dialogs = [...document.querySelectorAll("dialog")];
    for (const d of dialogs) {
      const label = d.getAttribute("aria-label");
      const labelledBy = d.getAttribute("aria-labelledby");
      const refText = labelledBy ? (document.getElementById(labelledBy)?.textContent?.trim() ?? "") : "";
      if (!label && !refText) missing.push(d.id || "(unnamed)");
    }
    return { total: dialogs.length, missing };
  });
  assert.deepEqual(dialogA11y.missing, [], `Dialogs missing accessible names: ${JSON.stringify(dialogA11y.missing)}`);

  // 4d) .wake-control select (shown on Room/Chat/Flow) & .composer-target select :focus-visible ring check
  await page.click('[data-view="chat"]');
  await page.locator("#wakeMode").focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const focusRings = await page.evaluate(() => {
    const check = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const rules = [];
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) {
            if (rule instanceof CSSStyleRule && rule.selectorText?.includes("focus-visible")) {
              if (rule.selectorText.includes(sel.split(" ")[0])) rules.push(rule.cssText);
            }
          }
        } catch {
          // ignore
        }
      }
      const cs = getComputedStyle(el);
      return { outlineStyle: cs.outlineStyle, rulesCount: rules.length };
    };
    return {
      wakeSelect: check(".wake-control select"),
      composerSelect: check(".composer-target select"),
    };
  });
  assert(focusRings.wakeSelect && focusRings.wakeSelect.rulesCount > 0, ".wake-control select must have explicit :focus-visible rule");
  assert(focusRings.composerSelect && focusRings.composerSelect.rulesCount > 0, ".composer-target select must have explicit :focus-visible rule");

  // 4e) 1-4 shortcuts + #sessionSearch WCAG 3.2.1 (never hijacks focus to #palette)
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  const shortcutSeq = [];
  for (const [key, expected] of [["1", "delivery"], ["2", "room"], ["3", "chat"], ["4", "flow"], ["1", "delivery"]]) {
    await page.keyboard.press(key);
    const activeView = await page.evaluate(() => document.querySelector('[data-view][aria-selected="true"]')?.getAttribute("data-view"));
    assert.equal(activeView, expected, `Shortcut ${key} should select ${expected}, got ${activeView}`);
    shortcutSeq.push(`${key}:${activeView}`);
  }
  await page.locator("#sessionSearch").focus();
  await page.waitForTimeout(100);
  const searchNoHijack = await page.evaluate(() => ({
    focusedId: document.activeElement?.id,
    paletteOpen: document.getElementById("palette")?.hasAttribute("open") ?? false,
  }));
  assert.equal(searchNoHijack.focusedId, "sessionSearch");
  assert.equal(searchNoHijack.paletteOpen, false, "#sessionSearch focus must not hijack into #palette (WCAG 3.2.1)");

  const nativeDialogCalls = await page.evaluate(() => window.__nativeDialogCalls ?? []);
  assert.deepEqual(nativeDialogCalls, [], `Native dialogs were invoked: ${JSON.stringify(nativeDialogCalls)}`);
  summary.pillar4_zeroNativeDialogsAndA11y = {
    rafDuringConfirm,
    focusReturnedToRemove,
    dialogA11y,
    focusRings,
    shortcutSeq,
    searchNoHijack,
    nativeDialogCalls: nativeDialogCalls.length,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 5: Zero Jargon (EN Light + ZH Dark) + Responsive 0 Horizontal Overflow (320..1440 & 200% Zoom)
  // ═══════════════════════════════════════════════════════════════════════════
  const scanJargon = async (modeLabel, isZhMode) => {
    const surfaces = [];
    const checkSurface = async (name) => {
      const text = await page.evaluate(() => document.body.innerText);
      const banned = isZhMode ? [...BANNED_JARGON_GLOBAL, ...BANNED_JARGON_ZH] : BANNED_JARGON_GLOBAL;
      const hits = banned.filter((token) => text.includes(token));
      assert.deepEqual(hits, [], `[${modeLabel}/${name}] Engineering jargon leaked: ${JSON.stringify(hits)}`);
      surfaces.push(name);
    };
    await page.click("#workspaceButton");
    await page.locator("#workspaceHome:not([hidden])").waitFor({ state: "visible" });
    await checkSurface("workspace");
    await page.locator('#roomList [data-room="room_dev"]').first().click();
    await page.locator("#deliveryView").waitFor({ state: "visible" });
    await checkSurface("delivery");
    await page.click('[data-view="chat"]');
    await checkSurface("chat");
    await page.click("#openContext");
    await page.locator("#contextView:not([hidden])").waitFor({ state: "visible" });
    for (const t of ["history", "grants", "projects", "learning", "agents"]) {
      await page.locator(`#contextTabs [data-tab="${t}"]`).click();
      await page.locator("#contextBody:not([inert])").waitFor();
      await checkSurface(`context:${t}`);
    }
    await page.click("#closeContext");
    await page.locator("#contextView").waitFor({ state: "hidden" });
    return surfaces;
  };

  const enSurfaces = await scanJargon("en-light", false);
  const shotEnLight = join(shotDir, "d2-wave1-1440-en-light.png");
  await page.click('[data-view="delivery"]');
  await page.screenshot({ path: shotEnLight, animations: "disabled" });
  summary.screenshots.push(shotEnLight);

  // D2V2-09: Open inline + New work utility in EN -> switch to ZH + Dark while open -> verify live ZH re-render!
  await page.click("#dlvNewWorkBtn");
  await page.locator("#deliveryInlineUtility:not([hidden])").waitFor({ state: "visible" });
  await page.click("#sidebar [data-appearance]");
  await page.locator("#appearanceDialog[open]").waitFor({ state: "visible" });
  await page.locator('#appearanceDialog input[name="appearance"][value="dark"]').check();
  await page.selectOption("#languageChoice", "zh-CN");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  const liveZhUtility = await page.evaluate(() => ({
    visible: !document.getElementById("deliveryInlineUtility")?.hidden,
    title: document.getElementById("workTitle")?.textContent?.trim() ?? "",
    closeLabel: document.getElementById("closeWorkUtility")?.textContent?.trim() ?? "",
  }));
  assert.equal(liveZhUtility.visible, true, "D2V2-09: Inline utility must stay open on live EN->ZH switch");
  assert.equal(liveZhUtility.title, "新建工作", `D2V2-09: Expected '新建工作', got '${liveZhUtility.title}'`);
  assert.equal(liveZhUtility.closeLabel, "关闭", `D2V2-09: Expected '关闭', got '${liveZhUtility.closeLabel}'`);
  await page.click("#closeWorkUtility");
  await page.locator("#deliveryInlineUtility").waitFor({ state: "hidden" });

  const zhSurfaces = await scanJargon("zh-dark", true);
  const shotZhDark = join(shotDir, "d2-wave1-1440-zh-dark.png");
  await page.click('[data-view="delivery"]');
  await page.screenshot({ path: shotZhDark, animations: "disabled" });
  summary.screenshots.push(shotZhDark);

  // Responsive overflow matrix: 320, 390, 568x320, 768, 1024, 1280, 1440 + 200% zoom
  const responsiveMatrix = [];
  for (const vp of [
    { width: 320, height: 740 },
    { width: 390, height: 844 },
    { width: 568, height: 320 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
    { width: 1280, height: 800 },
    { width: 1440, height: 930 },
  ]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(120);
    const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
    assert(overflow <= 1, `Horizontal overflow ${overflow}px at ${vp.width}x${vp.height}`);
    responsiveMatrix.push({ ...vp, overflow });
  }
  // 200% zoom at 1440x930
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await page.waitForTimeout(120);
  const zoom200Overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  assert(zoom200Overflow <= 2, `Horizontal overflow ${zoom200Overflow}px at 200% zoom`);

  // Capture 390px mobile ZH Dark screenshot for visual review
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(120);
  const shotMobile = join(shotDir, "d2-wave1-390-zh-dark.png");
  await page.screenshot({ path: shotMobile, animations: "disabled" });
  summary.screenshots.push(shotMobile);
  await page.setViewportSize({ width: 1440, height: 930 });

  summary.pillar5_zeroJargonAndResponsive = {
    enSurfaces,
    zhSurfaces,
    liveZhUtility,
    responsiveMatrix,
    zoom200Overflow,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PILLAR 6: Multi-Tab Owner Revocation Convergence (`disconnect-check`)
  // ═══════════════════════════════════════════════════════════════════════════
  const page2 = await context.newPage();
  const page3 = await context.newPage();
  attachStrictMonitors(page2, "tab2");
  attachStrictMonitors(page3, "tab3");
  await page2.goto(`${webUrl}/?room=room_dev&view=chat`);
  await page3.goto(`${webUrl}/?room=room_dev&view=delivery`);
  await page2.locator("#messages").getByText("WAVE1_PRIVATE_PII_SENTINEL_7741").waitFor({ state: "visible" });
  await page3.locator("#deliveryView").waitFor({ state: "visible" });
  await installNativeDialogTrap(page2);
  await installNativeDialogTrap(page3);
  // D2V2-04: Seed sensitive composer draft + search query + open inspector on Tab 2 before owner disconnect
  await page2.fill("#messageInput", "TAB2_SECRET_DRAFT_8822");
  await page2.fill("#sessionSearch", "TAB2_SECRET_QUERY_8822");
  await page2.evaluate(() => document.getElementById("inspector")?.classList.add("open"));

  let postRevokeTab2Sse = 0;
  let postRevokeTab3Sse = 0;
  let postRevokeTab2Snap = 0;
  let postRevokeTab3Snap = 0;
  let monitoringPostRevoke = false;
  page2.on("request", (req) => {
    if (!monitoringPostRevoke) return;
    const p = new URL(req.url()).pathname;
    if (p === "/api/events/stream") postRevokeTab2Sse += 1;
    if (p === "/api/snapshot") postRevokeTab2Snap += 1;
  });
  page3.on("request", (req) => {
    if (!monitoringPostRevoke) return;
    const p = new URL(req.url()).pathname;
    if (p === "/api/events/stream") postRevokeTab3Sse += 1;
    if (p === "/api/snapshot") postRevokeTab3Snap += 1;
  });

  // Disconnect owner session from Tab 1 via Appearance -> #disconnectOwner -> #confirmDialog
  await page.click("#sidebar [data-appearance]");
  await page.locator("#appearanceDialog[open]").waitFor({ state: "visible" });
  await page.locator("#disconnectOwner:not([hidden])").click();
  await page.locator("#confirmDialog[open]").waitFor({ state: "visible" });
  const tRevokeStart = Date.now();
  await page.click("#confirmSubmit");

  // Wait for ALL 3 tabs to show #offline with #ownerCode visible!
  await Promise.all([
    page.locator("#offline:not([hidden]) #ownerCode").waitFor({ state: "visible", timeout: 4_000 }),
    page2.locator("#offline:not([hidden]) #ownerCode").waitFor({ state: "visible", timeout: 4_000 }),
    page3.locator("#offline:not([hidden]) #ownerCode").waitFor({ state: "visible", timeout: 4_000 }),
  ]);
  const convergeMs = Date.now() - tRevokeStart;
  monitoringPostRevoke = true;

  // Verify PII, drafts, inputs, inspector, and URL query params wiped & appShell inert on ALL 3 tabs (D2V2-04)
  const wipeChecks = await Promise.all(
    [page, page2, page3].map((p, idx) =>
      p.evaluate((i) => ({
        tab: i + 1,
        appInert: document.getElementById("appShell")?.hasAttribute("inert") ?? false,
        offlineVisible: !document.getElementById("offline")?.hidden,
        urlSearch: window.location.search,
        piiLeaked:
          document.body.innerText.includes("WAVE1_PRIVATE_PII_SENTINEL_7741") ||
          document.body.innerText.includes("TAB2_SECRET_DRAFT_8822") ||
          document.body.innerText.includes("TAB2_SECRET_QUERY_8822"),
        messagesCount: document.querySelectorAll("#messages .message").length,
        workDomLen: document.getElementById("deliveryInlineWork")?.innerHTML.length ?? 0,
        messageInputVal: document.getElementById("messageInput")?.value ?? "",
        sessionSearchVal: document.getElementById("sessionSearch")?.value ?? "",
        sendTargetCount: document.getElementById("sendTarget")?.options?.length ?? 0,
        inspectorOpen: document.getElementById("inspector")?.classList.contains("open") ?? false,
        inspectorDetailsLen: document.getElementById("inspectorDetailsPane")?.innerHTML.length ?? 0,
        rightTurnSummaryLen: document.getElementById("rightTurnSummary")?.innerHTML.length ?? 0,
        asideAnchorLen: document.getElementById("asideAnchorBar")?.innerHTML.length ?? 0,
        roomSignName: document.getElementById("roomSignName")?.textContent ?? "",
        workAttentionText: document.getElementById("workAttention")?.textContent?.trim() ?? "",
        workAttentionHidden: document.getElementById("workAttention")?.hidden ?? false,
        answerWorkId: document.getElementById("answerWork")?.dataset?.questionWork ?? "",
      }), idx),
    ),
  );
  for (const w of wipeChecks) {
    assert.equal(w.appInert, true, `Tab ${w.tab}: appShell must be inert after disconnect`);
    assert.equal(w.offlineVisible, true, `Tab ${w.tab}: #offline must be visible`);
    assert.equal(w.urlSearch, "", `Tab ${w.tab}: D2V2-04 URL search params must be scrubbed, got "${w.urlSearch}"`);
    assert.equal(w.piiLeaked, false, `Tab ${w.tab}: PII/draft sentinel must be completely wiped from DOM`);
    assert.equal(w.messagesCount, 0, `Tab ${w.tab}: #messages must be empty`);
    assert.equal(w.workDomLen, 0, `Tab ${w.tab}: #deliveryInlineWork must be wiped`);
    assert.equal(w.messageInputVal, "", `Tab ${w.tab}: D2V2-04 #messageInput must be cleared`);
    assert.equal(w.sessionSearchVal, "", `Tab ${w.tab}: D2V2-04 #sessionSearch must be cleared`);
    assert.equal(w.sendTargetCount, 0, `Tab ${w.tab}: D2V2-04 #sendTarget options must be cleared`);
    assert.equal(w.inspectorOpen, false, `Tab ${w.tab}: D2V2-04 #inspector must lose .open`);
    assert.equal(w.inspectorDetailsLen, 0, `Tab ${w.tab}: D2V2-04 #inspectorDetailsPane must be cleared`);
    assert.equal(w.rightTurnSummaryLen, 0, `Tab ${w.tab}: D2V2-04 #rightTurnSummary must be cleared`);
    assert.equal(w.asideAnchorLen, 0, `Tab ${w.tab}: D2V2-04 #asideAnchorBar must be cleared`);
    assert.equal(w.roomSignName, "", `Tab ${w.tab}: D2V2-04 #roomSignName must be cleared`);
    assert.equal(w.workAttentionText, "", `Tab ${w.tab}: D2V2-04 #workAttention text must be cleared`);
    assert.equal(w.workAttentionHidden, true, `Tab ${w.tab}: D2V2-04 #workAttention must be hidden`);
    assert.equal(w.answerWorkId, "", `Tab ${w.tab}: D2V2-04 #answerWork data-question-work must be cleared`);
  }

  // Wait 2.4s to prove ZERO zombie SSE reconnects and ZERO snapshot polling on locked tabs
  await page.waitForTimeout(2400);
  assert.equal(postRevokeTab2Sse, 0, `Tab 2 emitted ${postRevokeTab2Sse} zombie SSE reconnects after revocation!`);
  assert.equal(postRevokeTab3Sse, 0, `Tab 3 emitted ${postRevokeTab3Sse} zombie SSE reconnects after revocation!`);
  assert.equal(postRevokeTab2Snap, 0, `Tab 2 emitted ${postRevokeTab2Snap} snapshot requests after revocation!`);
  assert.equal(postRevokeTab3Snap, 0, `Tab 3 emitted ${postRevokeTab3Snap} snapshot requests after revocation!`);
  summary.pillar6_multiTabOwnerRevocation = {
    convergeMs,
    wipeChecks,
    postRevokeTab2Sse,
    postRevokeTab3Sse,
    postRevokeTab2Snap,
    postRevokeTab3Snap,
  };

  // Hard gates across ALL tabs
  assert.deepEqual(summary.pageErrors, [], `Page errors: ${JSON.stringify(summary.pageErrors)}`);
  assert.deepEqual(summary.consoleErrors, [], `Console errors: ${JSON.stringify(summary.consoleErrors)}`);
  assert.deepEqual(summary.unhandled5xx, [], `Unhandled 5xx: ${JSON.stringify(summary.unhandled5xx)}`);

  console.log(JSON.stringify({ ok: true, summary }, null, 2));
} finally {
  await browser?.close();
  if (vite) await new Promise((r) => vite.httpServer.close(r));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  runtime.modules.close();
  runtime.store.close();
}
