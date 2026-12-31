// WAVE3-KEELBAY Final Pre-H2 Adversarial UX, Context Exit, Stacked-Dialog Revocation,
// Keyboard WCAG, 5-Surface Chinese IME & Multi-Viewport Visual Audit Suite (`W3-UX-ADV-01..02`).
// Hard gates: pageErrors === 0, consoleErrors === 0, unhandled5xx === 0, nativeDialogCalls === 0, 0 paid LLM calls.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeArtifact } from "../../packages/daemon/src/artifacts.ts";
import { startServer } from "../../packages/daemon/src/server.ts";
import { loadWeb } from "../../packages/daemon/src/web.ts";
import { KeelbayClient } from "../../packages/mcp/src/client.ts";
import { fixtureRequest } from "../fixture-http.ts";

const { chromium } = await import(process.env.KEELBAY_PLAYWRIGHT ?? "playwright");

process.env.KEELBAY_DISABLE_LIVE_MODELS = "1";
process.env.KEELBAY_LIVE_AUTH_CALLS = "0";

const tempRoot = mkdtempSync(join(tmpdir(), "keelbay-wave3-ux-adv-"));
const home = realpathSync(mkdtempSync(join(tempRoot, "home-")));
const shotDir = process.env.KEELBAY_EVIDENCE_DIR
  ? join(process.env.KEELBAY_EVIDENCE_DIR, "screenshots-wave3")
  : join(tempRoot, "screenshots-wave3");
mkdirSync(shotDir, { recursive: true });

process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));

process.env.KEELBAY_HOME = home;
let { server, runtime, port } = await startServer(0, { web: loadWeb(), seedDemo: true, native: () => [] });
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

// ── Seed fixture: second room for drag-drop, PNG artifact for blob: Reader URL, active delivered Work ──
const roomId = "room_dev";
const sBuilder = "s_builder";
const sReviewer = "s_reviewer";
const dropRoom = await owner("/api/rooms", { title: "Wave3 Drop Room" });

// Minimal valid 1x1 PNG bytes so Reader creates a real `blob:` mediaBlobUrl + downloadUrl
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);
const pngArt = storeArtifact(runtime, {
  conversationId: roomId,
  sender: runtime.bus.sessions.get(sBuilder),
  content: PNG_1X1,
  name: "w3-diagram-proof.png",
  mime: "image/png",
});
const snapBeforeSend = await owner("/api/snapshot");
await owner(`/api/conversations/${roomId}/send`, {
  text: "Wave3 PII_SENTINEL_88421 attached proof image for reader blob revocation test.",
  expectedAudience: snapBeforeSend.roomAudiences[roomId].revision,
  target: { kind: "room", id: roomId },
  artifactIds: [pngArt.id],
});

const wActive = await tool("work_start", {
  roomId,
  assignee: sBuilder,
  objective: "Wave3 active delivery for IME and keyboard audit",
  effect: "local",
  completionPolicy: "owner_acceptance",
  requiredItems: ["report"],
  idempotencyKey: "w3-ux-active-work",
});
await call(sBuilder, "work_submit", {
  workId: wActive.workId,
  attemptId: wActive.attemptId,
  items: [{ name: "report", text: "Wave3 deliverable text verified ready for owner decision." }],
  idempotencyKey: "w3-ux-active-sub",
});

const browser = await chromium.launch({
  headless: true,
  ...(process.env.KEELBAY_CHROME ? { executablePath: process.env.KEELBAY_CHROME } : {}),
});

const pageErrors = [];
const consoleErrors = [];
const unhandled5xx = [];
const nativeDialogCalls = [];
let allowExpectedRevoke401 = false;
let allowExpectedDemo400 = false;
let allowExpectedRestartDisconnect = false;

