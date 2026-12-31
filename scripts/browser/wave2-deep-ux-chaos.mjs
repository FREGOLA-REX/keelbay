// WAVE2-KEELBAY Deep UX, Secondary Surfaces, Defense-in-Depth Races & Chaos Recovery Suite
// Covers:
// - W2-UX-ADV-01 (P-UI-05): <dialog id="resultCatalog"> full lifecycle (Workspace + Room, shared/accepted/delivered,
//   search, View original -> #inspectorReaderPane) + harden-check synchronous close-race (0 error, 0 stale tab)
//   + harden-check empty-state Worktree Diff heading bilingual unification.
// - W2-UX-ADV-02 + chaos-check live Chrome UI (P-UI-07/08/09): ALL 6 Context tabs (history/grants/projects/learning/
//   agents/pair) + Room Rules (#rulesDialog) + Members (#membersDialog) + Discover (#discoverDialog) live EN<->ZH
//   x Light/Dark hot-switching (0 untranslated protocol enums, 0 jargon, 0 horizontal overflow at 1440/200%/390px).
// - W2-UX-ADV-03 (P-UI-11): Office 2D canvas (#roomCanvas) actively renders in Room view (>0 draws) and strictly
//   drops to 0 draws over 1.2s when switched back to Delivery and Chat.
// - W2-UX-ADV-05 (harden-check & harden-check): Cold-boot / refresh in-flight /api/snapshot revocation race
//   (authRevokeEpoch keeps Tab 2 locked with 0 resurrected PII) + rapid invalid ?project= single-flight scrub.
// - W2-UX-ADV-04 (P-UI-13 Chaos):
//   (4A) Real TCP socket proxy outage -> #offline within <=2.5s preserving Chinese draft -> restore -> auto-recover
//        online with draft intact & send succeeds!
//   (4B) Real OS child daemon SIGKILL -> #offline within <=2.5s preserving Chinese draft -> restart same-port daemon
//        (offline auth rotation/revocation) -> instant zero-flash PII wipe & lock -> re-pair cleanly into intact DB!
// Hard gates: pageErrors === 0, consoleErrors === 0, unhandled5xx === 0, nativeDialogCalls === 0, 0 paid LLM calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preview } from "vite";
import { storeArtifact } from "../../packages/daemon/src/artifacts.ts";
import { startServer } from "../../packages/daemon/src/server.ts";
import { loadWeb } from "../../packages/daemon/src/web.ts";
import { KeelbayClient } from "../../packages/mcp/src/client.ts";
import { fixtureRequest } from "../fixture-http.ts";

const { chromium } = await import(process.env.KEELBAY_PLAYWRIGHT ?? "playwright");

process.env.KEELBAY_DISABLE_LIVE_MODELS = "1";
process.env.KEELBAY_LIVE_AUTH_CALLS = "0";

const tempRoot = mkdtempSync(join(tmpdir(), "keelbay-wave2-ux-chaos-"));
const home = realpathSync(mkdtempSync(join(tempRoot, "home-")));
const shotDir = process.env.KEELBAY_EVIDENCE_DIR
  ? join(process.env.KEELBAY_EVIDENCE_DIR, "screenshots-wave2")
  : join(tempRoot, "screenshots-wave2");
mkdirSync(shotDir, { recursive: true });

process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));

process.env.KEELBAY_HOME = home;
const { server, runtime, port } = await startServer(0, { web: loadWeb(), seedDemo: true, native: () => [] });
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

// ── Seed rich Wave 2 fixture data (work results, files, deliveries, project, memory) ──
const roomId = "room_dev";
const sBuilder = "s_builder";
const sReviewer = "s_reviewer";

const roomAttachment = await owner("/api/artifacts", {
  conversationId: roomId,
  name: "w2v2-palette-file.txt",
  mime: "text/plain",
  contentBase64: Buffer.from("WAVE2_PALETTE_FILE_VERIFIED_CONTENT_9921\n", "utf8").toString("base64"),
});
await owner(`/api/conversations/${roomId}/send`, {
  text: "Wave 2 settlement ledger rule: always preserve exact integer cents without floating point drift.",
  target: { kind: "room", id: roomId },
  artifactIds: [roomAttachment.id],
});

const csvContent = "id,item,cents\nW2-01,Settlement Fee,27946\nW2-02,Audit Reserve,54108\n";
const csvArt = storeArtifact(runtime, {
  conversationId: roomId,
  sender: runtime.bus.sessions.get(sBuilder),
  content: Buffer.from(csvContent, "utf8"),
  name: "wave2-settlement.csv",
  mime: "text/csv",
});

// 1) Accepted + shared file work
const wShared = await tool("work_start", {
  roomId,
  assignee: sBuilder,
  objective: "Wave2 shared settlement file",
  effect: "local",
  requiredItems: ["report"],
  idempotencyKey: "w2-ux-shared-start",
});
await call(sBuilder, "work_submit", {
  workId: wShared.workId,
  attemptId: wShared.attemptId,
  items: [{ name: "report", kind: "file", artifactId: csvArt.id, text: "Verified Wave2 CSV ledger" }],
  idempotencyKey: "w2-ux-shared-sub",
});
const wSharedView = await tool("work_get", { workId: wShared.workId });
const sharedRef = wSharedView.steps[0].attempt.items[0].ref;
for (let offset = 0; offset !== null; ) {
  offset = (await tool("work_open", { workId: wShared.workId, attemptId: wShared.attemptId, ref: sharedRef, offset })).nextOffset;
}
await tool("work_accept", {
  workId: wShared.workId,
  expectedRevision: wSharedView.revision,
  attemptIds: [wShared.attemptId],
  note: "Owner verified CSV",
  idempotencyKey: "w2-ux-shared-acc",
});
const wSharedAcc = await tool("work_get", { workId: wShared.workId });
const pubShare = { roomId, workId: wShared.workId, acceptanceId: wSharedAcc.accepted.id, ref: sharedRef, readers: [sReviewer] };
const pubPrev = await tool("work_publish_preview", pubShare);
await tool("work_publish", { ...pubShare, preview: pubPrev.preview, idempotencyKey: "w2-ux-shared-pub" });

// 2) Live delivered work (so Delivery view is active & Delivered tab in Result Catalog is populated)
const wDeliv = await tool("work_start", {
  roomId,
  assignee: sBuilder,
  objective: "Wave2 active delivery check",
  effect: "local",
  completionPolicy: "delivery",
  requiredItems: ["summary"],
  idempotencyKey: "w2-ux-deliv-start",
});
await call(sBuilder, "work_submit", {
  workId: wDeliv.workId,
  attemptId: wDeliv.attemptId,
  items: [{ name: "summary", text: "# Wave2 Delivery\n\nAll ledger invariants verified." }],
  idempotencyKey: "w2-ux-deliv-sub",
});

// 3) Project linking room_dev + adopted memory so Context tabs (history/grants/projects/learning/agents/pair) all have real records
const project = await tool("project_set", { title: "Wave2 Operations", sources: [roomId] });
const reg = runtime.modules.service("learning");
await tool("learning_configure", {
  enabled: ["memory"],
  dailySteps: 80,
  idleSeconds: 60,
  paused: false,
  expectedRevision: reg.runtime.policy.revision,
});
const searchRes = await tool("search", { roomId, query: "integer cents", ranked: false });
const memRef = searchRes.matches[0]?.ref;
assert(memRef, "expected seeded room message for memory grant");
const memSel = { source: roomId, refs: [memRef], recipient: sBuilder, allowLearning: true, objective: "Wave2 memory display check" };
const memPrev = await tool("context_preview", memSel);
const memGrant = await tool("context_grant", { selection: memSel, preview: memPrev.preview, idempotencyKey: "w2-ux-mem-grant" });
const memProp = await tool("memory_propose", {
  grants: [memGrant.id],
  kind: "decision",
  topic: "Integer cents rule",
  content: "Always preserve exact integer cents without floating point drift.",
  scope: { kind: "room", id: roomId },
});
await tool("asset_decide", {
  assetId: memProp.assetId,
  version: memProp.id,
  hash: memProp.hash,
  expectedRevision: memProp.revision,
  action: "adopt",
  reason: "Seed for Wave2 live Chrome Learning UI verification",
});

const summary = {
  w2UxAdv01_resultCatalogAndHarden03_04: {},
  w2UxAdv02_contextSixTabsRulesMembersDiscoverAndXmcaP1Ui: {},
  w2UxAdv03_officeCanvasZeroLeak: {},
  w2UxAdv05_coldBootRevokeAndProjectScrub: {},
  w2UxAdv04_chaosOutageAndSigkill: {},
  pageErrors: [],
  consoleErrors: [],
  unhandled5xx: [],
  nativeDialogCalls: [],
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
  "waiting_for_evidence",
  "retry_limit_exhausted",
  "dependencies_not_ready",
];
const BANNED_JARGON_ZH = ["not indexed", "Live turn progress"];
const BANNED_RAW_ENUMS = /\b(pooling|studying|resting|waiting_for_evidence|retry_limit_exhausted|dependencies_not_ready)\b/;

function attachStrictMonitors(page, tag, allowExpectedOfflineNetworkErrors = false) {
  page.on("pageerror", (err) => summary.pageErrors.push(`[${tag}] ${err.stack ?? err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (text.includes("Failed to load resource: the server responded with a status of 401")) return;
      if (
        allowExpectedOfflineNetworkErrors &&
        (text.includes("ERR_CONNECTION_REFUSED") ||
          text.includes("ERR_EMPTY_RESPONSE") ||
          text.includes("ERR_CONNECTION_RESET") ||
          text.includes("ERR_INCOMPLETE_CHUNKED_ENCODING") ||
          text.includes("ERR_FAILED") ||
          text.includes("Failed to load resource: net::"))
      ) {
        return;
      }
      summary.consoleErrors.push(`[${tag}] ${text}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 500) {
      summary.unhandled5xx.push(`[${tag}] ${res.status()} ${res.url()}`);
    }
  });
}

async function installNativeDialogGuardsAndCanvasProbe(context) {
  await context.addInitScript(() => {
    window.__nativeDialogCalls = [];
    const trap = (kind) => (...args) => {
      window.__nativeDialogCalls.push({ kind, args: args.map(String) });
      throw new Error(`FORBIDDEN_NATIVE_DIALOG:${kind}`);
    };
    window.confirm = trap("confirm");
    window.prompt = trap("prompt");
    window.alert = trap("alert");

    window.__roomCanvasClearRects = 0;
    const origClearRect = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas && this.canvas.id === "roomCanvas") {
        window.__roomCanvasClearRects += 1;
      }
      return origClearRect.apply(this, args);
    };
  });
}

async function setAppearance(page, { lang, theme }) {
  const trigger = page.locator('[data-appearance]:visible').first();
  await trigger.click();
  const dlg = page.locator("#appearanceDialog[open]");
  await dlg.waitFor({ state: "visible" });
  if (theme) {
    await dlg.locator(`input[name="appearance"][value="${theme}"]`).check();
  }
  if (lang) {
    await dlg.locator("#languageChoice").selectOption(lang);
  }
  await dlg.locator("button.primary").click();
  await page.locator("#appearanceDialog[open]").waitFor({ state: "hidden" });
}

async function assertCleanVisibleSurface(page, label, isZh) {
  const text = await page.evaluate(() => {
    // Gather visible text excluding collapsed <details class="tech-details">
    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT"]);
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const v = node.nodeValue?.trim();
        if (v) parts.push(v);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (skip.has(el.tagName)) return;
      if (el.hidden) return;
      if (el.tagName === "DIALOG" && !el.open) return;
      if (el.tagName === "DETAILS" && el.classList.contains("tech-details") && !el.open) return;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return;
      for (const child of el.childNodes) walk(child);
    };
    walk(document.body);
    return parts.join("\n");
  });
  for (const banned of BANNED_JARGON_GLOBAL) {
    assert(!text.includes(banned), `[${label}] banned global jargon found: ${banned}`);
  }
  if (isZh) {
    for (const banned of BANNED_JARGON_ZH) {
      assert(!text.includes(banned), `[${label}] banned ZH untranslated phrase found: ${banned}`);
    }
  }
  const enumHit = text.match(BANNED_RAW_ENUMS);
  assert(!enumHit, `[${label}] raw protocol enum leaked in visible UI: ${enumHit?.[0]}`);
}