async function pairContext(context) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__createdBlobUrls = [];
    window.__revokedBlobUrls = [];
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (obj) => {
      const u = origCreate(obj);
      window.__createdBlobUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u) => {
      window.__revokedBlobUrls.push(String(u));
      return origRevoke(u);
    };
    for (const fn of ["confirm", "prompt", "alert"]) {
      window[fn] = (...args) => {
        window.__nativeDialogHit = (window.__nativeDialogHit || 0) + 1;
        throw new Error(`NATIVE_DIALOG_FORBIDDEN:${fn}:${args.join("|")}`);
      };
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (allowExpectedRevoke401 && text.includes("Failed to load resource: the server responded with a status of 401")) return;
      if (allowExpectedDemo400 && text.includes("Failed to load resource: the server responded with a status of 400")) return;
      if (
        allowExpectedRestartDisconnect &&
        /ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE/.test(text)
      ) {
        return;
      }
      consoleErrors.push(text);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 500) unhandled5xx.push(`${res.status()} ${res.url()}`);
  });
  page.on("dialog", (d) => {
    nativeDialogCalls.push(`${d.type()}:${d.message()}`);
    void d.dismiss();
  });
  const issued = await owner("/api/owner/issue", {});
  await page.goto(`${base}/#connect=${encodeURIComponent(issued.code)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });
  return page;
}

async function setLocaleAndTheme(page, lang, theme) {
  await page.evaluate(({ lang, theme }) => {
    const choice = document.getElementById("languageChoice");
    if (choice && choice.value !== lang) {
      choice.value = lang;
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const radio = document.querySelector(`input[name="appearance"][value="${theme}"]`);
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, { lang, theme });
  await page.waitForTimeout(180);
}

async function exerciseImeOnElement(page, selector, sampleText, submitWithCtrlEnter = false) {
  const el = page.locator(selector).first();
  await el.waitFor({ state: "visible", timeout: 10_000 });
  await el.focus();
  await el.fill("");
  const res = await el.evaluate((node, { text, ctrlEnter }) => {
    node.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    node.value = text.slice(0, 2);
    node.dispatchEvent(new CompositionEvent("compositionupdate", { data: text.slice(0, 2) }));
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: ctrlEnter,
      metaKey: false,
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    Object.defineProperty(ev, "keyCode", { value: 229 });
    node.dispatchEvent(ev);
    node.value = text;
    node.dispatchEvent(new CompositionEvent("compositionend", { data: text }));
    node.dispatchEvent(new Event("input", { bubbles: true }));
    return { value: node.value, focused: document.activeElement === node };
  }, { text: sampleText, ctrlEnter: submitWithCtrlEnter });
  assert.equal(res.value, sampleText, `IME text mismatch on ${selector}`);
  assert.equal(res.focused, true, `Focus lost during IME on ${selector}`);
  return true;
}

const summary = {};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const tab1 = await pairContext(context);
  await setLocaleAndTheme(tab1, "en", "light");

  // ── W3-UX-ADV-01A: Exit #contextView (grants) via ⌘K "Watch a demo" (`harden-check`) ──
  await tab1.click("#openContext");
  await tab1.waitForSelector("#contextView:not([hidden])");
  await tab1.click('#contextTabs [data-tab="grants"]');
  await tab1.waitForFunction(() => location.search.includes("context=grants") && document.getElementById("contextBody").innerHTML.trim().length > 0);

  await tab1.keyboard.press("Control+k");
  await tab1.waitForSelector("#palette[open]");
  await tab1.fill("#paletteInput", "Watch a demo");
  await tab1.waitForSelector('#paletteList button:has-text("Watch a demo")');
  await tab1.click('#paletteList button:has-text("Watch a demo")');
  await tab1.waitForFunction(() => {
    const cv = document.getElementById("contextView");
    const cb = document.getElementById("contextBody");
    return cv?.hidden === true && cb?.innerHTML.trim() === "" && !location.search.includes("context=");
  }, { timeout: 10_000 });
  const demoExitUrl = tab1.url();

  // ── W3-UX-ADV-01B: Exit #contextView (grants) via Sidebar Session Drag-Drop (`harden-check`) ──
  await tab1.click("#openContext");
  await tab1.waitForSelector("#contextView:not([hidden])");
  await tab1.click('#contextTabs [data-tab="grants"]');
  await tab1.waitForFunction(() => location.search.includes("context=grants") && document.getElementById("contextBody").innerHTML.trim().length > 0);

  await tab1.evaluate(({ targetRoomId, sessionId }) => {
    const src = document.querySelector(`[data-session="${sessionId}"]`);
    const dst = document.querySelector(`[data-drop-room="${targetRoomId}"]`);
    if (!src || !dst) throw new Error("drag_drop_nodes_missing");
    const dt = new DataTransfer();
    dt.setData("text/keelbay-session", sessionId);
    src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    src.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
  }, { targetRoomId: dropRoom.id, sessionId: sBuilder });

  await tab1.waitForFunction((targetId) => {
    const cv = document.getElementById("contextView");
    const cb = document.getElementById("contextBody");
    return (
      cv?.hidden === true &&
      cb?.innerHTML.trim() === "" &&
      !location.search.includes("context=") &&
      location.search.includes(`room=${targetId}`)
    );
  }, dropRoom.id, { timeout: 10_000 });
  const dragExitUrl = tab1.url();

  // ── W3-UX-ADV-01C: Stacked open dialogs + #contextView + Reader blob: URL + drafts -> Tab 2 disconnect (`harden-check`) ──
  await tab1.click(`[data-room="${roomId}"]`);
  await tab1.waitForFunction((rid) => location.search.includes(`room=${rid}`), roomId);
  // Open Chat view, open PNG artifact in Reader (creates real blob: URLs!), enter Composer & Aside drafts
  await tab1.click('[data-view="chat"]');
  await tab1.waitForSelector(`[data-open-reader-artifact="${pngArt.id}"], [data-artifact="${pngArt.id}"]`, { timeout: 10_000 });
  const readerBtn = tab1.locator(`[data-open-reader-artifact="${pngArt.id}"]`).first();
  if (await readerBtn.count()) {
    await readerBtn.click();
  } else {
    await tab1.locator(`[data-artifact="${pngArt.id}"]`).first().click();
  }
  await tab1.waitForFunction(() => (window.__createdBlobUrls || []).length > 0, { timeout: 10_000 });
  const createdBlobsBeforeRevoke = await tab1.evaluate(() => [...window.__createdBlobUrls]);
  assert(createdBlobsBeforeRevoke.length > 0, "Expected at least one Reader blob: URL");

  await tab1.fill("#messageInput", "未发送的中文敏感草稿_PII_SENTINEL_88421");
  await tab1.click('[data-right-tab="aside"]');
  await tab1.fill("#asideInput", "旁问敏感草稿_PII_SENTINEL_88421");

  // Trigger a live visible `#toast` containing real session PII right before revocation (`harden-check`)
  await tab1.click('[data-view="room"]');
  await tab1.locator(`[data-inspect-session="${sBuilder}"]`).first().click();
  await tab1.waitForSelector(`[data-toggle-session="${sBuilder}"]`, { timeout: 10_000 });
  await tab1.click(`[data-toggle-session="${sBuilder}"]`);
  await tab1.waitForFunction(() => (document.getElementById("toast")?.textContent || "").includes("receiving off"), { timeout: 5_000 });
  await tab1.click(`[data-toggle-session="${sBuilder}"]`);
  await tab1.waitForFunction(() => (document.getElementById("toast")?.textContent || "").includes("receiving on"), { timeout: 5_000 });

  // Open #contextView, then stack #rulesDialog, #resultCatalog, and #palette open simultaneously!
  await tab1.click("#openContext");
  await tab1.waitForFunction(() => document.getElementById("contextBody").innerHTML.trim().length > 0);
  await tab1.evaluate(() => {
    const r = document.getElementById("rulesDialog");
    const c = document.getElementById("resultCatalog");
    const p = document.getElementById("palette");
    document.getElementById("rulesEditor").value = "SECRET_RULES_DRAFT_88421";
    document.getElementById("paletteInput").value = "SECRET_PALETTE_88421";
    if (!r.open) r.showModal();
    if (!c.open) c.showModal();
    if (!p.open) p.showModal();
  });
  const openDialogsBefore = await tab1.evaluate(() => document.querySelectorAll("dialog[open]").length);
  assert.equal(openDialogsBefore, 3, "Expected 3 stacked open dialogs");
  // Ensure `#toast` holds prior session PII text right before revocation so `dismissToast()` DOM wipe is live-verified (`harden-check`)
  const toastTextBeforeRevoke = await tab1.evaluate(() => (document.getElementById("toast")?.textContent || "").trim());
  assert(toastTextBeforeRevoke.length > 0, "Expected #toast to contain prior session/room text before revocation");

  // Open Tab 2 on same context and trigger real POST /api/owner/disconnect!
  const tab2 = await context.newPage();
  await tab2.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await tab2.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });

  allowExpectedRevoke401 = true;
  const t0 = Date.now();
  await tab2.evaluate(async () => {
    await fetch("/api/owner/disconnect", { method: "POST", credentials: "same-origin" });
  });
  await tab1.waitForFunction(() => {
    const offline = document.getElementById("offline");
    const shell = document.getElementById("appShell");
    return offline && !offline.hidden && shell?.inert === true && document.querySelectorAll("dialog[open]").length === 0;
  }, { timeout: 5_000 });
  const stackedRevokeMs = Date.now() - t0;
  assert(stackedRevokeMs < 500, `Stacked-dialog revocation convergence ${stackedRevokeMs}ms >= 500ms`);

  const postRevoke = await tab1.evaluate(() => {
    const bodyText = document.body.innerText || "";
    const toastEl = document.getElementById("toast");
    const remainingBlobEls = document.querySelectorAll('[src^="blob:"], [href^="blob:"]').length;
    return {
      openDialogs: document.querySelectorAll("dialog[open]").length,
      contextHidden: document.getElementById("contextView")?.hidden === true,
      contextBodyLen: (document.getElementById("contextBody")?.innerHTML || "").trim().length,
      messagesLen: (document.getElementById("messages")?.innerHTML || "").trim().length,
      readerBodyLen: (document.getElementById("readerBody")?.innerHTML || "").trim().length,
      toastVisible: toastEl?.classList.contains("visible") === true,
      toastText: (toastEl?.textContent || "").trim(),
      rulesVal: document.getElementById("rulesEditor")?.value || "",
      paletteVal: document.getElementById("paletteInput")?.value || "",
      composerVal: document.getElementById("messageInput")?.value || "",
      asideVal: document.getElementById("asideInput")?.value || "",
      storedComposerDraft: sessionStorage.getItem("keelbay.composerDrafts.v1"),
      storedCreateDraft: sessionStorage.getItem("keelbay.createWorkDrafts.v1"),
      urlSearch: location.search,
      piiLeaked: bodyText.includes("PII_SENTINEL_88421") || bodyText.includes("SECRET_RULES_DRAFT_88421") || bodyText.includes("SECRET_PALETTE_88421"),
      revokedBlobs: [...(window.__revokedBlobUrls || [])],
      remainingBlobEls,
      activeElId: document.activeElement?.id || "",
    };
  });
  assert.equal(postRevoke.openDialogs, 0);
  assert.equal(postRevoke.contextHidden, true);
  assert.equal(postRevoke.contextBodyLen, 0);
  assert.equal(postRevoke.messagesLen, 0);
  assert.equal(postRevoke.readerBodyLen, 0);
  assert.equal(postRevoke.toastVisible, false, "harden-check: #toast must not be visible after revocation");
  assert.equal(postRevoke.toastText, "", "harden-check: #toast hidden DOM must have 0 residual PII text after dismissToast()");
  assert.equal(postRevoke.rulesVal, "");
  assert.equal(postRevoke.paletteVal, "");
  assert.equal(postRevoke.composerVal, "");
  assert.equal(postRevoke.asideVal, "");
  assert.equal(postRevoke.storedComposerDraft, null, "QA-R2-REAL-006 + harden-check: explicit disconnect MUST purge sessionStorage composer drafts");
  assert.equal(postRevoke.storedCreateDraft, null, "QA-R2-REAL-006 + harden-check: explicit disconnect MUST purge sessionStorage create-work drafts");
  assert.equal(postRevoke.urlSearch, "");
  assert.equal(postRevoke.piiLeaked, false);
  assert.equal(postRevoke.remainingBlobEls, 0);
  for (const b of createdBlobsBeforeRevoke) {
    assert(postRevoke.revokedBlobs.includes(b), `Blob URL not revoked on owner disconnect: ${b}`);
  }
  await tab1.waitForTimeout(300); // allow #offline opacity transition to finish before screenshot
  await tab1.screenshot({ path: join(shotDir, "07-w3-stacked-dialogs-revoked-locked.png") });
  await tab2.close();
  allowExpectedRevoke401 = false;

  summary.w3UxAdv01_contextExitAndStackedRevocation = {
    demoExitUrl,
    dragExitUrl,
    openDialogsBefore,
    toastTextBeforeRevoke,
    stackedRevokeMs,
    createdBlobsCount: createdBlobsBeforeRevoke.length,
    allBlobsRevoked: true,
    postRevoke,
  };

  // Re-pair cleanly for W3-UX-ADV-01D (`harden-check`: in-flight `demoCollaboration()` failure/401 & `act()` 401 zero spurious toast)
  const reIssue0 = await owner("/api/owner/issue", {});
  await tab1.fill("#ownerCode", reIssue0.code);
  await tab1.click('#connectOwner button[type="submit"]');
  await tab1.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });
  await tab1.click(`[data-room="${roomId}"]`);
  await tab1.click('[data-view="delivery"]');
  await tab1.waitForFunction((rid) => location.search.includes(`room=${rid}`), roomId);
  await tab1.waitForSelector('[data-view="delivery"][aria-selected="true"]');

  // (1) Connected `demoCollaboration()` non-401 error: must early-return cleanly with 0 room/view mutation & 0 misleading toast
  allowExpectedDemo400 = true;
  const demoErrRoute = async (route) => {
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: "demo_unavailable_test" }),
    });
  };
  await tab1.route("**/api/studio-demo/ensure", demoErrRoute);
  await tab1.keyboard.press("Control+k");
  await tab1.waitForSelector("#palette[open]");
  await tab1.fill("#paletteInput", "Watch a demo");
  await tab1.click('#paletteList button:has-text("Watch a demo")');
  await tab1.waitForFunction(() => (document.getElementById("toast")?.textContent || "").includes("demo_unavailable_test"), undefined, { timeout: 5_000 });
  await tab1.waitForTimeout(250);
  const afterDemo400 = await tab1.evaluate(() => ({
    deliverySelected: document.querySelector('[data-view="delivery"]')?.getAttribute("aria-selected") === "true",
    urlSearch: location.search,
    toastText: (document.getElementById("toast")?.textContent || "").trim(),
  }));
  await tab1.unroute("**/api/studio-demo/ensure", demoErrRoute);
  allowExpectedDemo400 = false;
  assert.equal(afterDemo400.deliverySelected, true, "harden-check: failed demoCollaboration() must not mutate ui.view");
  assert(afterDemo400.urlSearch.includes(`room=${roomId}`), `harden-check: failed demoCollaboration() mutated URL: ${afterDemo400.urlSearch}`);
  assert(!afterDemo400.toastText.includes("Turn on receiving"), `harden-check: misleading fallback toast popped: ${afterDemo400.toastText}`);

  // (2) In-flight `demoCollaboration()` encountering REAL daemon HTTP 401 -> lock `#offline`, 0 visible `#toast`, 0 text in `#toast`, 0 URL mutation
  allowExpectedRevoke401 = true;
  const revokeBrowserSessionFromDaemon = async () => {
    await owner("/api/owner/disconnect", {});
  };
  const demo401Route = async (route) => {
    await revokeBrowserSessionFromDaemon();
    await route.continue();
  };
  await tab1.route("**/api/studio-demo/ensure", demo401Route);
  await tab1.keyboard.press("Control+k");
  await tab1.waitForSelector("#palette[open]");
  await tab1.fill("#paletteInput", "Watch a demo");
  await tab1.click('#paletteList button:has-text("Watch a demo")');
  await tab1.waitForFunction(() => {
    const offline = document.getElementById("offline");
    const shell = document.getElementById("appShell");
    return offline && !offline.hidden && shell?.inert === true;
  }, undefined, { timeout: 5_000 });
  await tab1.waitForTimeout(350);
  const afterDemo401 = await tab1.evaluate(() => {
    const toastEl = document.getElementById("toast");
    return {
      offlineVisible: !document.getElementById("offline")?.hidden,
      toastVisible: toastEl?.classList.contains("visible") === true,
      toastText: (toastEl?.textContent || "").trim(),
      urlSearch: location.search,
      activeElId: document.activeElement?.id || "",
    };
  });
  await tab1.unroute("**/api/studio-demo/ensure", demo401Route);
  assert.equal(afterDemo401.offlineVisible, true);
  assert.equal(afterDemo401.toastVisible, false, "harden-check: in-flight demoCollaboration() 401 must NOT show #toast over #offline");
  assert.equal(afterDemo401.toastText, "", "harden-check: in-flight demoCollaboration() 401 must leave #toast DOM empty");
  assert.equal(afterDemo401.urlSearch, "", "harden-check: in-flight demoCollaboration() 401 must NOT push room URL after revocation");
  assert.equal(afterDemo401.activeElId, "ownerCode");

  // (3) Re-pair & verify generic `act()` write (session communication toggle) hitting REAL daemon HTTP 401 -> 0 visible `#toast`, 0 text in `#toast`
  const reIssue1 = await owner("/api/owner/issue", {});
  await tab1.fill("#ownerCode", reIssue1.code);
  await tab1.click('#connectOwner button[type="submit"]');
  await tab1.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });
  await tab1.click(`[data-room="${roomId}"]`);
  await tab1.click('[data-view="room"]');
  await tab1.locator(`[data-inspect-session="${sBuilder}"]`).first().click();
  await tab1.waitForSelector(`[data-toggle-session="${sBuilder}"]`, { timeout: 10_000 });
  const act401Route = async (route) => {
    await revokeBrowserSessionFromDaemon();
    await route.continue();
  };
  await tab1.route("**/api/sessions/*/communication", act401Route);
  await tab1.click(`[data-toggle-session="${sBuilder}"]`);
  await tab1.waitForFunction(() => {
    const offline = document.getElementById("offline");
    const shell = document.getElementById("appShell");
    return offline && !offline.hidden && shell?.inert === true;
  }, undefined, { timeout: 5_000 });
  await tab1.unroute("**/api/sessions/*/communication", act401Route);
  await tab1.waitForTimeout(350);
  const afterAct401 = await tab1.evaluate(() => {
    const toastEl = document.getElementById("toast");
    return {
      offlineVisible: !document.getElementById("offline")?.hidden,
      toastVisible: toastEl?.classList.contains("visible") === true,
      toastText: (toastEl?.textContent || "").trim(),
      activeElId: document.activeElement?.id || "",
    };
  });
  allowExpectedRevoke401 = false;
  assert.equal(afterAct401.offlineVisible, true);
  assert.equal(afterAct401.toastVisible, false, "harden-check: generic act() 401 catch must NOT show #toast over #offline");
  assert.equal(afterAct401.toastText, "", "harden-check: generic act() 401 catch must leave #toast DOM empty");
  assert.equal(afterAct401.activeElId, "ownerCode");

  summary.w3UxAdv01d_inflightRevokeAndFailureNoSpuriousToast = {
    afterDemo400,
    afterDemo401,
    afterAct401,
  };

  // Re-pair cleanly for W3-UX-ADV-02
  const reIssue = await owner("/api/owner/issue", {});
  await tab1.fill("#ownerCode", reIssue.code);
  await tab1.click('#connectOwner button[type="submit"]');
  await tab1.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });
  await tab1.click(`[data-room="${roomId}"]`);
  await tab1.waitForFunction((rid) => location.search.includes(`room=${rid}`), roomId);

  // ── W3-UX-ADV-02A: Pure Keyboard WCAG Navigation (`1–4`, Tab/Shift+Tab, Arrow roving, ⌘K/Escape, Confirm Escape) ──
  await tab1.locator("#sessionSearch").focus();
  await tab1.waitForTimeout(100);
  assert.equal(await tab1.evaluate(() => document.getElementById("palette")?.open === true), false, "WCAG 3.2.1: #sessionSearch focus must not open #palette");
  await tab1.keyboard.press("Tab");
  await tab1.keyboard.press("Shift+Tab");
  assert.equal(await tab1.evaluate(() => document.activeElement?.id), "sessionSearch", "Shift+Tab must return focus cleanly");

  // Blur input to test `1`, `2`, `3`, `4` view shortcuts
  await tab1.evaluate(() => document.activeElement?.blur?.());
  const shortcutViews = [];
  for (const [key, expectedView] of [["1", "delivery"], ["2", "room"], ["3", "chat"], ["4", "flow"]]) {
    await tab1.keyboard.press(key);
    await tab1.waitForFunction((v) => document.querySelector(`[data-view="${v}"]`)?.getAttribute("aria-selected") === "true", expectedView);
    shortcutViews.push(expectedView);
  }
  // Roving arrow keys on tablist
  await tab1.locator('[data-view="delivery"]').focus();
  await tab1.keyboard.press("ArrowRight");
  assert.equal(await tab1.evaluate(() => document.activeElement?.getAttribute("data-view")), "room");
  await tab1.keyboard.press("End");
  assert.equal(await tab1.evaluate(() => document.activeElement?.getAttribute("data-view")), "flow");
  await tab1.keyboard.press("Home");
  assert.equal(await tab1.evaluate(() => document.activeElement?.getAttribute("data-view")), "delivery");

  // ⌘K open & Escape close + screenshot of Palette IME
  await tab1.keyboard.press("Control+k");
  await tab1.waitForSelector("#palette[open]");
  const imePalette = await exerciseImeOnElement(tab1, "#paletteInput", "中文命令搜索测试");
  await tab1.screenshot({ path: join(shotDir, "08-w3-keyboard-palette-and-ime.png") });
  await tab1.keyboard.press("Escape");
  await tab1.waitForFunction(() => !document.getElementById("palette")?.open);

  // Confirm dialog Escape focus return (via appearance -> disconnect trigger)
  await tab1.click("[data-appearance]");
  await tab1.waitForSelector("#appearanceDialog[open]");
  await tab1.click("#disconnectOwner");
  await tab1.waitForSelector("#confirmDialog[open]");
  await tab1.keyboard.press("Escape");
  await tab1.waitForFunction(() => !document.getElementById("confirmDialog")?.open);

  // ── W3-UX-ADV-02B: Remaining 4 Chinese IME Surfaces (Delivery Rework, Ask Aside, Composer, Confirm/Name Dialog) ──
  // Surface 2: Delivery Rework / Decision Note
  await tab1.click('[data-view="delivery"]');
  await tab1.waitForSelector('#deliveryInlineWork [data-work-field="note"]', { timeout: 10_000 });
  const imeDelivery = await exerciseImeOnElement(tab1, '#deliveryInlineWork [data-work-field="note"]', "中文验收与返工说明输入法保真");

  // Surface 3: Ask Aside
  await tab1.click('[data-right-tab="aside"]');
  const imeAside = await exerciseImeOnElement(tab1, "#asideInput", "中文只读旁问输入法保真测试", true);

  // Surface 4: Composer
  await tab1.click('[data-view="chat"]');
  const imeComposer = await exerciseImeOnElement(tab1, "#messageInput", "中文主输入框组合键不误发测试", true);
  // Ensure Enter during composition did NOT submit the message
  assert.equal(await tab1.locator("#messageInput").inputValue(), "中文主输入框组合键不误发测试");

  // Surface 5: Confirm / Name Dialog (`#nameDialog` `#nameInput`)
  await tab1.click("#createRoom");
  await tab1.waitForSelector("#nameDialog[open]");
  const imeConfirmName = await exerciseImeOnElement(tab1, "#nameInput", "中文房间命名输入法测试");
  assert.equal(await tab1.evaluate(() => document.getElementById("nameDialog")?.open === true), true, "IME Enter must not submit #nameDialog");
  await tab1.keyboard.press("Escape");
  await tab1.waitForFunction(() => !document.getElementById("nameDialog")?.open);

  // ── ux-check Browser E2E Regression Closure: 3-Order Required-Originals Unlock & Cross-Revision Guard ──
  // Proves: (1) read 2 originals -> fill note -> Accept enables & persists;
  //         (2) fill note -> read 2 originals -> last original IMMEDIATELY enables Accept & persists;
  //         (3) slow cross-revision `onLoaded` NEVER clears newer revision's unread required original!
  await tab1.setViewportSize({ width: 1440, height: 900 });
  await setLocaleAndTheme(tab1, "zh-CN", "dark");
  await tab1.click('[data-view="delivery"]');
  await tab1.waitForSelector("#deliveryView:not([hidden])");

  const seedTwoOriginalWork = async (tag) => {
    const aCalc = storeArtifact(runtime, {
      conversationId: roomId,
      sender: runtime.bus.sessions.get(sBuilder),
      content: Buffer.from(`export const delta = 0.01;\n// ${tag}\n`, "utf8"),
      name: `${tag}-calc.ts`,
      mime: "text/typescript",
    });
    const aEv = storeArtifact(runtime, {
      conversationId: roomId,
      sender: runtime.bus.sessions.get(sBuilder),
      content: Buffer.from(`# Evidence (${tag})\ndelta = 0.01 verified.\n`, "utf8"),
      name: `${tag}-evidence.md`,
      mime: "text/markdown",
    });
    const startedW = await tool("work_start", {
      roomId,
      assignee: sBuilder,
      title: `UXD09 ${tag}`,
      objective: `Verify ux-check dual-order original read unlock (${tag}).`,
      effect: "local",
      completionPolicy: "owner_acceptance",
      requiredItems: [
        { name: "calc", kind: "file" },
        { name: "evidence", kind: "file" },
      ],
      idempotencyKey: `uxd09-start-${tag}`,
    });
    await call(sBuilder, "work_submit", {
      workId: startedW.workId,
      attemptId: startedW.attemptId,
      items: [
        { name: "calc", kind: "file", artifactId: aCalc.id, text: `${tag} calc submitted` },
        { name: "evidence", kind: "file", artifactId: aEv.id, text: `${tag} evidence submitted` },
      ],
      idempotencyKey: `uxd09-sub-${tag}`,
    });
    return startedW;
  };

  // Helper for refreshing Delivery via the collapsed Room ▾ menu (`D3-1`).
  const refreshDelivery = async () => {
    const open = await tab1.evaluate(() => Boolean(document.getElementById("roomMoreMenu")?.open));
    if (!open) await tab1.click("#roomMoreMenu > summary");
    await tab1.click("#dlvRefreshBtn");
  };

  // Order 1: Read both required originals FIRST -> then enter note -> Accept unlocks & commits!
  const uxd09A = await seedTwoOriginalWork("order1");
  await refreshDelivery();
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09A.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09A.workId}"]`).click();
  await tab1.waitForFunction(
    () => (document.getElementById("deliveryInlineWork")?.textContent || "").includes("order1-calc.ts"),
    undefined,
    { timeout: 8_000 },
  );
  await tab1.locator('#deliveryInlineWork [data-work="accept"]').waitFor({ state: "visible", timeout: 8_000 });
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').isDisabled(), true, "ux-check order1: must start disabled with 2 unread originals");
  await tab1.locator('#deliveryInlineWork [data-work="preview"]').nth(0).click();
  await tab1.waitForFunction(() => document.querySelectorAll("#deliveryInlineWork [data-unread-file]").length === 1, undefined, { timeout: 8_000 });
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').isDisabled(), true, "ux-check order1: must stay disabled with 1 unread original");
  await tab1.locator('#deliveryInlineWork [data-work="preview"]').nth(1).click();
  await tab1.waitForFunction(() => document.querySelectorAll("#deliveryInlineWork [data-unread-file]").length === 0, undefined, { timeout: 8_000 });
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').isDisabled(), false, "ux-check order1: must unlock disabled after reading both originals");
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').getAttribute("data-accept-ready"), "false", "ux-check order1: still needs note before ready=true");
  await tab1.fill('#deliveryInlineWork [data-work-field="note"]', "ux-check Order 1 verified both originals before note.");
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').getAttribute("data-accept-ready"), "true", "ux-check order1: ready=true after note");
  await tab1.locator('#deliveryInlineWork [data-work="accept"]').click();
  await tab1.waitForFunction(async () => {
    const btn = document.querySelector('#deliveryInlineWork [data-work="accept"]');
    return !btn;
  }, undefined, { timeout: 8_000 });
  const acceptedA = await tool("work_get", { workId: uxd09A.workId });
  assert.ok(acceptedA.accepted, "ux-check order1: work MUST be accepted on daemon");

  // Order 2: Fill decision note FIRST -> read both required originals (1 via Preview, 1 via Audit chip!) -> IMMEDIATELY unlocks & commits!
  const uxd09B = await seedTwoOriginalWork("order2");
  await refreshDelivery();
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09B.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09B.workId}"]`).click();
  await tab1.waitForFunction(
    () => (document.getElementById("deliveryInlineWork")?.textContent || "").includes("order2-calc.ts"),
    undefined,
    { timeout: 8_000 },
  );
  await tab1.locator('#deliveryInlineWork [data-work="accept"]').waitFor({ state: "visible", timeout: 8_000 });
  await tab1.fill('#deliveryInlineWork [data-work-field="note"]', "ux-check Order 2 note entered before reading originals.");
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').isDisabled(), true, "ux-check order2: must stay disabled while 2 originals unread even with note");
  await tab1.locator('#deliveryInlineWork [data-work="preview"]').nth(0).click();
  await tab1.waitForFunction(() => document.querySelectorAll("#deliveryInlineWork [data-unread-file]").length === 1, undefined, { timeout: 8_000 });
  assert.equal(await tab1.locator('#deliveryInlineWork [data-work="accept"]').isDisabled(), true, "ux-check order2: must stay disabled while 1 original unread");
  // Open 2nd original via Audit panel deliverable card to verify unified markMountedOriginalRead!
  await tab1.locator('#deliveryAuditPanel [data-artifact-group="final"] .dlv-artifact-card').nth(1).click();
  await tab1.waitForFunction(
    () => {
      const btn = document.querySelector('#deliveryInlineWork [data-work="accept"]');
      return btn && !btn.disabled && btn.getAttribute("data-accept-ready") === "true";
    },
    undefined,
    { timeout: 8_000 },
  );
  await tab1.locator('#deliveryInlineWork [data-work="accept"]').click();
  await tab1.waitForFunction(() => !document.querySelector('#deliveryInlineWork [data-work="accept"]'), undefined, { timeout: 8_000 });
  const acceptedB = await tool("work_get", { workId: uxd09B.workId });
  assert.ok(acceptedB.accepted, "ux-check order2: work MUST be accepted immediately after reading last original");

  // Order 3: Cross-revision late `onLoaded` MUST NOT clear newer revision's unread state!
  const uxd09C = await seedTwoOriginalWork("crossrev");
  await refreshDelivery();
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09C.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await tab1.locator(`#deliveryQueue [data-queue-work="${uxd09C.workId}"]`).click();
  await tab1.waitForFunction(
    () => (document.getElementById("deliveryInlineWork")?.textContent || "").includes("crossrev-calc.ts"),
    undefined,
    { timeout: 8_000 },
  );
  await tab1.locator('#deliveryInlineWork [data-work="accept"]').waitFor({ state: "visible", timeout: 8_000 });
  let releaseSlowOpen;
  let slowOpenStarted;
  const slowOpenReady = new Promise((r) => { slowOpenStarted = r; });
  const slowOpenGate = new Promise((r) => { releaseSlowOpen = r; });
  const holdOpenRoute = async (route) => {
    const body = JSON.parse(route.request().postData() || "{}");
    if (body.workId === uxd09C.workId && body.attemptId === uxd09C.attemptId) {
      slowOpenStarted();
      await slowOpenGate;
    }
    await route.continue();
  };
  await tab1.route("**/api/tools/keelbay_work_open", holdOpenRoute);
  await tab1.locator('#deliveryInlineWork [data-work="preview"]').nth(0).click();
  await slowOpenReady;
  // Advance work to revision 2 while rev 1 read is still in-flight!
  const cRev1 = await tool("work_get", { workId: uxd09C.workId });
  await tool("work_revise", {
    workId: uxd09C.workId,
    expectedRevision: cRev1.revision,
    title: "UXD09 crossrev v2",
    objective: "Verify ux-check cross-revision guard (rev 2).",
    completionPolicy: "owner_acceptance",
    step: {
      id: cRev1.steps[0].id,
      title: "Verify ux-check cross-revision guard (rev 2).",
      assignee: sBuilder,
      effect: "local",
      produces: [
        { name: "calc", kind: "file" },
        { name: "evidence", kind: "file" },
      ],
    },
    idempotencyKey: "uxd09-crossrev-rev2",
  });
  const cRev2 = await tool("work_get", { workId: uxd09C.workId });
  assert.equal(cRev2.revision, 2);
  const dRev2 = await tool("work_dispatch", {
    workId: uxd09C.workId,
    expectedRevision: cRev2.revision,
    stepId: cRev2.steps[0].id,
    idempotencyKey: "uxd09-crossrev-d2",
  });
  const aCalcV2 = storeArtifact(runtime, {
    conversationId: roomId,
    sender: runtime.bus.sessions.get(sBuilder),
    content: Buffer.from("export const delta = 0.02;\n// rev2\n", "utf8"),
    name: "crossrev-v2-calc.ts",
    mime: "text/typescript",
  });
  const aEvV2 = storeArtifact(runtime, {
    conversationId: roomId,
    sender: runtime.bus.sessions.get(sBuilder),
    content: Buffer.from("# Evidence rev2\ndelta = 0.02.\n", "utf8"),
    name: "crossrev-v2-evidence.md",
    mime: "text/markdown",
  });
  await call(sBuilder, "work_submit", {
    workId: uxd09C.workId,
    attemptId: dRev2.attemptId,
    items: [
      { name: "calc", kind: "file", artifactId: aCalcV2.id, text: "rev2 calc" },
      { name: "evidence", kind: "file", artifactId: aEvV2.id, text: "rev2 evidence" },
    ],
    idempotencyKey: "uxd09-crossrev-s2",
  });
  await refreshDelivery();
  await tab1.waitForFunction(
    () => (document.getElementById("deliveryInlineWork")?.textContent || "").includes("crossrev-v2-calc.ts"),
    undefined,
    { timeout: 8_000 },
  );
  // Now release the late rev 1 `keelbay_work_open` response and verify rev 2's 2 unread originals & disabled Accept remain untouched!
  releaseSlowOpen();
  await tab1.waitForTimeout(300);
  await tab1.unroute("**/api/tools/keelbay_work_open", holdOpenRoute);
  const crossRevState = await tab1.evaluate(() => ({
    unreadCount: document.querySelectorAll("#deliveryInlineWork [data-unread-file]").length,
    acceptDisabled: Boolean(document.querySelector('#deliveryInlineWork [data-work="accept"]')?.disabled),
  }));
  assert.equal(crossRevState.unreadCount, 2, `ux-check cross-rev late onLoaded must not clear rev 2 unread originals: ${JSON.stringify(crossRevState)}`);
  assert.equal(crossRevState.acceptDisabled, true, "ux-check cross-rev accept must remain disabled on rev 2");

  // ── W3-UX-ADV-02C: 5 Viewports (1440, 768, 720x450 [200%], 390, 320) x EN Light / ZH Dark Visual & Overflow Audit ──
  await tab1.click('[data-view="delivery"]');
  await tab1.waitForSelector("#deliveryView:not([hidden])");

  const viewportMatrix = [
    { name: "en-light-1440", width: 1440, height: 900, lang: "en", theme: "light", shot: "01-w3-delivery-en-light-1440.png" },
    { name: "zh-dark-1440", width: 1440, height: 900, lang: "zh-CN", theme: "dark", shot: "02-w3-delivery-zh-dark-1440.png" },
    { name: "zh-dark-768", width: 768, height: 900, lang: "zh-CN", theme: "dark", shot: "03-w3-tablet-zh-dark-768.png" },
    { name: "zh-dark-zoom200-720x450", width: 720, height: 450, lang: "zh-CN", theme: "dark", shot: "04-w3-zoom200-zh-dark-720x450.png" },
    { name: "en-light-390", width: 390, height: 844, lang: "en", theme: "light", shot: "05-w3-mobile-en-light-390.png" },
    { name: "zh-dark-320", width: 320, height: 568, lang: "zh-CN", theme: "dark", shot: "06-w3-mobile-zh-dark-320.png" },
  ];
  const viewportResults = {};
  for (const vp of viewportMatrix) {
    await tab1.setViewportSize({ width: vp.width, height: vp.height });
    await setLocaleAndTheme(tab1, vp.lang, vp.theme);
    await tab1.waitForTimeout(200);
    const metrics = await tab1.evaluate(() => {
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const text = document.body.innerText || "";
      const hasJargon = /\b(FTS5|KEELBAY_ISOLATED_CODEX_HOME|realAA=|not indexed)\b/.test(text);
      return { overflowPx, hasJargon, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth };
    });
    assert.equal(metrics.overflowPx, 0, `Horizontal overflow on ${vp.name}: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.hasJargon, false, `Engineering jargon found on ${vp.name}`);
    await tab1.screenshot({ path: join(shotDir, vp.shot) });
    viewportResults[vp.name] = metrics;
  }

  // ── QA-R2-REAL-006: Daemon crash/restart on SAME port + SAME workspace preserves multi-line Chinese draft across re-pair while keeping lock screen 0-PII ──
  await tab1.setViewportSize({ width: 1440, height: 900 });
  await setLocaleAndTheme(tab1, "zh-CN", "dark");
  await tab1.click('[data-view="chat"]');
  await tab1.waitForSelector("#messageInput", { state: "visible", timeout: 8_000 });
  const multilineDraft = "第一行：核对万分之五印花税\n第二行：确认边界条件与回退命令";
  await tab1.fill("#messageInput", multilineDraft);
  await tab1.waitForTimeout(100);
  // Abruptly terminate old daemon (no /api/owner/disconnect — simulates `kill -9` + restart on same port & home)
  allowExpectedRevoke401 = true;
  allowExpectedRestartDisconnect = true;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  runtime.modules.close();
  runtime.store.close();
  const restarted = await startServer(port, { web: loadWeb(), seedDemo: true, native: () => [] });
  server = restarted.server;
  runtime = restarted.runtime;
  // Trigger status check / wait for pairing lock screen
  await tab1.waitForFunction(() => {
    const offline = document.getElementById("offline");
    const shell = document.getElementById("appShell");
    return offline && !offline.hidden && shell?.inert === true && !document.getElementById("connectOwner")?.hidden;
  }, undefined, { timeout: 10_000 });
  const lockScreenCheck = await tab1.evaluate((needle) => ({
    composerVal: document.getElementById("messageInput")?.value || "",
    piiOnLockScreen: (document.body.innerText || "").includes(needle),
  }), "核对万分之五印花税");
  assert.equal(lockScreenCheck.composerVal, "", "QA-R2-REAL-006: pairing lock screen must clear DOM #messageInput");
  assert.equal(lockScreenCheck.piiOnLockScreen, false, "QA-R2-REAL-006: pairing lock screen must show 0 draft PII");
  // Re-pair with restarted daemon on same workspace & port -> multi-line Chinese draft restores with lightweight toast!
  const restartIssue = await owner("/api/owner/issue", {});
  await tab1.fill("#ownerCode", restartIssue.code);
  await tab1.click('#connectOwner button[type="submit"]');
  await tab1.waitForSelector("#appShell:not([inert])", { timeout: 15_000 });
  allowExpectedRevoke401 = false;
  allowExpectedRestartDisconnect = false;
  await tab1.click(`[data-room="${roomId}"]`);
  await tab1.click('[data-view="chat"]');
  await tab1.waitForSelector("#messageInput", { state: "visible", timeout: 8_000 });
  const restoredCheck = await tab1.evaluate(() => ({
    composerVal: document.getElementById("messageInput")?.value || "",
    toastText: (document.getElementById("toast")?.textContent || "").trim(),
  }));
  assert.equal(restoredCheck.composerVal, multilineDraft, `QA-R2-REAL-006: multi-line Chinese draft must restore after daemon restart & re-pair: ${JSON.stringify(restoredCheck)}`);
  assert(
    restoredCheck.toastText.includes("未发送草稿已保留") || restoredCheck.toastText.includes("Unsent draft restored"),
    `QA-R2-REAL-006: expected restore toast, got: ${JSON.stringify(restoredCheck)}`,
  );

  const nativeHits = await tab1.evaluate(() => window.__nativeDialogHit || 0);
  assert.equal(nativeHits, 0);

  // ── Round-22 Browser Closure: ux-check (Handoff dedup & human labels), ux-check (Ask aside dedup & exact count), ux-check (First-screen conclusion) ──
  await tab1.setViewportSize({ width: 1440, height: 900 });
  await setLocaleAndTheme(tab1, "zh-CN", "dark");
  const artR22Calc = storeArtifact(runtime, {
    conversationId: roomId,
    sender: runtime.bus.sessions.get(sBuilder),
    content: Buffer.from("export const delta = 0.01;\n", "utf8"),
    name: "calc-order.ts",
    mime: "text/typescript",
  });
  const artR22Ev = storeArtifact(runtime, {
    conversationId: roomId,
    sender: runtime.bus.sessions.get(sBuilder),
    content: Buffer.from("Verified delta = 0.01; limit: local test only.\n", "utf8"),
    name: "evidence-order.md",
    mime: "text/markdown",
  });
  const r22Plan = await tool("plan_set", {
    roomId,
    title: "订单参数核算与独立复核",
    objective: "实现 calc-order.ts 与 evidence-order.md，并完成独立复核给出业务结论与限制。",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [
      {
        id: "impl",
        title: "实现订单参数",
        assignee: sBuilder,
        effect: "local",
        produces: [
          { name: "calc_order", kind: "file" },
          { name: "evidence_order", kind: "file" },
        ],
      },
      {
        id: "review",
        title: "独立复核",
        assignee: sReviewer,
        effect: "local",
        reviewMode: "independent",
        requireInputReview: true,
        dependsOn: ["impl"],
        inputs: [
          { stepId: "impl", item: "calc_order", review: "quoted" },
          { stepId: "impl", item: "evidence_order", review: "quoted" },
        ],
        produces: ["review_order_md"],
      },
    ],
    idempotencyKey: "r22-uxd-plan",
  });
  const r22D1 = await tool("work_dispatch", {
    workId: r22Plan.workId,
    expectedRevision: r22Plan.revision,
    stepId: "impl",
    idempotencyKey: "r22-uxd-d1",
  });
  await call(sBuilder, "work_submit", {
    workId: r22Plan.workId,
    attemptId: r22D1.attemptId,
    items: [
      { name: "calc_order", kind: "file", artifactId: artR22Calc.id, text: "已提交 calc-order.ts" },
      { name: "evidence_order", kind: "file", artifactId: artR22Ev.id, text: "已提交 evidence-order.md" },
    ],
    idempotencyKey: "r22-uxd-s1",
  });
  const r22W1 = await tool("work_get", { workId: r22Plan.workId });
  const r22CalcRef = r22W1.steps[0].attempt.items[0].ref;
  const r22EvRef = r22W1.steps[0].attempt.items[1].ref;
  const r22CalcHash = r22W1.steps[0].attempt.items[0].contentHash;
  const r22EvHash = r22W1.steps[0].attempt.items[1].contentHash;
  const r22D2 = await tool("work_dispatch", {
    workId: r22Plan.workId,
    expectedRevision: r22W1.revision,
    stepId: "review",
    idempotencyKey: "r22-uxd-d2",
  });
  for (const ref of [r22CalcRef, r22EvRef]) {
    await call(sReviewer, "work_open", { workId: r22Plan.workId, attemptId: r22D2.attemptId, ref, offset: 0, format: "text" });
  }
  await call(sReviewer, "work_submit", {
    workId: r22Plan.workId,
    attemptId: r22D2.attemptId,
    consumed: [r22CalcRef, r22EvRef],
    changeRequests: [],
    attestations: [
      { ref: r22CalcRef, contentHash: r22CalcHash, verdict: "confirmed" },
      { ref: r22EvRef, contentHash: r22EvHash, verdict: "confirmed" },
    ],
    items: [{ name: "review_order_md", text: "核心结论：delta=0.01 已核对准确；限制：仅完成本地静态验证，未做外部传输。" }],
    idempotencyKey: "r22-uxd-s2",
  });

  await tab1.click('[data-view="delivery"]');
  await tab1.waitForSelector("#deliveryView:not([hidden])");
  await refreshDelivery();
  await tab1.locator(`#deliveryQueue [data-queue-work="${r22Plan.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await tab1.locator(`#deliveryQueue [data-queue-work="${r22Plan.workId}"]`).click();
  await tab1.waitForSelector("[data-review-conclusion-summary]", { state: "visible", timeout: 8_000 });

  const r22Dom = await tab1.evaluate(() => {
    const conclusionEl = document.querySelector("[data-review-conclusion-summary]");
    const auditPanel = document.getElementById("deliveryAuditPanel");
    const handoffPanel = document.getElementById("deliveryHandoffPanel");
    const attChips = [...(auditPanel?.querySelectorAll(".dlv-att-chip") ?? [])].map((el) => el.textContent?.trim() || "");
    const briefOrigChips = [...(handoffPanel?.querySelectorAll("[data-brief-orig]") ?? [])].map((el) => ({
      text: el.textContent?.trim() || "",
      roles: el.getAttribute("data-orig-roles") || "",
    }));
    const briefDeliveriesText = [...(handoffPanel?.querySelectorAll(".dlv-brief-row.authoritative") ?? [])].map(
      (el) => el.textContent?.trim() || "",
    );
    const conclusionRect = conclusionEl?.getBoundingClientRect();
    const mdBtnRect = document.getElementById("dlvOpenMdBtn")?.getBoundingClientRect();
    return {
      conclusionText: conclusionEl?.textContent?.trim() || "",
      conclusionAboveMdBtn: Boolean(conclusionRect && mdBtnRect && conclusionRect.top < mdBtnRect.top),
      attChips,
      briefHeader: handoffPanel?.querySelector(".dlv-brief-group h4:last-of-type")?.textContent?.trim() || "",
      briefOrigChips,
      briefDeliveriesText,
      handoffText: handoffPanel?.textContent || "",
    };
  });
  // ux-check: Reviewer business conclusion & limits directly visible above Audit Markdown actions + named attestation chips!
  assert(r22Dom.conclusionText.includes("delta=0.01"), `ux-check: expected delta=0.01 in first-screen conclusion: ${r22Dom.conclusionText}`);
  assert(r22Dom.conclusionText.includes("未做外部传输"), `ux-check: expected limitation in first-screen conclusion: ${r22Dom.conclusionText}`);
  assert.equal(r22Dom.conclusionAboveMdBtn, true, "ux-check: conclusion card must render above Audit Markdown button");
  assert(r22Dom.attChips.some((t) => t.includes("calc-order.ts")), `ux-check: expected named calc-order.ts attestation chip, got: ${JSON.stringify(r22Dom.attChips)}`);
  assert(r22Dom.attChips.some((t) => t.includes("evidence-order.md")), `ux-check: expected named evidence-order.md attestation chip, got: ${JSON.stringify(r22Dom.attChips)}`);
  assert.equal(r22Dom.attChips.some((t) => t === "✓ Attested" || t === "✓ 引用确认"), false, `ux-check: unnamed attestation chip found: ${JSON.stringify(r22Dom.attChips)}`);
  // ux-check: Handoff brief deduplicates 5 -> 3 unique originals with combined impl,review roles, human status & readable filename!
  assert.equal(r22Dom.briefOrigChips.length, 3, `ux-check: expected 3 unique requiredOriginals, got: ${JSON.stringify(r22Dom.briefOrigChips)}`);
  assert.equal(r22Dom.briefOrigChips[0].roles, "impl,review", `ux-check: expected merged impl,review roles: ${JSON.stringify(r22Dom.briefOrigChips)}`);
  assert.equal(r22Dom.briefOrigChips[1].roles, "impl,review", `ux-check: expected merged impl,review roles: ${JSON.stringify(r22Dom.briefOrigChips)}`);
  assert(r22Dom.briefOrigChips[2].text.includes("review-order.md"), `ux-check: expected humanized review-order.md, got: ${JSON.stringify(r22Dom.briefOrigChips[2])}`);
  assert.equal(r22Dom.briefDeliveriesText.some((t) => /\bvalid\b/.test(t)), false, `ux-check: raw 'valid' leaked in deliveries: ${JSON.stringify(r22Dom.briefDeliveriesText)}`);
  assert.equal(r22Dom.briefDeliveriesText.some((t) => t.includes("review_order_md")), false, `ux-check: raw 'review_order_md' leaked in deliveries: ${JSON.stringify(r22Dom.briefDeliveriesText)}`);

  // ux-check: Ask aside deduplicates calc-order.ts / evidence-order.md with combined role badges & exact unique count!
  await tab1.click("#asideQuickBtn");
  await tab1.waitForSelector("#asideInput", { state: "visible", timeout: 8_000 });
  await tab1.fill("#asideInput", "delta 值是多少，请直接给结论、原件依据和限制");
  await tab1.click("#asideSubmit");
  await tab1.waitForSelector("#asideResult .aside-cite-card", { state: "visible", timeout: 8_000 });
  const r22Aside = await tab1.evaluate(() => {
    const cards = [...document.querySelectorAll("#asideResult .aside-cite-card")].map((el) => ({
      ref: el.getAttribute("data-aside-cite-ref") || "",
      roles: el.getAttribute("data-aside-cite-roles") || "",
      title: el.querySelector(".aside-cite-head b")?.textContent?.trim() || "",
    }));
    const heading = document.querySelector("#asideResult .aside-citations h4")?.textContent?.trim() || "";
    const body = document.querySelector("#asideResult .aside-answer-body")?.textContent?.trim() || "";
    return { cards, heading, body };
  });
  const calcAsideCards = r22Aside.cards.filter((c) => c.title === "calc-order.ts");
  assert.equal(calcAsideCards.length, 1, `ux-check: calc-order.ts must appear exactly once in Ask aside, got: ${JSON.stringify(r22Aside.cards)}`);
  assert.equal(calcAsideCards[0].roles, "impl,review", `ux-check: calc-order.ts must merge impl,review roles, got: ${JSON.stringify(calcAsideCards[0])}`);
  assert(r22Aside.heading.includes(`(${r22Aside.cards.length})`), `ux-check: citation heading count must match unique cards (${r22Aside.cards.length}), got: ${r22Aside.heading}`);
  assert(r22Aside.body.includes(`${r22Aside.cards.length} 份授权来源`), `ux-check: summary source count must match unique cards (${r22Aside.cards.length}), got: ${r22Aside.body}`);

  await tab1.screenshot({ path: join(shotDir, "09-r22-conclusion-handoff-aside-zh-dark-1440.png") });

  assert.equal(pageErrors.length, 0, `pageErrors: ${pageErrors.join("; ")}`);
  assert.equal(consoleErrors.length, 0, `consoleErrors: ${consoleErrors.join("; ")}`);
  assert.equal(unhandled5xx.length, 0, `unhandled5xx: ${unhandled5xx.join("; ")}`);
  assert.equal(nativeDialogCalls.length, 0, `nativeDialogCalls: ${nativeDialogCalls.join("; ")}`);

  summary.w3UxAdv02_keyboardImeAndViewports = {
    shortcutViews,
    imeSurfaces: {
      palette: imePalette,
      deliveryRework: imeDelivery,
      askAside: imeAside,
      composer: imeComposer,
      confirmNameDialog: imeConfirmName,
    },
    viewportResults,
  };
  summary.pageErrors = pageErrors;
  summary.consoleErrors = consoleErrors;
  summary.unhandled5xx = unhandled5xx;
  summary.nativeDialogCalls = nativeDialogCalls;
  summary.ok = true;

  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  runtime.modules.close();
  runtime.store.close();
}