async function assertZeroHorizontalOverflow(page, label) {
  const diff = await page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
  assert(diff <= 1, `[${label}] horizontal overflow detected: ${diff}px`);
  return diff;
}

async function capture(page, filename) {
  const full = join(shotDir, filename);
  await page.screenshot({ path: full, fullPage: false, animations: "disabled" });
  summary.screenshots.push(filename);
}

async function pairPage(page, urlBase, daemonRuntime) {
  const { code } = daemonRuntime.bindings.issue();
  await page.goto(`${urlBase}/#connect=${code}`, { waitUntil: "domcontentloaded" });
  await page.locator("#offline").waitFor({ state: "hidden", timeout: 10_000 });
}

// Helper: local TCP proxy for real socket-level outage & restore in W2-UX-ADV-04A
function startTcpProxy(targetPort) {
  let active = true;
  const sockets = new Set();
  const proxyServer = net.createServer((client) => {
    if (!active) {
      client.destroy();
      return;
    }
    const upstream = net.connect(targetPort, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const cleanup = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", cleanup);
    upstream.on("error", cleanup);
    client.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  return new Promise((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(0, "127.0.0.1", () => {
      const addr = proxyServer.address();
      resolve({
        port: addr.port,
        cut() {
          active = false;
          for (const s of [...sockets]) s.destroy();
          sockets.clear();
        },
        restore() {
          active = true;
        },
        close() {
          active = false;
          for (const s of [...sockets]) s.destroy();
          return new Promise((r) => proxyServer.close(() => r()));
        },
      });
    });
  });
}

function spawnDaemonUp(portNum, dataHome) {
  const cliPath = fileURLToPath(new URL("../../packages/daemon/src/cli.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", cliPath, "up", "--no-open", "--off"], {
    env: {
      ...process.env,
      KEELBAY_HOME: dataHome,
      KEELBAY_PORT: String(portNum),
      KEELBAY_SEED_DEMO: "1",
      KEELBAY_DISABLE_LIVE_MODELS: "1",
      KEELBAY_LIVE_AUTH_CALLS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let errOut = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Daemon up timeout on port ${portNum}\nstdout=${out}\nstderr=${errOut}`)), 15_000);
    const check = () => {
      const m = out.match(/One-time workspace code[^\n]*\n([A-Za-z0-9_-]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ code: m[1], child });
      }
    };
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      check();
    });
    child.stderr.on("data", (d) => {
      errOut += d.toString("utf8");
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early code=${code} sig=${sig}\nstdout=${out}\nstderr=${errOut}`));
    });
  });
  return { child, ready };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.once("error", reject);
  });
}

let vite;
let browser;
let chaosProxy;
let chaosChild;

try {
  // Start Vite preview pointing at the real daemon via proxy (same architecture as d2-frontend-wave1.mjs)
  const webRoot = fileURLToPath(new URL("../../apps/web", import.meta.url));
  vite = await preview({
    root: webRoot,
    preview: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      proxy: { "/api": base },
    },
    logLevel: "silent",
  });
  const webUrl = vite.resolvedUrls.local[0].replace(/\/$/, "");

  const launchOpts = { headless: true };
  if (process.env.KEELBAY_CHROME) launchOpts.executablePath = process.env.KEELBAY_CHROME;
  browser = await chromium.launch(launchOpts);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  await installNativeDialogGuardsAndCanvasProbe(context);
  const page = await context.newPage();
  attachStrictMonitors(page, "main");

  await pairPage(page, webUrl, runtime);

  // =========================================================================
  // PHASE 1: W2-UX-ADV-01 (<dialog id="resultCatalog"> + harden-check + harden-check)
  // =========================================================================
  // Verify harden-check empty-state Worktree Diff heading in Delivery view (both EN & ZH)
  await page.locator(`#roomList [data-room="${roomId}"]`).click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  const enEmptyWtHeading = await page.locator("#deliveryDiffPanel").innerText();
  assert(
    enEmptyWtHeading.includes("Live Worktree Diff"),
    `harden-check EN empty-state heading mismatch: ${enEmptyWtHeading}`,
  );
  await setAppearance(page, { lang: "zh-CN", theme: "light" });
  await page.waitForTimeout(120);
  const zhEmptyWtHeading = await page.locator("#deliveryDiffPanel").innerText();
  assert(
    zhEmptyWtHeading.includes("实时工作树 Diff"),
    `harden-check ZH empty-state heading mismatch: ${zhEmptyWtHeading}`,
  );
  await setAppearance(page, { lang: "en", theme: "light" });
  await page.waitForTimeout(120);

  // 1A) Workspace Result Catalog -> switch shared/accepted/delivered + search
  await page.click("#workspaceButton");
  await page.locator("#workspaceHome").waitFor({ state: "visible" });
  await page.click("[data-shared-results]");
  const catalog = page.locator("#resultCatalog[open]");
  await catalog.waitFor({ state: "visible" });
  await catalog.locator("#resultCards .result-card").first().waitFor({ state: "visible" });

  await catalog.locator('[data-collection="accepted"]').click();
  await catalog.locator('[data-collection="accepted"][aria-pressed="true"]').waitFor();
  await catalog.locator("#resultCards .result-card").first().waitFor({ state: "visible" });

  await catalog.locator('[data-collection="delivered"]').click();
  await catalog.locator('[data-collection="delivered"][aria-pressed="true"]').waitFor();
  await catalog.locator(`#resultCards [data-work-id="${wDeliv.workId}"]`).waitFor({ state: "visible" });

  await catalog.locator('[data-collection="shared"]').click();
  await catalog.locator("#resultSearch input[name=query]").fill("Wave2 shared settlement");
  await catalog.locator("#resultSearch input[name=query]").press("Enter");
  await catalog.locator("#resultCards .result-card").filter({ hasText: "wave2-settlement.csv" }).waitFor({ state: "visible" });
  await page.click("#closeResults");
  await catalog.waitFor({ state: "hidden" });

  // 1B) Room Result Catalog -> click View original -> closes #resultCatalog & renders in #inspectorReaderPane
  await page.locator(`#roomList [data-room="${roomId}"]`).click();
  await page.locator("#inspector [data-room-results]").click();
  await catalog.waitFor({ state: "visible" });
  await catalog.locator('[data-collection="shared"]').click();
  const csvCard = catalog.locator("#resultCards .result-card").filter({ hasText: "wave2-settlement.csv" });
  await csvCard.waitFor({ state: "visible" });
  await csvCard.locator("[data-original]").click();

  await catalog.waitFor({ state: "hidden" });
  const readerPane = page.locator("#inspectorReaderPane");
  await readerPane.waitFor({ state: "visible" });
  await readerPane.getByText("27946").first().waitFor({ state: "visible" });
  await capture(page, "01-result-catalog-and-reader.png");

  // 1C) harden-check synchronous close-race: delay keelbay_work_open -> click View original -> close dialog mid-flight -> release -> 0 tab / 0 error!
  await readerPane.locator(".reader-tab-close").first().click();
  await page.waitForFunction(() => document.querySelectorAll("#inspectorReaderPane .reader-tab").length === 0);
  await page.locator('[data-right-tab="details"]').click();

  await page.locator("#inspector [data-room-results]").click();
  await catalog.waitFor({ state: "visible" });
  await catalog.locator('[data-collection="shared"]').click();
  await csvCard.waitFor({ state: "visible" });

  let releaseOpen;
  let openArrivedResolve;
  const openArrived = new Promise((r) => { openArrivedResolve = r; });
  const openGate = new Promise((r) => { releaseOpen = r; });

  await page.route("**/api/tools/keelbay_work_open", async (route) => {
    openArrivedResolve();
    await openGate;
    await route.continue();
  });

  await csvCard.locator("[data-original]").click();
  await openArrived;
  // Synchronously close #resultCatalog BEFORE response arrives!
  await page.evaluate(() => {
    const dlg = document.getElementById("resultCatalog");
    if (dlg && dlg.open) dlg.close();
  });
  releaseOpen();
  await page.waitForTimeout(350);
  await page.unroute("**/api/tools/keelbay_work_open");

  const staleReaderCount = await page.locator("#inspectorReaderPane .reader-tab").count();
  const catalogStillClosed = await page.evaluate(() => !document.getElementById("resultCatalog")?.open);
  assert.equal(staleReaderCount, 0, "harden-check failed: stale reader tab opened after synchronous dialog.close()");
  assert.equal(catalogStillClosed, true, "harden-check failed: resultCatalog reopened");

  summary.w2UxAdv01_resultCatalogAndHarden03_04 = {
    workspaceCatalogTabsVerified: ["shared", "accepted", "delivered"],
    roomCatalogToReaderVerified: true,
    harden03CloseRaceStaleTabs: staleReaderCount,
    harden04BilingualEmptyWorktreeHeading: { en: "Live Worktree Diff", zh: "实时工作树 Diff" },
  };

  // =========================================================================
  // PHASE 2: W2-UX-ADV-02 + chaos-check Live Chrome (All 6 Context Tabs + Rules/Members/Discover + EN/ZH x Light/Dark + 1440/200%/390px)
  // =========================================================================
  await page.click("#openContext");
  await page.locator("#contextView").waitFor({ state: "visible" });

  const contextTabs = ["history", "grants", "projects", "learning", "agents", "pair"];
  const tabAudit = {};
  for (const tab of contextTabs) {
    await page.locator(`#contextTabs button[data-tab="${tab}"]`).click();
    await page.waitForTimeout(220);

    // EN + Light
    await setAppearance(page, { lang: "en", theme: "light" });
    await page.waitForTimeout(120);
    await assertCleanVisibleSurface(page, `context:${tab}:en:light`, false);
    const enTitle = await page.locator("#currentLocation").innerText();

    // Live in-place hot-switch -> ZH + Dark (NO reload!)
    await setAppearance(page, { lang: "zh-CN", theme: "dark" });
    await page.waitForTimeout(150);
    await assertCleanVisibleSurface(page, `context:${tab}:zh:dark`, true);
    const zhTitle = await page.locator("#currentLocation").innerText();
    assert.notEqual(zhTitle, enTitle, `Live EN->ZH hot-switch did not localize Context tab ${tab}`);
    const ov1440 = await assertZeroHorizontalOverflow(page, `context:${tab}:zh:dark:1440`);

    if (tab === "history") {
      await capture(page, "02-context-history-zh-dark-1440.png");
    }
    tabAudit[tab] = { enTitle, zhTitle, overflow1440: ov1440 };
  }

  // chaos-check Responsive 200% zoom (720x450 CSS viewport) & 390px mobile on Context Learning & History
  await page.locator('#contextTabs button[data-tab="learning"]').click();
  await page.waitForTimeout(250);
  await page.setViewportSize({ width: 720, height: 450 });
  await page.waitForTimeout(150);
  const learningOv200 = await assertZeroHorizontalOverflow(page, "context:learning:zh:dark:200pct");
  await assertCleanVisibleSurface(page, "context:learning:zh:dark:200pct", true);
  await capture(page, "03-context-learning-zh-dark-200pct.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const learningOv390 = await assertZeroHorizontalOverflow(page, "context:learning:zh:dark:390px");
  await capture(page, "04-context-learning-390.png");

  await page.locator('#contextTabs button[data-tab="history"]').click();
  await page.waitForTimeout(200);
  const historyOv390 = await assertZeroHorizontalOverflow(page, "context:history:zh:dark:390px");

  // Restore 1440x900 and verify harden-check: navigating away from routed #contextView via Cmd/Ctrl+K view command
  // AND via Cmd/Ctrl+K file search BOTH run context.ts teardown() (emptying #contextBody cleanly)!
  await page.setViewportSize({ width: 1440, height: 900 });
  await setAppearance(page, { lang: "en", theme: "light" });
  await page.locator('#contextTabs button[data-tab="grants"]').click();
  await page.waitForTimeout(250);
  const contextBodyBeforePaletteView = await page.evaluate(() => document.getElementById("contextBody")?.innerHTML.trim().length ?? 0);
  assert(contextBodyBeforePaletteView > 0, "Expected #contextBody populated on Context Handoffs tab before palette jump");

  await page.keyboard.press("Control+k");
  await page.locator("#palette[open]").waitFor({ state: "visible" });
  await page.fill("#paletteInput", "Go to Chat");
  await page.locator('#paletteList [role="option"]').first().waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await page.locator("#chatView").waitFor({ state: "visible" });
  await page.locator("#contextView").waitFor({ state: "hidden" });
  const contextBodyAfterPaletteView = await page.evaluate(() => document.getElementById("contextBody")?.innerHTML.trim() ?? "");
  assert.equal(contextBodyAfterPaletteView, "", "harden-check FAILED: #contextBody not torn down after palette Go to Chat!");

  // Re-open Context Handoffs tab -> verify #contextBody repopulates -> jump via Cmd/Ctrl+K Files search!
  await page.click("#openContext");
  await page.locator("#contextView").waitFor({ state: "visible" });
  await page.locator('#contextTabs button[data-tab="grants"]').click();
  await page.waitForTimeout(250);
  assert((await page.evaluate(() => document.getElementById("contextBody")?.innerHTML.trim().length ?? 0)) > 0);

  await page.keyboard.press("Control+k");
  await page.locator("#palette[open]").waitFor({ state: "visible" });
  await page.click("#paletteFiles");
  await page.fill("#paletteInput", "w2v2-palette-file.txt");
  await page.locator('#paletteList [role="option"]').filter({ hasText: "w2v2-palette-file.txt" }).first().waitFor({ state: "visible", timeout: 8000 });
  await page.keyboard.press("Enter");
  await page.locator("#palette[open]").waitFor({ state: "hidden" });
  await page.locator("#contextView").waitFor({ state: "hidden" });
  await page.locator("#inspectorReaderPane").getByText("WAVE2_PALETTE_FILE_VERIFIED_CONTENT_9921").first().waitFor({ state: "visible", timeout: 8000 });
  const contextBodyAfterFileSearch = await page.evaluate(() => document.getElementById("contextBody")?.innerHTML.trim() ?? "");
  assert.equal(contextBodyAfterFileSearch, "", "harden-check FAILED: #contextBody not torn down after Cmd+K file search open!");

  await page.locator("#inspectorReaderPane .reader-tab-close").first().click();
  await page.locator('[data-right-tab="details"]').click();
  await page.locator(`#roomList [data-room="${roomId}"]`).click();

  // Room Rules (#rulesDialog)
  await setAppearance(page, { lang: "en", theme: "light" });
  await page.click("#roomMoreMenu > summary");
  await page.click("#roomRules");
  const rulesDlg = page.locator("#rulesDialog[open]");
  await rulesDlg.waitFor({ state: "visible" });
  await assertCleanVisibleSurface(page, "rulesDialog:en:light", false);
  await capture(page, "05-room-rules-en-light.png");
  await rulesDlg.locator(".dialog-close").click();
  await rulesDlg.waitFor({ state: "hidden" });

  await setAppearance(page, { lang: "zh-CN", theme: "dark" });
  await page.click("#roomMoreMenu > summary");
  await page.click("#roomRules");
  await rulesDlg.waitFor({ state: "visible" });
  await assertCleanVisibleSurface(page, "rulesDialog:zh:dark", true);
  const zhRulesTitle = await rulesDlg.locator("#rulesTitle").innerText();
  assert(!/Room rules/i.test(zhRulesTitle), `rulesDialog title not localized in ZH: ${zhRulesTitle}`);
  await rulesDlg.locator(".dialog-close").click();
  await rulesDlg.waitFor({ state: "hidden" });

  // Members (#membersDialog)
  await page.click("#roomMoreMenu > summary");
  await page.click("#addMember");
  const membersDlg = page.locator("#membersDialog[open]");
  await membersDlg.waitFor({ state: "visible" });
  await assertCleanVisibleSurface(page, "membersDialog:zh:dark", true);
  await membersDlg.locator(".dialog-close").click();
  await membersDlg.waitFor({ state: "hidden" });

  // Discover (#discoverDialog)
  await page.click("#createSession");
  const discoverDlg = page.locator("#discoverDialog[open]");
  await discoverDlg.waitFor({ state: "visible" });
  await assertCleanVisibleSurface(page, "discoverDialog:zh:dark", true);
  await discoverDlg.locator(".dialog-close").click();
  await discoverDlg.waitFor({ state: "hidden" });

  await setAppearance(page, { lang: "en", theme: "light" });

  summary.w2UxAdv02_contextSixTabsRulesMembersDiscoverAndXmcaP1Ui = {
    contextTabsVerified: Object.keys(tabAudit),
    tabAudit,
    learningOverflow200pct: learningOv200,
    learningOverflow390px: learningOv390,
    historyOverflow390px: historyOv390,
    w2v2_02ContextTeardownViaPaletteView: contextBodyAfterPaletteView === "",
    w2v2_02ContextTeardownViaPaletteFileSearch: contextBodyAfterFileSearch === "",
    dialogsVerified: ["rulesDialog", "membersDialog", "discoverDialog"],
  };

  // =========================================================================
  // PHASE 3: W2-UX-ADV-03 (P-UI-11 Office Canvas rAF/draw start & stop with ZERO leak)
  // =========================================================================
  await page.locator('[data-view="delivery"]').click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  await page.waitForTimeout(200);
  await page.evaluate(() => { window.__roomCanvasClearRects = 0; });
  await page.waitForTimeout(600);
  const drawsBeforeRoom = await page.evaluate(() => window.__roomCanvasClearRects);
  assert.equal(drawsBeforeRoom, 0, `Office canvas drew while hidden on Delivery: ${drawsBeforeRoom}`);

  // Switch to Room -> Office canvas MUST actively draw!
  await page.locator('[data-view="room"]').click();
  await page.locator("#roomView").waitFor({ state: "visible" });
  await page.waitForTimeout(550);
  const drawsInRoom = await page.evaluate(() => window.__roomCanvasClearRects);
  assert(drawsInRoom > 0, `Expected Office canvas draws > 0 in Room view, got ${drawsInRoom}`);
  await capture(page, "06-office-canvas-active.png");

  // Switch back to Delivery -> monitor 1,200ms -> MUST be 0 draws!
  await page.locator('[data-view="delivery"]').click();
  await page.locator("#deliveryView").waitFor({ state: "visible" });
  await page.waitForTimeout(180);
  await page.evaluate(() => { window.__roomCanvasClearRects = 0; });
  await page.waitForTimeout(1200);
  const drawsBackInDelivery = await page.evaluate(() => window.__roomCanvasClearRects);
  assert.equal(drawsBackInDelivery, 0, `Office canvas leaked ${drawsBackInDelivery} draws after returning to Delivery!`);

  // Switch to Chat -> monitor 1,200ms -> MUST be 0 draws!
  await page.locator('[data-view="chat"]').click();
  await page.locator("#chatView").waitFor({ state: "visible" });
  await page.waitForTimeout(180);
  await page.evaluate(() => { window.__roomCanvasClearRects = 0; });
  await page.waitForTimeout(1200);
  const drawsInChat = await page.evaluate(() => window.__roomCanvasClearRects);
  assert.equal(drawsInChat, 0, `Office canvas leaked ${drawsInChat} draws in Chat view!`);

  summary.w2UxAdv03_officeCanvasZeroLeak = {
    drawsBeforeRoom,
    drawsInRoom,
    drawsBackInDelivery1200ms: drawsBackInDelivery,
    drawsInChat1200ms: drawsInChat,
  };

  // =========================================================================
  // PHASE 4: W2-UX-ADV-05 (harden-check rapid invalid ?project= scrub & harden-check cold-boot in-flight revoke race)
  // =========================================================================
  // 4A) harden-check: Rapid invalid ?project=bad_alpha -> ?project=bad_beta while first workspace fetch is delayed
  let wsRequests = 0;
  let releaseFirstWs;
  let firstWsArrivedResolve;
  const firstWsArrived = new Promise((r) => { firstWsArrivedResolve = r; });
  const firstWsGate = new Promise((r) => { releaseFirstWs = r; });

  await page.route("**/api/tools/keelbay_context_overview", async (route) => {
    wsRequests += 1;
    if (wsRequests === 1) {
      firstWsArrivedResolve();
      await firstWsGate;
    }
    await route.continue();
  });

  await page.goto(`${webUrl}/?project=nonexistent_alpha_w2`, { waitUntil: "domcontentloaded" });
  await firstWsArrived;
  // While first invalid ?project= fetch is still in-flight, push a second invalid ?project= via history/popstate!
  await page.evaluate(() => {
    history.pushState(null, "", "/?project=nonexistent_beta_w2");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  releaseFirstWs();
  await page.locator("#workspaceHome").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForFunction(() => !new URLSearchParams(location.search).has("project"), undefined, { timeout: 8000 });
  await page.unroute("**/api/tools/keelbay_context_overview");
  const scrubbedUrl = page.url();
  assert(!scrubbedUrl.includes("project="), `harden-check failed: invalid ?project= not scrubbed (${scrubbedUrl})`);

  // 4B) harden-check: Cold-boot / refresh in-flight /api/snapshot revocation race (`authRevokeEpoch`)
  const tab2 = await context.newPage();
  attachStrictMonitors(tab2, "tab2-harden01");
  // Intercept /api/snapshot on Tab 2: fetch real 200 OK pre-revocation payload immediately, then HOLD delivering it!
  let preRevokeSnapResolve;
  let releasePreRevokeSnap;
  const preRevokeSnapCaptured = new Promise((r) => { preRevokeSnapResolve = r; });
  const preRevokeSnapGate = new Promise((r) => { releasePreRevokeSnap = r; });
  let trappedOnce = false;

  let capturedPreRevokeStatus = 0;
  await tab2.route("**/api/snapshot", async (route) => {
    if (!trappedOnce) {
      trappedOnce = true;
      const upstream = await route.fetch({
        headers: { ...route.request().headers(), "sec-fetch-site": "same-origin" },
      });
      const body = await upstream.body();
      const headers = upstream.headers();
      const status = upstream.status();
      capturedPreRevokeStatus = status;
      assert.equal(status, 200, `Expected real 200 OK pre-revoke /api/snapshot, got ${status}`);
      preRevokeSnapResolve();
      await preRevokeSnapGate;
      await route.fulfill({ status, headers, body });
      return;
    }
    await route.continue();
  });

  // Start cold-boot load on Tab 2 (shares paired cookie from `context`)
  const tab2Nav = tab2.goto(`${webUrl}/?room=${roomId}&view=chat`, { waitUntil: "domcontentloaded" });
  await preRevokeSnapCaptured;

  // WHILE Tab 2's pre-revocation 200 OK `/api/snapshot` response is suspended in-flight, revoke owner session from Tab 1!
  await page.evaluate(async () => {
    await fetch("/api/owner/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  });
  // Wait for Tab 2 to lock via BroadcastChannel / storage revocation broadcast!
  await tab2.locator("#offline").waitFor({ state: "visible", timeout: 5000 });
  await tab2.waitForFunction(() => Boolean(document.getElementById("appShell")?.inert), undefined, { timeout: 5000 });

  // NOW release the delayed pre-revocation 200 OK `/api/snapshot` response to Tab 2!
  releasePreRevokeSnap();
  await tab2Nav;
  await tab2.waitForTimeout(500);
  await tab2.unroute("**/api/snapshot");

  const tab2PostState = await tab2.evaluate(() => ({
    offlineVisible: !document.getElementById("offline")?.hidden,
    connectOwnerVisible: !document.getElementById("connectOwner")?.hidden,
    appInert: Boolean(document.getElementById("appShell")?.inert),
    messagesText: document.getElementById("messages")?.innerText.trim() ?? "",
    roomsCount: document.querySelectorAll("#roomList button").length,
    viewTitle: document.getElementById("viewTitle")?.textContent?.trim() ?? "",
  }));
  assert.equal(tab2PostState.offlineVisible, true, "harden-check FAILED: stale pre-revoke snapshot hid #offline!");
  assert.equal(tab2PostState.connectOwnerVisible, true, "harden-check FAILED: #connectOwner hidden after revoke!");
  assert.equal(tab2PostState.appInert, true, "harden-check FAILED: #appShell became interactive after stale snapshot!");
  assert.equal(tab2PostState.messagesText, "", "harden-check FAILED: PII resurrected in #messages!");
  assert.equal(tab2PostState.roomsCount, 0, "harden-check FAILED: room list resurrected!");
  assert.equal(tab2PostState.viewTitle, "", "harden-check FAILED: viewTitle resurrected!");
  await capture(tab2, "07-coldboot-revoke-race-locked.png");

  summary.w2UxAdv05_coldBootRevokeAndProjectScrub = {
    harden02RapidInvalidProjectScrubbedUrl: scrubbedUrl,
    harden01CapturedPreRevokeSnapshotStatus: capturedPreRevokeStatus,
    harden01StalePreRevokeSnapshotDiscarded: true,
    tab2PostState,
  };

  // Collect native dialog calls from main context before closing it
  const mainNativeCalls = await page.evaluate(() => window.__nativeDialogCalls ?? []);
  const tab2NativeCalls = await tab2.evaluate(() => window.__nativeDialogCalls ?? []);
  summary.nativeDialogCalls.push(...mainNativeCalls, ...tab2NativeCalls);
  await context.close();

  // =========================================================================
  // PHASE 5: W2-UX-ADV-04 (P-UI-13 Chaos: 4A Transient Outage + Draft Preservation + Auto-Recovery;
  //          4B Real Child OS Process SIGKILL + Draft Preserved + Restart Offline Revocation Zero-Flash Lock)
  // =========================================================================
  // ── 5A: Transient real TCP proxy outage -> #offline <=2.5s + draft preserved -> restore -> auto-recover & send! ──
  chaosProxy = await startTcpProxy(port);
  const proxyWebUrl = `http://127.0.0.1:${chaosProxy.port}`;
  const ctx4A = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  await installNativeDialogGuardsAndCanvasProbe(ctx4A);
  const page4A = await ctx4A.newPage();
  attachStrictMonitors(page4A, "chaos-4A", true);
  try {
    await pairPage(page4A, proxyWebUrl, runtime);
    await page4A.locator(`#roomList [data-room="${roomId}"]`).click();
    await page4A.locator('[data-view="chat"]').click();
    await page4A.locator("#chatView").waitFor({ state: "visible" });
    const draftText = "混沌强杀草稿保真测试_W2_8811";
    await page4A.fill("#messageInput", draftText);
    assert.equal(await page4A.inputValue("#messageInput"), draftText);

    // Cut ALL sockets at the TCP layer!
    const cutAt = Date.now();
    chaosProxy.cut();
    await page4A.locator("#offline").waitFor({ state: "visible", timeout: 2500 });
    const offlineLatencyMs = Date.now() - cutAt;
    const draftDuringOutage = await page4A.inputValue("#messageInput");
    const connectOwnerDuringOutage = await page4A.locator("#connectOwner").isVisible();
    assert.equal(draftDuringOutage, draftText, "Chinese draft lost during transient outage!");
    assert.equal(connectOwnerDuringOutage, false, "Transient outage should show reconnecting, not owner_required!");
    await capture(page4A, "08-chaos-offline-draft-preserved.png");

    // Restore TCP connectivity -> UI MUST auto-recover online WITHOUT reload, keeping draft intact!
    chaosProxy.restore();
    await page4A.locator("#offline").waitFor({ state: "hidden", timeout: 5000 });
    const draftAfterRecovery = await page4A.inputValue("#messageInput");
    assert.equal(draftAfterRecovery, draftText, "Chinese draft lost upon auto-recovery!");

    // Click Send -> preserved draft actually sends and renders in #messages, AND right Details pane cleanly re-mounts (0 blank pane)!
    await page4A.click("#sendButton");
    await page4A.locator("#messages").getByText(draftText).first().waitFor({ state: "visible", timeout: 8000 });
    const inspectorTextAfterRecovery = (await page4A.locator("#inspectorDetailsPane").innerText()).trim();
    assert(inspectorTextAfterRecovery.length > 20, `Right details pane remained blank after outage recovery: "${inspectorTextAfterRecovery}"`);
    await capture(page4A, "09-chaos-recovered-and-sent.png");

    summary.w2UxAdv04_chaosOutageAndSigkill.transientOutage = {
      offlineLatencyMs,
      draftPreservedDuringOutage: draftDuringOutage === draftText,
      autoRecoveredWithoutReload: true,
      draftSentAndPersistedAfterRecovery: true,
      rightDetailsPaneRemounted: inspectorTextAfterRecovery.length > 20,
    };
    summary.nativeDialogCalls.push(...(await page4A.evaluate(() => window.__nativeDialogCalls ?? [])));
  } finally {
    await ctx4A.close();
    await chaosProxy.close();
    chaosProxy = null;
  }

  // ── 5B: Real OS Child Daemon SIGKILL -> Draft Preserved while Down -> Restart Same-Port Daemon (Offline Auth Rotation) -> Zero-Flash Lock & Clean Re-pair! ──
  const childPort = await getFreePort();
  const childHome = realpathSync(mkdtempSync(join(tempRoot, "child-home-")));
  const childBase = `http://127.0.0.1:${childPort}`;

  const firstLaunch = spawnDaemonUp(childPort, childHome);
  chaosChild = firstLaunch.child;
  const { code: code1 } = await firstLaunch.ready;

  const ctx4B = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  await installNativeDialogGuardsAndCanvasProbe(ctx4B);
  const page4B = await ctx4B.newPage();
  attachStrictMonitors(page4B, "chaos-4B-sigkill", true);

  try {
    await page4B.goto(`${childBase}/#connect=${code1}`, { waitUntil: "domcontentloaded" });
    await page4B.locator("#offline").waitFor({ state: "hidden", timeout: 10_000 });
    await page4B.locator(`#roomList [data-room="${roomId}"]`).click();
    await page4B.locator('[data-view="chat"]').click();
    await page4B.locator("#chatView").waitFor({ state: "visible" });

    // Persist a sentinel message BEFORE SIGKILL so we verify DB survival + zero PII flash on offline auth rotation!
    const preKillSentinel = "SIGKILL_PERSISTED_PII_SENTINEL_W2";
    await page4B.fill("#messageInput", preKillSentinel);
    await page4B.click("#sendButton");
    await page4B.locator("#messages").getByText(preKillSentinel).first().waitFor({ state: "visible", timeout: 8000 });

    // Type an unsent Chinese draft right before real OS SIGKILL!
    const killDraft = "真实强杀未发草稿_W2_SIGKILL";
    await page4B.fill("#messageInput", killDraft);

    // REAL OS SIGKILL of the child daemon process!
    const killAt = Date.now();
    const childExited = new Promise((r) => chaosChild.once("exit", r));
    chaosChild.kill("SIGKILL");
    await childExited;
    chaosChild = null;

    // UI must switch cleanly to #offline within <=2.5s while preserving the unsent draft!
    await page4B.locator("#offline").waitFor({ state: "visible", timeout: 2500 });
    const sigkillOfflineMs = Date.now() - killAt;
    const draftAfterSigkill = await page4B.inputValue("#messageInput");
    assert.equal(draftAfterSigkill, killDraft, "Unsent draft lost immediately after daemon SIGKILL!");

    // Arm zero-flash observer BEFORE restarting daemon on the same port (new process = rotated/revoked in-memory browser sessions)
    await page4B.evaluate(() => {
      window.__offlineFlashedHidden = false;
      const obs = new MutationObserver(() => {
        const off = document.getElementById("offline");
        if (off && off.hidden) window.__offlineFlashedHidden = true;
      });
      obs.observe(document.getElementById("offline"), { attributes: true, attributeFilter: ["hidden"] });
    });

    // Restart child daemon on the EXACT SAME PORT & SAME KEELBAY_HOME!
    const secondLaunch = spawnDaemonUp(childPort, childHome);
    chaosChild = secondLaunch.child;
    const { code: code2 } = await secondLaunch.ready;

    // Auto-retry MUST detect owner_required, wipe PII immediately, keep #offline visible with 0 flash!
    await page4B.locator("#connectOwner").waitFor({ state: "visible", timeout: 6000 });
    await page4B.waitForTimeout(250);
    const postRestartLocked = await page4B.evaluate((sentinel) => ({
      offlineFlashedHidden: Boolean(window.__offlineFlashedHidden),
      offlineVisible: !document.getElementById("offline")?.hidden,
      appInert: Boolean(document.getElementById("appShell")?.inert),
      piiPresentInDom: document.body.innerText.includes(sentinel),
      messagesEmpty: (document.getElementById("messages")?.innerText.trim() ?? "") === "",
    }), preKillSentinel);

    assert.equal(postRestartLocked.offlineFlashedHidden, false, "PII FLASHED: #offline temporarily hid during post-restart owner_required lock!");
    assert.equal(postRestartLocked.offlineVisible, true);
    assert.equal(postRestartLocked.appInert, true);
    assert.equal(postRestartLocked.piiPresentInDom, false, "PII leaked in DOM after offline token rotation!");
    assert.equal(postRestartLocked.messagesEmpty, true);
    await capture(page4B, "10-chaos-sigkill-offline-revoke-locked.png");

    // Re-pair with the restarted daemon's fresh code -> SQLite persisted sentinel is cleanly intact!
    await page4B.fill("#ownerCode", code2);
    await page4B.click('#connectOwner button[type="submit"]');
    await page4B.locator("#offline").waitFor({ state: "hidden", timeout: 8000 });
    await page4B.locator(`#roomList [data-room="${roomId}"]`).click();
    await page4B.locator('[data-view="chat"]').click();
    await page4B.locator("#messages").getByText(preKillSentinel).first().waitFor({ state: "visible", timeout: 8000 });

    summary.w2UxAdv04_chaosOutageAndSigkill.realSigkillAndOfflineRevoke = {
      sigkillOfflineMs,
      draftPreservedWhileDaemonDead: draftAfterSigkill === killDraft,
      postRestartLocked,
      repairedIntoIntactSqliteDb: true,
    };
    summary.nativeDialogCalls.push(...(await page4B.evaluate(() => window.__nativeDialogCalls ?? [])));
  } finally {
    await ctx4B.close();
    if (chaosChild) {
      chaosChild.kill("SIGKILL");
      chaosChild = null;
    }
  }

  // Final strict runtime-cleanliness hard gates
  assert.deepEqual(summary.pageErrors, [], `Uncaught pageerrors: ${JSON.stringify(summary.pageErrors)}`);
  assert.deepEqual(summary.consoleErrors, [], `Console errors: ${JSON.stringify(summary.consoleErrors)}`);
  assert.deepEqual(summary.unhandled5xx, [], `Unhandled 5xx responses: ${JSON.stringify(summary.unhandled5xx)}`);
  assert.deepEqual(summary.nativeDialogCalls, [], `Forbidden native dialogs invoked: ${JSON.stringify(summary.nativeDialogCalls)}`);

  console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
} finally {
  if (chaosChild) chaosChild.kill("SIGKILL");
  if (chaosProxy) await chaosProxy.close();
  await browser?.close();
  if (vite) await new Promise((r) => vite.httpServer.close(() => r()));
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r()));
  runtime.modules.close();
  runtime.store.close();
}
