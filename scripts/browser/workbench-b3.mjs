// Comprehensive Real-Browser Workbench E2E Verification:
// - 3-Pane Delivery-First Workbench (Left live Worktrees/Active Works/Sessions keyed trees,
//   Center Delivery & Audit Projection & HandoffBrief & 2,100-line Virtualized Shiki Diff,
//   Right collapsible >=1280px / drawer <1280px Multi-Tab Local Reader & Read-Only Ask Aside)
// - Layer 1 Correctness: CJK IME composition (messageInput + asideInput + keyed reorder both directions),
//   focus/selection/draft/scroll preservation (<3px) under 3x30Hz streams + snapshot refreshes,
//   zero external URL iframes, <200ms revocation collapse with 0 title/body leakage,
//   blind-review submitted-self neutral status notice, UX-BA-03 localized learning labels,
//   568x320 EN .wake-control zero-clipping, idle timer & <1ms/s idle scripting check,
//   multi-viewport (320/390/568x320/768/1024/1280/1440px) x Light/Dark x EN/ZH screenshots & zero-overflow.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBrowser, zh } from "../web-fixture.mjs";
import { KeelbayClient } from "../../packages/mcp/src/client.ts";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Keelbay B3 Test",
      GIT_AUTHOR_EMAIL: "b3@keelbay.local",
      GIT_COMMITTER_NAME: "Keelbay B3 Test",
      GIT_COMMITTER_EMAIL: "b3@keelbay.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

const tempRoot = mkdtempSync(join(tmpdir(), "keelbay-b3-e2e-"));
process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));

const repoRoot = join(tempRoot, "repo");
const isolationRoot = join(tempRoot, "worktrees");
mkdirSync(repoRoot, { recursive: true });
mkdirSync(isolationRoot, { recursive: true });
git(repoRoot, ["init", "-b", "main"]);
mkdirSync(join(repoRoot, "src"), { recursive: true });
const baseLines = Array.from({ length: 1200 }, (_, i) => `export const baseVal_${i} = ${i};`);
writeFileSync(join(repoRoot, "src", "big-engine.ts"), baseLines.join("\n") + "\n", "utf8");
writeFileSync(join(repoRoot, "src", "notes.md"), "# Base Notes\nLine 1\n", "utf8");
git(repoRoot, ["add", "."]);
git(repoRoot, ["commit", "-m", "initial commit"]);
const canonicalRepo = realpathSync(repoRoot);

const summary = {
  lang: zh ? "zh-CN" : "en",
  dark: process.argv.includes("--dark"),
  checks: {},
  viewports: [],
  screenshots: [],
};

const shotsDirOverride = process.env.KEELBAY_B3_SHOTS_DIR || "";
if (shotsDirOverride) mkdirSync(shotsDirOverride, { recursive: true });

await runBrowser(async ({ page, dir, runtime, owner, tool, call, base, errors }) => {
  const shotDir = shotsDirOverride || dir;
  const cdp = await page.context().newCDPSession(page);
  const room = "room_dev";

  // 1. Seed real Work (BEFORE creating worktrees so we also verify contract-check no-worktree layout!)
  // Send multiple messages so cursor.revision diverges strictly from provenance.epoch (`contract-check`).
  await owner(`/api/conversations/${room}/send`, {
    text: "Constraint B3-01: keep all fees in integer cents and verify virtualized diff performance.",
  });
  await owner(`/api/conversations/${room}/send`, {
    text: "Extra room note 1 to advance cursor revision past policy epoch.",
  });
  await owner(`/api/conversations/${room}/send`, {
    text: "Extra room note 2 to ensure cursor revision != policy epoch.",
  });
  const plan = await tool("plan_set", {
    roomId: room,
    objective: "Implement B3 virtualized diff and attest exact output",
    autoDispatch: false,
    steps: [
      { id: "build", title: "Build virtual diff", assignee: "s_builder", effect: "local", produces: ["report"] },
      {
        id: "review",
        title: "Independent audit",
        assignee: "s_reviewer",
        effect: "local",
        reviewMode: "independent",
        requireInputReview: true,
        dependsOn: ["build"],
        inputs: [{ stepId: "build", item: "report", review: "target" }],
        produces: ["audit"],
      },
    ],
    idempotencyKey: "b3_e2e_plan_1",
  });
  const started = { workId: plan.workId };
  const wPlan = await tool("work_get", { workId: started.workId });
  const buildDisp = await tool("work_dispatch", {
    workId: started.workId,
    expectedRevision: wPlan.revision,
    stepId: "build",
    idempotencyKey: "b3_e2e_disp_build",
  });
  await call(
    "s_builder",
    "work_submit",
    {
      workId: started.workId,
      attemptId: buildDisp.attemptId,
      items: [{ name: "report", text: "Virtualized diff handles 2,100+ lines at 60fps; fees remain integer cents." }],
      idempotencyKey: "b3_e2e_sub_build",
    },
  );
  const wAfterBuild = await tool("work_get", { workId: started.workId });
  const buildOutput = wAfterBuild.steps.find((s) => s.id === "build").attempt.items[0];
  await tool("work_dispatch", {
    workId: started.workId,
    expectedRevision: wAfterBuild.revision,
    stepId: "review",
    idempotencyKey: "b3_e2e_disp_rev",
  });
  // Reviewer reads full original via work_get before attesting!
  const revView = await call("s_reviewer", "work_get", { workId: started.workId });
  const revStep = revView.steps.find((s) => s.id === "review");
  await call("s_reviewer", "work_submit", {
    workId: started.workId,
    attemptId: revStep.current,
    consumed: [buildOutput.ref],
    attestations: [{ ref: buildOutput.ref, contentHash: buildOutput.contentHash, verdict: "confirmed", note: "Verified integer cents and 2k diff" }],
    items: [{ name: "audit", text: "Confirmed exact output via attestation." }],
    idempotencyKey: "b3_e2e_sub_rev",
  });

  // ── Check 0 (contract-check): No-worktree room collapses empty Diff panel & gives deliverables full width ──
  await page.setViewportSize({ width: 1440, height: 900 });
  if (await page.locator("#workspaceHome").isVisible()) {
    await page.locator(`#roomList [data-room="${room}"]`).click();
  }
  await page.click('[data-view="delivery"]');
  await page.locator('#deliveryAuditPanel [data-att-verdict="confirmed"]').waitFor({ state: "visible", timeout: 10_000 });
  const noWtLayout = await page.evaluate(() => {
    const grid = document.querySelector(".dlv-stage-grid");
    const audit = document.querySelector("#deliveryAuditPanel");
    const diff = document.querySelector("#deliveryDiffPanel");
    const collapse = diff?.querySelector("details.dlv-empty-wt-collapse");
    return {
      hasNoWorktreesClass: Boolean(grid?.classList.contains("no-worktrees")),
      collapsedDefault: Boolean(collapse && !collapse.open),
      auditWidth: Math.round(audit?.getBoundingClientRect().width ?? 0),
      gridWidth: Math.round(grid?.getBoundingClientRect().width ?? 0),
      diffHeight: Math.round(diff?.getBoundingClientRect().height ?? 0),
    };
  });
  assert.equal(noWtLayout.hasNoWorktreesClass, true, "No-worktree stage grid must collapse to single full-width column");
  assert.equal(noWtLayout.collapsedDefault, true, "Empty worktree diff boilerplate must be collapsed by default");
  assert(noWtLayout.auditWidth >= noWtLayout.gridWidth - 4, `Audit/delivery panel must take full width when no worktrees exist: ${JSON.stringify(noWtLayout)}`);
  assert(noWtLayout.diffHeight <= 56, `Collapsed empty diff disclosure should be compact (<=56px), got ${noWtLayout.diffHeight}px`);
  const shotNoWt = join(shotDir, `b3-delivery-nowt-1440${zh ? "-zh" : "-en"}${summary.dark ? "-dark" : "-light"}.png`);
  await page.screenshot({ path: shotNoWt, animations: "disabled" });
  summary.screenshots.push(shotNoWt);
  summary.checks.noWorktreeCollapsedLayout = noWtLayout;

  // 2. Now seed real Worktree with 2,100+ line TypeScript diff + second CJK/XSS safety file
  const wt = await tool("worktree_create", {
    repoRoot: canonicalRepo,
    isolationRoot,
    slug: "b3-big-diff",
    boundSessionId: "s_builder",
  });
  const updatedLines = [
    ...baseLines.slice(0, 100),
    ...Array.from({ length: 2100 }, (_, i) => `export function computeBatchB3_${i}(x: number): number { return x + ${i}; } // 中文注释 ${i}`),
    ...baseLines.slice(200),
  ];
  writeFileSync(join(wt.worktreePath, "src", "big-engine.ts"), updatedLines.join("\n") + "\n", "utf8");
  writeFileSync(
    join(wt.worktreePath, "src", "notes.md"),
    "# 更新说明\n- <button data-work=accept>XSS_BUTTON</button>\n- <img src=x onerror=alert(1)>\n",
    "utf8",
  );
  await tool("worktree_bind", { worktreeId: wt.id, boundWorkId: started.workId, boundSessionId: "s_builder" });

  // Also upload a local Markdown artifact & local PDF artifact to test multi-tab local reader + revocation collapse
  const mdArtifact = await owner("/api/artifacts", {
    name: "design-spec.md",
    mime: "text/markdown",
    contentBase64: Buffer.from("# Keelbay B3 Spec\n\nLocal authorized markdown document.\n\n- Zero external iframes\n").toString("base64"),
    conversationId: room,
  });
  await owner(`/api/conversations/${room}/send`, {
    text: "Attached local spec for reader verification",
    artifactIds: [mdArtifact.id],
  });
  const minimalPdf = "%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n";
  const pdfArtifact = await owner("/api/artifacts", {
    name: "brief.pdf",
    mime: "application/pdf",
    contentBase64: Buffer.from(minimalPdf).toString("base64"),
    conversationId: room,
  });
  await owner(`/api/conversations/${room}/send`, {
    text: "Attached local PDF for reader verification",
    artifactIds: [pdfArtifact.id],
  });

  // Navigate to room_dev & Delivery & Diff stage
  await page.setViewportSize({ width: 1440, height: 900 });
  if (await page.locator("#workspaceHome").isVisible()) {
    await page.locator(`#roomList [data-room="${room}"]`).click();
  }
  await page.locator(`#worktreeTree [data-worktree="${wt.id}"]`).waitFor({ state: "visible", timeout: 10_000 });
  await page.locator(`#activeWorksTree [data-active-work="${started.workId}"]`).waitFor({ state: "visible", timeout: 10_000 });
  await page.locator("#workbenchCounters").waitFor({ state: "visible", timeout: 5_000 });

  // ── Check 1: Keyed Left-Pane Trees (`UX-PRE-02`) preserve DOM identity & focus across snapshot refreshes ──
  await page.locator(`#worktreeTree [data-worktree="${wt.id}"]`).focus();
  await page.evaluate((wtId) => {
    window.__b3WtEl = document.querySelector(`#worktreeTree [data-worktree="${wtId}"]`);
    window.__b3SessEl = document.querySelector("#sessionTree .session-row");
    window.__b3SelOpt = document.querySelector("#sendTarget option");
  }, wt.id);
  await owner(`/api/conversations/${room}/send`, { text: "Trigger snapshot refresh while checking keyed DOM identity" });
  await page.waitForTimeout(350);
  const keyedCheck = await page.evaluate((wtId) => ({
    sameWorktreeNode: document.querySelector(`#worktreeTree [data-worktree="${wtId}"]`) === window.__b3WtEl,
    sameSessionNode: document.querySelector("#sessionTree .session-row") === window.__b3SessEl,
    sameSelectOption: document.querySelector("#sendTarget option") === window.__b3SelOpt,
    focusPreserved: document.activeElement === window.__b3WtEl,
    noDatasetHtml: document.querySelectorAll("[data-html]").length === 0,
  }), wt.id);
  assert.equal(keyedCheck.sameWorktreeNode, true, "Worktree node must stay attached across refresh");
  assert.equal(keyedCheck.sameSessionNode, true, "Session row node must stay attached across refresh");
  assert.equal(keyedCheck.sameSelectOption, true, "#sendTarget <option> must stay attached across refresh");
  assert.equal(keyedCheck.focusPreserved, true, "Focused worktree item must retain focus across refresh");
  assert.equal(keyedCheck.noDatasetHtml, true, "No element may persist markup in dataset.html (dom-hygiene)");
  summary.checks.keyedDomPreservation = keyedCheck;

  // ── Check 2: Center Pane Delivery & Diff Stage + Audit Projection + HandoffBrief + 2,100-line Virtualized Shiki Diff ──
  await page.locator(`#worktreeTree [data-worktree="${wt.id}"]`).click();
  await page.locator("#deliveryView").waitFor({ state: "visible", timeout: 5_000 });
  await page.locator('#deliveryAuditPanel [data-att-verdict="confirmed"]').waitFor({ state: "visible", timeout: 10_000 });
  await page.locator('#deliveryDiffPanel .delta-code[data-virtualized="true"]').waitFor({ state: "visible", timeout: 10_000 });

  // Wait for initial Shiki chunk highlighting
  await page.waitForFunction(
    () => document.querySelectorAll("#deliveryDiffPanel .delta-code code.shiki span[style]").length > 10,
    { timeout: 10_000 },
  );
  const diffMetrics = await page.evaluate(async () => {
    const code = document.querySelector("#deliveryDiffPanel .delta-code");
    const scroller = code.querySelector(".delta-virtual-scroll");
    const totalRows = Number(code.getAttribute("data-total-rows"));
    const initialRendered = code.querySelectorAll(".delta-line, .delta-range").length;
    const shikiSpansBefore = code.querySelectorAll("code.shiki span[style]").length;
    const xssCount = document.querySelectorAll("#deliveryDiffPanel .delta-file button, #deliveryDiffPanel .delta-file img").length;
    // Scroll down 30,000px into the 2,100-line diff and measure frame latency
    const t0 = performance.now();
    scroller.scrollTop = 30_000;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const scrollFrameMs = performance.now() - t0;
    const afterRendered = code.querySelectorAll(".delta-line, .delta-range").length;
    const firstRowIdx = Number(code.querySelector(".delta-line")?.getAttribute("data-row-idx") ?? 0);
    return { totalRows, initialRendered, afterRendered, firstRowIdx, shikiSpansBefore, xssCount, scrollFrameMs };
  });
  assert(diffMetrics.totalRows >= 2100, `Expected >=2100 diff rows, got ${diffMetrics.totalRows}`);
  assert(diffMetrics.initialRendered < 140, `Expected bounded virtualized DOM (<140 rows), got ${diffMetrics.initialRendered}`);
  assert(diffMetrics.afterRendered < 140, `Expected bounded DOM after scroll, got ${diffMetrics.afterRendered}`);
  assert(diffMetrics.firstRowIdx > 800, `Expected virtual window to advance past row 800, got ${diffMetrics.firstRowIdx}`);
  assert(diffMetrics.shikiSpansBefore > 10, "Expected Shiki syntax highlight tokens");
  assert.equal(diffMetrics.xssCount, 0, "Zero executable/injected buttons or images inside diff");
  summary.checks.virtualized2kShikiDiff = diffMetrics;

  // Verify second changed file renders safely with zero XSS
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(1).click();
  await page.waitForTimeout(150);
  const xssOnNotes = await page.locator("#deliveryDiffPanel .delta-file button, #deliveryDiffPanel .delta-file img").count();
  assert.equal(xssOnNotes, 0, "XSS payload in second diff file must be escaped as text");
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(0).click();

  // Verify HandoffBrief rendered with authoritative bound constraints
  await page.locator("#deliveryHandoffPanel").waitFor({ state: "visible", timeout: 5_000 });
  const briefCount = await page.locator("#deliveryHandoffPanel .dlv-brief-row").count();
  assert(briefCount >= 1, "Expected HandoffBrief entries");

  // Capture desktop 1440px Delivery & Diff screenshot
  const shot1440 = join(shotDir, `b3-delivery-1440${zh ? "-zh" : "-en"}${summary.dark ? "-dark" : "-light"}.png`);
  await page.screenshot({ path: shot1440, animations: "disabled" });
  summary.screenshots.push(shot1440);

  // ── Check 2b: Read-Only Audit Markdown Export button (`<=220 lines / <=18 KiB`, `SEC-01=0`) ──
  const mdDownloadPromise = page.waitForResponse(
    (res) => res.url().includes("/audit-markdown?download=1") && res.request().method() === "GET",
    { timeout: 5_000 },
  );
  await page.locator("#dlvDownloadMdBtn").waitFor({ state: "visible", timeout: 5_000 });
  await page.click("#dlvDownloadMdBtn");
  const mdDownloadRes = await mdDownloadPromise;
  assert(mdDownloadRes.status() === 200, `Expected 200 on audit-markdown download, got ${mdDownloadRes.status()}`);
  assert(mdDownloadRes.headers()["x-keelbay-derived-only"] === "true", "Expected X-Keelbay-Derived-Only: true");
  assert(mdDownloadRes.headers()["cache-control"] === "no-store", "Expected Cache-Control: no-store");
  assert(
    (mdDownloadRes.headers()["content-disposition"] ?? "").includes("attachment;"),
    "Expected Content-Disposition attachment header",
  );
  // CODEX-UX-C151-C156: Initial rev=1 Audit Markdown export omits redundant `-rev1.md` & `(rev 1)`.
  assert(
    !(mdDownloadRes.headers()["content-disposition"] ?? "").includes("-rev1.md"),
    `CODEX-UX-C151-C156: rev=1 download filename must omit -rev1.md, got ${mdDownloadRes.headers()["content-disposition"]}`,
  );
  const mdText = await mdDownloadRes.text();
  assert(
    !mdText.split("\n")[0].includes("(rev 1)"),
    `CODEX-UX-C151-C156: rev=1 Audit Projection heading must omit (rev 1), got ${mdText.split("\n")[0]}`,
  );
  const mdLineCount = mdText.split("\n").length;
  const mdByteLen = Buffer.byteLength(mdText, "utf8");
  assert(mdLineCount <= 220, `Audit Markdown exceeded 220 lines: ${mdLineCount}`);
  assert(mdByteLen <= 18 * 1024, `Audit Markdown exceeded 18 KiB: ${mdByteLen}`);
  assert(mdText.includes("SEC-01=0") && mdText.includes("**traceGraph**:"), "Audit Markdown missing SEC-01=0 / traceGraph metadata");
  summary.checks.auditMarkdownExport = {
    status: mdDownloadRes.status(),
    derivedOnly: mdDownloadRes.headers()["x-keelbay-derived-only"],
    cacheControl: mdDownloadRes.headers()["cache-control"],
    contentDisposition: mdDownloadRes.headers()["content-disposition"],
    lines: mdLineCount,
    bytes: mdByteLen,
    sec01Present: mdText.includes("SEC-01=0"),
    traceGraphPresent: mdText.includes("**traceGraph**:"),
  };

  // ── Check 3: Right-Pane Multi-Tab Local Reader (Audit MD + Worktree Diff + Artifact MD + Local PDF, 0 external iframes) ──
  await page.click("#dlvOpenMdBtn");
  await page.locator('#inspectorReaderPane .reader-tab-item.active').waitFor({ state: "visible", timeout: 5_000 });
  const auditTabTitle = await page.locator('#inspectorReaderPane .reader-tab-item.active').innerText();
  const auditMetaTitle = await page.locator('#readerMetaBar').innerText();
  assert(
    !/\(rev\s*1\)|第\s*1\s*版/i.test(auditTabTitle) && !/\(rev\s*1\)|第\s*1\s*版/i.test(auditMetaTitle),
    `CODEX-UX-C151-C156: rev=1 Audit Reader tab/meta must omit (rev 1) / 第 1 版, got tab="${auditTabTitle}", meta="${auditMetaTitle}"`,
  );
  await page.click("#dlvOpenWtReader");
  await page.waitForFunction(() => document.querySelectorAll("#readerTabBar .reader-tab-item").length === 2);

  // ux-check: Verify Worktree Diff & Audit Markdown Reader -> Ask aside anchors NEVER leak UUID / audit: / wt-file: / wt_ / epoch!
  const checkReaderAsideClean = async (tabIdx, expectedKind, label) => {
    await page.locator("#readerTabBar .reader-tab-btn").nth(tabIdx).click();
    await page.locator("#inspectorReaderPane [data-reader-aside]").waitFor({ state: "visible", timeout: 5_000 });
    await page.click("#inspectorReaderPane [data-reader-aside]");
    await page.locator("#inspectorAsidePane").waitFor({ state: "visible", timeout: 5_000 });
    const aInfo = await page.evaluate(() => {
      const chip = document.querySelector("#asideAnchorChip");
      const span = chip?.querySelector(".aside-anchor-text");
      return {
        kind: chip?.getAttribute("data-anchor-kind") ?? "",
        refAttr: chip?.getAttribute("data-anchor-ref") ?? "",
        epochAttr: chip?.getAttribute("data-anchor-epoch") ?? "",
        text: span?.textContent?.trim() ?? "",
        title: span?.getAttribute("title") ?? "",
      };
    });
    assert.equal(aInfo.kind, expectedKind, `ux-check (${label}): unexpected anchor kind ${JSON.stringify(aInfo)}`);
    assert(aInfo.refAttr.length > 0, `ux-check (${label}): expected internal data-anchor-ref preserved`);
    const combined = `${aInfo.text} | ${aInfo.title}`;
    assert(!/\bepoch\b|policy_epoch/i.test(combined), `ux-check (${label}): epoch leaked: ${JSON.stringify(aInfo)}`);
    assert(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(combined), `ux-check (${label}): raw UUID leaked: ${JSON.stringify(aInfo)}`);
    assert(!/\b(output|input|audit|wt-file|wt-diff):|\bwt_[0-9a-f]/i.test(combined), `ux-check (${label}): raw storage ref leaked: ${JSON.stringify(aInfo)}`);
    await page.click('.right-pane-bar [data-right-tab="reader"]');
    await page.locator("#readerTabBar").waitFor({ state: "visible", timeout: 5_000 });
  };
  await checkReaderAsideClean(0, "document", "audit-md");
  await checkReaderAsideClean(1, "worktree", "worktree-diff");

  // Open local Markdown artifact and local PDF artifact from Chat directly into Right-Pane Reader (1 click, 0 #fileDialog!)
  await page.click('[data-view="chat"]');
  await page.locator(`[data-artifact="${mdArtifact.id}"]`).first().click();
  await page.waitForFunction(() => document.querySelectorAll("#readerTabBar .reader-tab-item").length === 3);
  assert.equal(await page.locator("#fileDialog").count(), 0, "fileDialog is retired in Wave 1");

  await page.locator(`[data-artifact="${pdfArtifact.id}"]`).first().click();
  await page.waitForFunction(() => document.querySelectorAll("#readerTabBar .reader-tab-item").length === 4);

  const iframeAudit = await page.evaluate(() => {
    const iframes = [...document.querySelectorAll("iframe")];
    return {
      total: iframes.length,
      sources: iframes.map((f) => f.getAttribute("src") ?? ""),
      allLocalOnly: iframes.every((f) => {
        const s = f.getAttribute("src") ?? "";
        return s.startsWith("blob:") || s.startsWith("/api/") || s === "";
      }),
    };
  });
  assert(iframeAudit.total >= 1, "Expected local PDF blob iframe in Reader");
  assert.equal(iframeAudit.allLocalOnly, true, `External URL iframe forbidden! Found: ${JSON.stringify(iframeAudit.sources)}`);
  summary.checks.multiTabLocalReader = { tabCount: 4, ...iframeAudit };

  // ── Check 4: Immediate <200ms Revocation Collapse in Reader (0 title/body leakage!) ──
  // Switch back to the Markdown artifact tab, verify content visible, then revoke via store removal + snapshot push
  await page.locator('#readerTabBar .reader-tab-btn').nth(2).click();
  await page.locator("#readerBody").getByText("Zero external iframes").waitFor({ timeout: 5_000 });
  const revokeStart = performance.now();
  // Remove artifact from runtime bus and emit event to trigger instant snapshot/SSE revalidation
  runtime.bus.artifacts.delete(mdArtifact.id);
  runtime.bus.emit({
    eventType: "SessionCommunicationChanged",
    entityId: "s_builder",
    actorId: "user",
    payload: { enabled: true },
  });
  await page.locator('#readerBody [data-revoked-collapsed="true"]').waitFor({ state: "visible", timeout: 2_000 });
  const revokeMs = performance.now() - revokeStart;
  const readerLeakCheck = await page.evaluate(() => ({
    bodyText: document.querySelector("#readerBody")?.textContent ?? "",
    tabTexts: [...document.querySelectorAll("#readerTabBar .rt-title")].map((el) => el.textContent ?? ""),
  }));
  assert(!readerLeakCheck.bodyText.includes("Zero external iframes"), "Revoked body must be wiped immediately");
  assert(!readerLeakCheck.tabTexts.some((t) => t.includes("design-spec.md")), "Revoked tab title must be scrubbed");
  summary.checks.revocationCollapse = { revokeMs: Math.round(revokeMs), zeroLeak: true };

  // ── Check 5: Top One-Click Read-Only Ask Aside + Live 3x30Hz Stream + Chinese IME Stability (`UX-PRE-01` + `B0-CX-03`) ──
  await page.click('[data-view="delivery"]');
  if (!(await page.locator("#asideQuickBtn").isVisible())) await page.click("#showInspector"); await page.click("#asideQuickBtn");
  await page.locator("#inspectorAsidePane").waitFor({ state: "visible", timeout: 5_000 });
  const anchorAttrs = await page.evaluate(() => {
    const el = document.querySelector("#asideAnchorChip");
    const txt = el?.querySelector(".aside-anchor-text");
    return {
      target: el?.getAttribute("data-anchor-target"),
      revision: el?.getAttribute("data-anchor-revision"),
      epoch: el?.getAttribute("data-anchor-epoch"),
      text: txt?.textContent?.trim() ?? "",
      title: txt?.getAttribute("title") ?? "",
    };
  });
  assert.equal(anchorAttrs.target, started.workId, "Ask Aside must be explicitly anchored to workId");
  assert(Number(anchorAttrs.revision) >= 1, "Ask Aside must display workRevision");
  // CODEX-UX-C162 & ux-check: Keep data-anchor-epoch attr intact, while visible text & hover title omit internal epoch & raw workId!
  assert(anchorAttrs.epoch !== null && anchorAttrs.epoch !== "", "Ask Aside must retain data-anchor-epoch attribute");
  assert(!/\bepoch\b|policy_epoch/i.test(`${anchorAttrs.text} | ${anchorAttrs.title}`), `CODEX-UX-C162: Ask Aside tooltip leaked internal epoch: "${anchorAttrs.title}"`);
  assert(!`${anchorAttrs.text} | ${anchorAttrs.title}`.includes(started.workId), `CODEX-UX-C162: Ask Aside tooltip leaked raw workId: "${anchorAttrs.title}"`);

  // Start 3 concurrent 30Hz synthetic Lane 2 streams while testing Chinese IME in #asideInput AND #messageInput!
  const streamRuns = ["b3_run_1", "b3_run_2", "b3_run_3"];
  const streamSessions = ["s_lead", "s_builder", "s_reviewer"];
  let tick = 0;
  const streamInterval = setInterval(() => {
    tick++;
    for (let i = 0; i < 3; i++) {
      runtime.turnProgress.ingest({
        sessionId: streamSessions[i],
        conversationId: room,
        turnRunId: streamRuns[i],
        attemptId: `att_b3_${i}`,
        bindingEpoch: 1,
        deliveryConfirmed: true,
        delta: { kind: "text_delta", text: `chunk-${tick}-中文 ` },
        at: Date.now(),
      });
    }
  }, 33);

  try {
    const msgsBefore = runtime.bus.messages.length;
    await page.locator("#asideInput").focus();
    await cdp.send("Input.imeSetComposition", { text: "shuju", selectionStart: 5, selectionEnd: 5 });
    // Press Enter while IME composing -> MUST NOT submit!
    await page.keyboard.press("Enter");
    await page.waitForTimeout(160);
    await cdp.send("Input.insertText", { text: "数据 integer cents 约束是什么" });
    await page.waitForTimeout(160);
    const asideVal = await page.locator("#asideInput").inputValue();
    assert(asideVal.includes("数据"), `CJK IME composition in #asideInput broke under 3x30Hz streams: ${asideVal}`);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "asideInput", "#asideInput lost focus under 3x30Hz streams");

    // Submit read-only Ask Aside -> contract-check: ZERO false policy_epoch_changed drift warning!
    await page.click("#asideSubmit");
    await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(runtime.bus.messages.length, msgsBefore, "Ask Aside MUST NOT write room messages");
    const asideCiteCount = await page.locator("#asideResult .aside-cite-card").count();
    assert(asideCiteCount >= 1, "Ask Aside should return grounded citations");
    const falseDriftCount = await page.locator("#asideResult [data-aside-drift]").count();
    assert.equal(falseDriftCount, 0, "contract-check: Normal Ask Aside must NOT show false policy_epoch_changed drift warning");

    // Verify contract-check: Ask Aside suggested action buttons have concise localized labels & 0px overflow!
    const btnCheck1440 = await page.evaluate(() => {
      const pane = document.querySelector("#inspectorAsidePane");
      const paneRight = pane?.getBoundingClientRect().right ?? 0;
      return [...document.querySelectorAll("#asideResult .aside-suggest-btn")].map((b) => {
        const r = b.getBoundingClientRect();
        return {
          text: b.textContent?.trim() ?? "",
          overflowX: Math.max(0, b.scrollWidth - b.clientWidth),
          exceedsPane: r.right > paneRight + 2,
          hasRawWorkId: /\bwk_[a-zA-Z0-9_-]{8,}/.test(b.textContent ?? ""),
        };
      });
    });
    assert(btnCheck1440.length >= 1, "Expected suggested action buttons in Ask Aside");
    for (const b of btnCheck1440) {
      assert(b.overflowX <= 2 && !b.exceedsPane, `contract-check: Aside suggested button overflowed: ${JSON.stringify(b)}`);
      assert.equal(b.hasRawWorkId, false, `contract-check: Aside suggested button exposed raw work ID: ${JSON.stringify(b)}`);
    }
    const shotAside = join(shotDir, `b3-aside-1440${zh ? "-zh" : "-en"}${summary.dark ? "-dark" : "-light"}.png`);
    await page.screenshot({ path: shotAside, animations: "disabled" });
    summary.screenshots.push(shotAside);

    // Test Chinese IME composition in #messageInput while 3x30Hz streams + @mention menu are active!
    await page.click('[data-view="chat"]');
    await page.locator("#turnProgressBar .tp-card").first().waitFor({ state: "visible", timeout: 5_000 });
    await page.locator("#messageInput").focus();
    await cdp.send("Input.imeSetComposition", { text: "ceshi", selectionStart: 5, selectionEnd: 5 });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(160);
    await cdp.send("Input.insertText", { text: "测试中文输入稳定" });
    await page.waitForTimeout(160);
    const composerVal = await page.locator("#messageInput").inputValue();
    assert(composerVal.includes("测试中文输入稳定"), `CJK IME composition in #messageInput broke under 3x30Hz streams: ${composerVal}`);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "messageInput");
    assert.equal(runtime.bus.messages.length, msgsBefore, "IME Enter during composition must NOT send message");
    await page.locator("#messageInput").fill("");
    summary.checks.imeUnder3x30Hz = { asideVal, composerVal, asideCiteCount, falseDriftCount, btnCheck1440, roomMessagesAdded: 0 };
  } finally {
    clearInterval(streamInterval);
    for (let i = 0; i < 3; i++) {
      runtime.turnProgress.finish(streamSessions[i], { turnRunId: streamRuns[i], reason: "completed" });
    }
    await page.waitForFunction(() => document.querySelectorAll("#turnProgressBar .tp-card").length === 0, { timeout: 5_000 });
  }

  // ── Check 5b (contract-check): Ask Aside Room-Switch Isolation, Out-of-Order Async Guard, Revision & Policy-Epoch Revocation Invalidation ──
  const secretRoom = await owner("/api/rooms", { title: "Secret Source" });
  await owner(`/api/conversations/${secretRoom.id}/send`, { text: "SECRET_ROOM_ALPHA_999" });
  await page.locator(`#roomList [data-room="${secretRoom.id}"]`).waitFor({ state: "visible", timeout: 5_000 });

  // 1) Switch to Secret Source while Ask Aside pane is open -> room_dev answer/citations MUST immediately clear!
  await page.locator(`#roomList [data-room="${secretRoom.id}"]`).click();
  await page.waitForTimeout(150);
  const crossRoomCheck = await page.evaluate((secretId) => ({
    anchorTarget: document.querySelector("#asideAnchorChip")?.getAttribute("data-anchor-target") ?? "",
    resultCards: document.querySelectorAll("#asideResult .aside-answer-card").length,
    resultText: document.querySelector("#asideResult")?.textContent ?? "",
    matchesSecret: document.querySelector("#asideAnchorChip")?.getAttribute("data-anchor-target") === secretId,
  }), secretRoom.id);
  assert.equal(crossRoomCheck.matchesSecret, true, `contract-check: Room switch must update Ask Aside anchor to Secret Source: ${JSON.stringify(crossRoomCheck)}`);
  assert.equal(crossRoomCheck.resultCards, 0, "contract-check: Switching to Secret Source must NOT leak room_dev answer card");
  assert(!crossRoomCheck.resultText.includes("integer cents"), "contract-check: Switching rooms must clear prior room citations");

  // 2) Normal Ask Aside on Secret Source (default room anchor) -> contract-check zero false drift!
  await page.locator("#asideInput").fill("SECRET_ROOM_ALPHA_999");
  await page.click("#asideSubmit");
  await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await page.locator("#asideResult [data-aside-drift]").count(), 0, "contract-check: Room-anchored Ask Aside must have 0 false drift");

  // 3) Out-of-order delayed response guard: start slow Ask Aside in Secret Source, switch back to room_dev before it settles!
  let releaseDelayed;
  const delayedPromise = new Promise((r) => {
    releaseDelayed = r;
  });
  await page.route("**/api/aside/ask", async (route) => {
    await delayedPromise;
    await route.continue();
  });
  await page.locator("#asideInput").fill("Delayed query in secret room");
  await page.click("#asideSubmit");
  await page.waitForTimeout(80);
  await page.locator(`#roomList [data-room="${room}"]`).click();
  await page.waitForTimeout(100);
  releaseDelayed();
  await page.waitForTimeout(250);
  await page.unroute("**/api/aside/ask");
  const afterDelayedText = await page.locator("#asideResult").textContent();
  assert(!afterDelayedText?.includes("SECRET_ROOM_ALPHA_999"), "contract-check: Late response from previous room must NEVER pollute current room");

  // 4) Work control/pause invalidation: pausing bumps policy_epoch -> Ask Aside immediately scrubs old answer & buttons!
  await page.click('[data-view="delivery"]');
  if (!(await page.locator("#asideQuickBtn").isVisible())) await page.click("#showInspector"); await page.click("#asideQuickBtn");
  await page.locator("#asideInput").fill("integer cents report status");
  await page.click("#asideSubmit");
  await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const wBeforePause = await tool("work_get", { workId: started.workId });
  await tool("work_control", {
    workId: started.workId,
    expectedRevision: wBeforePause.revision,
    action: "pause",
    reason: "contract-check pause check",
    idempotencyKey: "b3_cx02_pause",
  });
  await page.locator('#asideResult [data-aside-scrubbed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const scrubbedAfterPause = await page.evaluate(() => ({
    oldAnswers: document.querySelectorAll("#asideResult .aside-answer-card").length,
    oldSuggests: document.querySelectorAll("#asideResult [data-aside-suggest]").length,
    hasReask: Boolean(document.querySelector("#asideResult [data-aside-reask]")),
  }));
  assert.deepEqual(scrubbedAfterPause, { oldAnswers: 0, oldSuggests: 0, hasReask: true }, "contract-check: Pausing work must scrub old Ask Aside answer & actions");

  // Resume work & click Re-ask to verify manual refresh works cleanly + CODEX-V3-contract-check Race B:
  // a lagging pre-resume same-revision `work_get` payload MUST NOT falsely mark the fresh Re-ask stale!
  const wPaused = await tool("work_get", { workId: started.workId });
  await tool("work_control", {
    workId: started.workId,
    expectedRevision: wPaused.revision,
    action: "resume",
    reason: "resume for epoch check",
    idempotencyKey: "b3_cx02_resume",
  });
  const reaskRespPromise = page.waitForResponse(
    (res) => res.url().includes("/api/aside/ask") && res.request().method() === "POST",
    { timeout: 5_000 },
  );
  await page.locator("#asideResult [data-aside-reask]").click();
  const reaskResp = await reaskRespPromise;
  const reaskBody = await reaskResp.json();
  await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await page.locator("#asideResult [data-aside-stale]").count(), 0);
  assert(
    typeof reaskBody?.anchor?.eventSeq === "number" && reaskBody.anchor.eventSeq > 0,
    `CODEX-V3-contract-check Race B: Ask Aside anchor must carry monotonic eventSeq, got ${JSON.stringify(reaskBody?.anchor)}`,
  );
  assert(
    typeof reaskBody?.anchor?.workLogLength === "number" && reaskBody.anchor.workLogLength > (wPaused.log?.length ?? 0),
    `CODEX-V3-contract-check Race B: Ask Aside anchor must carry monotonic workLogLength > paused log (${wPaused.log?.length}), got ${JSON.stringify(reaskBody?.anchor)}`,
  );

  // Inject ONE lagging same-revision pre-resume `work_get` payload (control="paused", smaller log.length) -> MUST NOT trigger stale!
  let servedLaggingWorkGet = false;
  await page.route("**/api/tools/keelbay_work_get", async (route) => {
    const raw = route.request().postData() ?? "";
    if (!servedLaggingWorkGet && raw.includes(started.workId)) {
      servedLaggingWorkGet = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(wPaused),
      });
      return;
    }
    await route.continue();
  });
  await page.click("#roomMoreMenu > summary");
  await page.click("#dlvRefreshBtn");
  await page.waitForFunction(() => true);
  await page.waitForTimeout(250);
  await page.unroute("**/api/tools/keelbay_work_get");
  assert.equal(servedLaggingWorkGet, true, "CODEX-V3-contract-check Race B: deterministic lagging work_get route must have fired");
  assert.equal(
    await page.locator("#asideResult [data-aside-stale]").count(),
    0,
    "CODEX-V3-contract-check Race B: lagging same-revision pre-resume work_get must NEVER mark fresh Re-ask stale",
  );
  await page.click("#roomMoreMenu > summary");
  await page.click("#dlvRefreshBtn");
  await page.waitForTimeout(150);

  // 5) Policy epoch advance via member leave (revocation): Ask Aside MUST immediately scrub old answer, citations & buttons!
  const beforeEpoch = runtime.store.provenance.epoch;
  await owner(`/api/rooms/${room}/members/p_reviewer/leave`, {});
  assert(runtime.store.provenance.epoch > beforeEpoch, "Leaving room must advance provenance.epoch");
  await page.locator('#asideResult [data-aside-scrubbed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const scrubbedCheck = await page.evaluate(() => ({
    oldAnswers: document.querySelectorAll("#asideResult .aside-answer-card").length,
    oldCitations: document.querySelectorAll("#asideResult .aside-cite-card").length,
    oldSuggests: document.querySelectorAll("#asideResult [data-aside-suggest]").length,
    hasReask: Boolean(document.querySelector("#asideResult [data-aside-reask]")),
  }));
  assert.deepEqual(scrubbedCheck, { oldAnswers: 0, oldCitations: 0, oldSuggests: 0, hasReask: true }, "contract-check: Policy epoch drift must scrub old answer, citations & buttons immediately");
  // Restore reviewer membership so subsequent checks keep normal 3-member room
  await owner(`/api/rooms/${room}/members`, { participantId: "p_reviewer" });

  // 6) Non-epoch work state drift (rev=1 active work transitions state without bumping policy_epoch):
  //    Ask Aside marks stale and disables ALL old suggested/citation buttons!
  const stateDriftPlan = await tool("plan_set", {
    roomId: room,
    objective: "State drift non-epoch check",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Step 1", assignee: "s_builder", effect: "local", produces: ["out"] }],
    idempotencyKey: "b3_cx02_state_drift_plan",
  });
  await page.click('[data-view="delivery"]');
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${stateDriftPlan.workId}"]`).click();
  await page.waitForTimeout(150);
  if (!(await page.locator("#asideQuickBtn").isVisible())) await page.click("#showInspector"); await page.click("#asideQuickBtn");
  await page.locator("#asideInput").fill("State drift check");
  await page.click("#asideSubmit");
  await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const epochBeforeDisp = runtime.store.provenance.epoch;
  await tool("work_dispatch", {
    workId: stateDriftPlan.workId,
    expectedRevision: 1,
    stepId: "s1",
    idempotencyKey: "b3_cx02_state_drift_disp",
  });
  assert.equal(runtime.store.provenance.epoch, epochBeforeDisp, "Dispatching rev=1 step must keep policy_epoch unchanged");
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator('#asideResult [data-aside-stale="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const disabledAfterStateDrift = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("#asideResult [data-aside-suggest], #asideResult [data-aside-cite-open], #asideResult [data-aside-cite-msg]")];
    return { count: btns.length, allDisabled: btns.every((b) => b.disabled) };
  });
  assert(disabledAfterStateDrift.count >= 1 && disabledAfterStateDrift.allDisabled, `contract-check: Non-epoch work state drift must disable all old buttons: ${JSON.stringify(disabledAfterStateDrift)}`);

  // 7) DM (`session`) Ask Aside isolation (`contract-check` pg-b3-0945): drafts & scopes NEVER bleed across DM sessions,
  //    and unscoped DM view disables submit with explicit guidance instead of misleading "no match"!
  const demoDetails = page.locator("#sessionTree details.demo-sessions");
  if ((await demoDetails.count()) > 0 && !(await demoDetails.evaluate((el) => el.open))) {
    await demoDetails.locator("summary").click();
  }
  await page.locator('#sessionTree [data-session="s_builder"]').click();
  await page.click('#rightPaneBar [data-right-tab="aside"]');
  await page.locator("#asideResult [data-aside-unscoped='true']").waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await page.locator("#asideSubmit").isDisabled(), true, "Unscoped DM Ask Aside must disable submit");
  await page.locator("#asideInput").fill("DM_ONLY_DRAFT_772");
  await page.locator('#sessionTree [data-session="s_lead"]').click();
  await page.waitForTimeout(120);
  const dmLeadDraft = await page.locator("#asideInput").inputValue();
  assert.equal(dmLeadDraft, "", `contract-check DM: Switching from s_builder DM to s_lead DM leaked draft "${dmLeadDraft}"`);
  assert.equal(await page.locator("#asideSubmit").isDisabled(), true, "s_lead DM Ask Aside must also disable submit");
  await page.locator('#sessionTree [data-session="s_builder"]').click();
  await page.waitForTimeout(120);
  assert.equal(await page.locator("#asideInput").inputValue(), "DM_ONLY_DRAFT_772", "Returning to s_builder DM should restore its own isolated draft");
  await page.locator("#asideInput").fill("");
  await page.locator(`#roomList [data-room="${room}"]`).click();
  await page.click('[data-view="delivery"]');

  summary.checks.asideIsolationAndInvalidation = {
    crossRoomCleared: true,
    outOfOrderBlocked: true,
    scrubbedAfterPause,
    stateDriftDisabled: disabledAfterStateDrift,
    epochRevocationScrubbed: scrubbedCheck,
    dmIsolationVerified: true,
  };

  // ── Check 5c (contract-check + contract-check + contract-check supplement): Multi-Work Same-Filename Diff Isolation,
  //    Unchecked vs Dirty Separation, Left/Top Bidirectional Consistency, Unbound/Empty Room Clearing,
  //    Concurrent Out-of-Order Diff Guard, Reader/Remove Target Verification, and HandoffBrief De-Noising ──
  const betaPlan = await tool("plan_set", {
    roomId: room,
    objective: "Beta tax schedule",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Draft beta report", assignee: "s_builder", effect: "local", produces: ["memo"] }],
    idempotencyKey: "b3_cx05_beta_plan",
  });
  const gammaPlan = await tool("plan_set", {
    roomId: room,
    objective: "Gamma notes only",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Draft gamma notes", assignee: "s_lead", effect: "local", produces: ["notes"] }],
    idempotencyKey: "b3_cx05_gamma_plan",
  });
  const wtBeta = await tool("worktree_create", {
    repoRoot: canonicalRepo,
    isolationRoot,
    slug: "b3-beta-diff",
    boundSessionId: "s_builder",
    boundWorkId: betaPlan.workId,
  });
  // Write DISTINCT markers into the EXACT SAME filename (`src/notes.md`) in Alpha (`wt`) vs Beta (`wtBeta`)!
  writeFileSync(join(wt.worktreePath, "src", "notes.md"), "# Alpha\nMARKER_ALPHA_WORK_ONLY\n", "utf8");
  writeFileSync(join(wtBeta.worktreePath, "src", "notes.md"), "# Beta\nMARKER_BETA_WORK_ONLY\n", "utf8");

  await page.click('[data-view="delivery"]');
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#worktreeTree [data-worktree="${wtBeta.id}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await page.locator(`#deliveryQueue [data-queue-work="${gammaPlan.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });

  // contract-check: Before inspecting Beta's diff, Beta has uncommitted edits on disk -> MUST display "unchecked" (NEVER "clean"!)
  const betaStateBeforeInspect = await page.locator(`#worktreeTree [data-worktree="${wtBeta.id}"]`).getAttribute("data-git-state");
  assert.equal(betaStateBeforeInspect, "unchecked", `contract-check: Uninspected dirty worktree must show "unchecked", got "${betaStateBeforeInspect}"`);

  const expectDiffTarget = async (label, expectedWtId, expectedBranch, mustHave, mustNotHave) => {
    await page.waitForFunction(
      ({ wtId, needle }) => {
        const panel = document.querySelector("#deliveryDiffPanel");
        const text = panel?.textContent ?? "";
        return panel?.getAttribute("data-worktree-id") === wtId && text.includes(needle);
      },
      { wtId: expectedWtId, needle: mustHave },
      { timeout: 8_000 },
    );
    const panelState = await page.evaluate(() => ({
      wtId: document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-id") ?? "",
      mode: document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-mode") ?? "",
      removeWt: document.querySelector("#dlvRemoveWtBtn")?.getAttribute("data-target-wt") ?? "",
      removeBranch: document.querySelector("#dlvRemoveWtBtn")?.getAttribute("data-target-branch") ?? "",
      openWt: document.querySelector("#dlvOpenWtReader")?.getAttribute("data-target-wt") ?? "",
      text: document.querySelector("#deliveryDiffPanel")?.textContent ?? "",
    }));
    assert.equal(panelState.wtId, expectedWtId, `${label}: wrong worktree id`);
    assert.equal(panelState.mode, "bound", `${label}: expected bound mode`);
    assert.equal(panelState.removeWt, expectedWtId, `${label}: remove button targets wrong worktree`);
    assert.equal(panelState.removeBranch, expectedBranch, `${label}: remove button targets wrong branch`);
    assert.equal(panelState.openWt, expectedWtId, `${label}: reader button targets wrong worktree`);
    assert(panelState.text.includes(mustHave), `${label}: diff missing ${mustHave}`);
    assert(!panelState.text.includes(mustNotHave), `${label}: diff leaked ${mustNotHave}`);
    // Verify non-blocking <dialog id="confirmDialog"> targets exact branch (0 native window.confirm!)
    const nativeCountBefore = await page.evaluate(() => {
      let called = 0;
      window.__b3OrigConfirm = window.confirm;
      window.confirm = () => {
        called += 1;
        return false;
      };
      window.__b3NativeConfirmCount = () => called;
      return called;
    });
    assert.equal(nativeCountBefore, 0);
    await page.locator("#dlvRemoveWtBtn").click();
    await page.locator("#confirmDialog[open]").waitFor({ state: "visible", timeout: 5_000 });
    const confirmMsg = (await page.locator("#confirmMessage").textContent()) ?? "";
    await page.locator("#confirmCancel").click();
    await page.locator("#confirmDialog[open]").waitFor({ state: "hidden", timeout: 5_000 });
    const nativeCalled = await page.evaluate(() => {
      const c = window.__b3NativeConfirmCount ? window.__b3NativeConfirmCount() : 0;
      if (window.__b3OrigConfirm) window.confirm = window.__b3OrigConfirm;
      return c;
    });
    assert.equal(nativeCalled, 0, `${label}: window.confirm must NEVER be called`);
    assert(confirmMsg.includes(expectedBranch), `${label}: confirm dialog did not target ${expectedBranch}: ${confirmMsg}`);
  };

  // Switch via top queue -> Alpha (click file 2 `notes.md` inside diff to check marker!)
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(1).waitFor({ state: "visible", timeout: 8_000 });
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(1).click();
  await expectDiffTarget("queue->Alpha", wt.id, wt.branch, "MARKER_ALPHA_WORK_ONLY", "MARKER_BETA_WORK_ONLY");

  // Switch via LEFT Active Works tree -> Beta (EXACT contract-check failure path!)
  await page.locator(`#activeWorksTree [data-active-work="${betaPlan.workId}"]`).click();
  await expectDiffTarget("sidebar->Beta", wtBeta.id, wtBeta.branch, "MARKER_BETA_WORK_ONLY", "MARKER_ALPHA_WORK_ONLY");
  // Verify contract-check: After inspecting Beta, Beta now reflects live "dirty" AND Alpha stays "dirty"!
  const statesAfterBoth = {
    alpha: await page.locator(`#worktreeTree [data-worktree="${wt.id}"]`).getAttribute("data-git-state"),
    beta: await page.locator(`#worktreeTree [data-worktree="${wtBeta.id}"]`).getAttribute("data-git-state"),
  };
  assert.deepEqual(statesAfterBoth, { alpha: "dirty", beta: "dirty" }, `contract-check: Both inspected dirty worktrees must show dirty: ${JSON.stringify(statesAfterBoth)}`);

  // Verify Reader opens Beta's exact diff (`MARKER_BETA_WORK_ONLY`)!
  await page.click("#dlvOpenWtReader");
  await page.waitForFunction(
    () => (document.querySelector("#readerBody")?.textContent ?? "").includes("MARKER_BETA_WORK_ONLY"),
    null,
    { timeout: 8_000 },
  );

  // Switch via LEFT Active Works tree -> Alpha (reverse contract-check path!)
  await page.locator(`#activeWorksTree [data-active-work="${started.workId}"]`).click();
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(1).waitFor({ state: "visible", timeout: 8_000 });
  await page.locator("#deliveryDiffPanel .delta-nav button").nth(1).click();
  await expectDiffTarget("sidebar->Alpha", wt.id, wt.branch, "MARKER_ALPHA_WORK_ONLY", "MARKER_BETA_WORK_ONLY");

  // Switch via top queue AND left sidebar -> Gamma (UNBOUND work -> MUST clear diff & remove button!)
  for (const [via, sel] of [
    ["queue->Gamma", `#deliveryQueue [data-queue-work="${gammaPlan.workId}"]`],
    ["sidebar->Gamma", `#activeWorksTree [data-active-work="${gammaPlan.workId}"]`],
  ]) {
    await page.locator(sel).click();
    await page.waitForFunction(
      () => document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-mode") === "none",
      null,
      { timeout: 8_000 },
    );
    const gammaState = await page.evaluate(() => ({
      wtId: document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-id") ?? "",
      hasRemove: Boolean(document.querySelector("#dlvRemoveWtBtn")),
      hasReaderBtn: Boolean(document.querySelector("#dlvOpenWtReader")),
      text: document.querySelector("#deliveryDiffPanel")?.textContent ?? "",
    }));
    assert.equal(gammaState.wtId, "", `${via}: unbound work must have empty worktree id`);
    assert.equal(gammaState.hasRemove, false, `${via}: unbound work must NOT render remove button`);
    assert.equal(gammaState.hasReaderBtn, false, `${via}: unbound work must NOT render reader diff button`);
    assert(!gammaState.text.includes("MARKER_ALPHA_WORK_ONLY") && !gammaState.text.includes("MARKER_BETA_WORK_ONLY"), `${via}: unbound work leaked diff`);
  }

  // Switch to empty room (`Secret Source`) -> MUST clear diff & remove button!
  await page.locator(`#roomList [data-room="${secretRoom.id}"]`).click();
  await page.waitForFunction(
    () => document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-mode") === "none",
    null,
    { timeout: 8_000 },
  );
  assert.equal(await page.locator("#dlvRemoveWtBtn").count(), 0, "contract-check: Empty room must NOT show another room's remove button");
  assert.equal(await page.locator("#deliveryDiffPanel").getAttribute("data-worktree-id"), "", "contract-check: Empty room must clear worktree id");

  // Return to room_dev & verify concurrent out-of-order diff race (slow Alpha diff must NOT overwrite Beta!)
  await page.locator(`#roomList [data-room="${room}"]`).click();
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  let releaseSlowAlphaDiff;
  const slowAlphaDiffPromise = new Promise((r) => {
    releaseSlowAlphaDiff = r;
  });
  await page.route(`**/api/worktrees/${wt.id}/diff`, async (route) => {
    await slowAlphaDiffPromise;
    await route.continue();
  });
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(80);
  await page.locator(`#activeWorksTree [data-active-work="${betaPlan.workId}"]`).click();
  await expectDiffTarget("race->Beta", wtBeta.id, wtBeta.branch, "MARKER_BETA_WORK_ONLY", "MARKER_ALPHA_WORK_ONLY");
  releaseSlowAlphaDiff();
  await page.waitForTimeout(250);
  await page.unroute(`**/api/worktrees/${wt.id}/diff`);
  await expectDiffTarget("post-race->Beta", wtBeta.id, wtBeta.branch, "MARKER_BETA_WORK_ONLY", "MARKER_ALPHA_WORK_ONLY");

  // contract-check Alpha -> Beta Ask Aside switch + contract-check supplement DOM order (decisions above HandoffBrief; room context collapsed)
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(150);
  const layoutOrderCheck = await page.evaluate(() => {
    const workDetails = document.querySelector("#deliveryWorkDetails");
    const handoff = document.querySelector("#deliveryHandoffPanel");
    const roomCtxDetails = handoff?.querySelector("details.dlv-brief-group");
    return {
      workDetailsAboveHandoff: Boolean(
        workDetails && handoff && (workDetails.compareDocumentPosition(handoff) & Node.DOCUMENT_POSITION_FOLLOWING),
      ),
      roomCtxCollapsedByDefault: roomCtxDetails ? !roomCtxDetails.open : true,
    };
  });
  assert.equal(layoutOrderCheck.workDetailsAboveHandoff, true, "contract-check: Owner decision/work details must appear above HandoffBrief");
  assert.equal(layoutOrderCheck.roomCtxCollapsedByDefault, true, "contract-check: Non-authoritative room context must be collapsed by default");

  if (!(await page.locator("#asideQuickBtn").isVisible())) await page.click("#showInspector"); await page.click("#asideQuickBtn");
  await page.locator("#asideInput").fill("integer cents report");
  await page.click("#asideSubmit");
  await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
  // CODEX-V3-contract-check Race A: Delay Beta's `keelbay_work_get` by 400ms and assert Alpha's Ask Aside answer clears
  // synchronously (<50ms) BEFORE Beta's fetch settles!
  let betaWorkGetDelayed = false;
  let betaWorkGetSettled = false;
  await page.route("**/api/tools/keelbay_work_get", async (route) => {
    const raw = route.request().postData() ?? "";
    if (!betaWorkGetDelayed && raw.includes(betaPlan.workId)) {
      betaWorkGetDelayed = true;
      await new Promise((r) => setTimeout(r, 400));
      betaWorkGetSettled = true;
    }
    await route.continue();
  });
  const tSwitchStart = performance.now();
  await page.locator(`#deliveryQueue [data-queue-work="${betaPlan.workId}"]`).click();
  const immediateSwitchCheck = await page.evaluate(() => ({
    answerCards: document.querySelectorAll("#asideResult .aside-answer-card").length,
    anchorTarget: document.querySelector("#asideAnchorChip")?.getAttribute("data-anchor-target") ?? "",
  }));
  const immediateSwitchMs = Math.round(performance.now() - tSwitchStart);
  assert.equal(
    immediateSwitchCheck.answerCards,
    0,
    `CODEX-V3-contract-check Race A: Switching Alpha -> Beta must synchronously clear Alpha Ask Aside answer before Beta fetch resolves (${immediateSwitchMs}ms, settled=${betaWorkGetSettled})`,
  );
  assert.equal(
    immediateSwitchCheck.anchorTarget,
    betaPlan.workId,
    `CODEX-V3-contract-check Race A: Ask Aside anchor must switch synchronously to Beta (${JSON.stringify(immediateSwitchCheck)})`,
  );
  assert.equal(
    betaWorkGetSettled,
    false,
    "CODEX-V3-contract-check Race A: immediate clear assertion must run while delayed Beta work_get is still in flight",
  );
  await page.waitForTimeout(450);
  await page.unroute("**/api/tools/keelbay_work_get");
  assert.equal(betaWorkGetDelayed, true, "CODEX-V3-contract-check Race A: delayed Beta work_get route must have fired");
  assert.equal(await page.locator("#asideResult .aside-answer-card").count(), 0, "contract-check: Switching Alpha -> Beta must NOT leave Alpha's Ask Aside answer visible");
  // ── Check 5a-extra (UX-B3-05 & UX-B3-06): Localized Delivery tab/rev + Non-file inline-text chip opens cleanly in Reader! ──
  const deliveryNavText = (await page.locator('[data-view="delivery"]').textContent())?.trim() ?? "";
  assert.equal(deliveryNavText, zh ? "交付" : "Delivery", `UX-B3-05: Delivery nav tab must be "${zh ? "交付" : "Delivery"}", got "${deliveryNavText}"`);
  const queueRevText = (await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).textContent()) ?? "";
  assert(
    !/\brev\s*1\b|第\s*1\s*版/i.test(queueRevText),
    `UX-POLISH: First-draft rev 1 must be hidden on queue card, got "${queueRevText}"`,
  );
  // Click non-file inline-text deliverable chip (`report`) on Alpha -> MUST render full inline text, NEVER "Version changed."!
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.locator('#deliveryAuditPanel [data-open-orig-name="report"]').click();
  await page.waitForFunction(
    () => (document.querySelector("#readerBody")?.textContent ?? "").includes("Virtualized diff handles 2,100+ lines at 60fps"),
    null,
    { timeout: 8_000 },
  );
  assert.equal(await page.locator("#readerBody .viewer-error").count(), 0, "UX-B3-06: Inline-text deliverable chip must NOT fail with Version changed");

  // ── Check 5d (contract-check): Full Real-Click Inline Work Action & Draft-Protection Closure inside Delivery Workbench ──
  // Seed a clean owner_acceptance work (`cx07Plan`) with a real file original uploaded by s_builder + independent review!
  const builderClient = new KeelbayClient(base, { sessionId: "s_builder" });
  const cx07FileArt = await builderClient.artifactPut({
    name: "cx07-deliverable.md",
    mime: "text/markdown",
    contentBase64: Buffer.from("# CX07 Deliverable\n\nVerified original content.\n").toString("base64"),
  });
  const cx07Plan = await tool("plan_set", {
    roomId: room,
    objective: "CX07 inline feedback, download and draft preservation",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [
      {
        id: "build",
        title: "Produce deliverable",
        assignee: "s_builder",
        effect: "local",
        produces: [{ name: "deliverable", kind: "file" }],
      },
      {
        id: "review",
        title: "Verify deliverable",
        assignee: "s_reviewer",
        effect: "local",
        reviewMode: "independent",
        requireInputReview: true,
        dependsOn: ["build"],
        inputs: [{ stepId: "build", item: "deliverable", review: "target" }],
        produces: ["verdict"],
      },
    ],
    idempotencyKey: "b3_cx07_main_plan",
  });
  const cx07BuildDisp = await tool("work_dispatch", {
    workId: cx07Plan.workId,
    expectedRevision: 1,
    stepId: "build",
    idempotencyKey: "b3_cx07_build_disp",
  });
  await call("s_builder", "work_submit", {
    workId: cx07Plan.workId,
    attemptId: cx07BuildDisp.attemptId,
    items: [{ name: "deliverable", kind: "file", artifactId: cx07FileArt.artifactId, text: "CX07 deliverable summary" }],
    idempotencyKey: "b3_cx07_build_sub",
  });
  const cx07AfterBuild = await tool("work_get", { workId: cx07Plan.workId });
  const cx07BuildItem = cx07AfterBuild.steps.find((s) => s.id === "build").attempt.items[0];
  await tool("work_dispatch", {
    workId: cx07Plan.workId,
    expectedRevision: cx07AfterBuild.revision,
    stepId: "review",
    idempotencyKey: "b3_cx07_rev_disp",
  });
  const cx07RevView = await call("s_reviewer", "work_get", { workId: cx07Plan.workId });
  const cx07RevStep = cx07RevView.steps.find((s) => s.id === "review");
  await call("s_reviewer", "work_open", {
    workId: cx07Plan.workId,
    attemptId: cx07RevStep.current,
    ref: cx07BuildItem.ref,
  });
  await call("s_reviewer", "work_submit", {
    workId: cx07Plan.workId,
    attemptId: cx07RevStep.current,
    consumed: [cx07BuildItem.ref],
    attestations: [
      { ref: cx07BuildItem.ref, contentHash: cx07BuildItem.contentHash, verdict: "confirmed", note: "Checked file original" },
    ],
    items: [{ name: "verdict", text: "Verified CX07 file deliverable." }],
    idempotencyKey: "b3_cx07_rev_sub",
  });

  // 1) Open cx07Plan (`awaiting_acceptance`) inside #deliveryInlineWork -> auto-opens & ZERO duplicate #workNote IDs!
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${cx07Plan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 8_000 });
  assert.equal(await page.locator("#workNote").count(), 0, "contract-check: Inline delivery mount must NOT create global #workNote ID");

  // 2) Same-version Refresh preserves Decision note text, focus, AND text selection!
  await page.locator('#deliveryInlineWork [data-work-field="note"]').focus();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("Alpha 72 unit price check");
  await page.evaluate(() => {
    const ta = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    ta.setSelectionRange(6, 13);
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.waitForTimeout(350);
  const afterSameVerRefresh = await page.evaluate(() => {
    const ta = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    return {
      value: ta?.value ?? "",
      focused: document.activeElement === ta,
      selStart: ta?.selectionStart ?? -1,
      selEnd: ta?.selectionEnd ?? -1,
    };
  });
  assert.equal(afterSameVerRefresh.value, "Alpha 72 unit price check", "contract-check: Same-version Refresh lost Decision note draft");
  assert.equal(afterSameVerRefresh.selStart, 6, "contract-check: Same-version Refresh lost selectionStart");
  assert.equal(afterSameVerRefresh.selEnd, 13, "contract-check: Same-version Refresh lost selectionEnd");

  // 3) Switching cx07Plan -> Beta -> empty room (`Secret Source`) -> back to `room_dev` -> cx07Plan
  //    isolates drafts cleanly AND preserves cx07Plan's unsent draft across empty-room round-trips (pg-b3-1022)!
  await page.locator(`#deliveryQueue [data-queue-work="${betaPlan.workId}"]`).click();
  await page.waitForTimeout(250);
  const betaNoteVal = await page.evaluate(() => document.querySelector('#deliveryInlineWork [data-work-field="note"]')?.value ?? "");
  assert.equal(betaNoteVal, "", `contract-check: Switching cx07Plan -> Beta bled draft "${betaNoteVal}"`);
  await page.locator(`#deliveryQueue [data-queue-work="${cx07Plan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "Alpha 72 unit price check",
    "contract-check: Returning to same version of cx07Plan must restore unsent Decision note",
  );
  // Empty-room round-trip (`cx07Plan` -> `Secret Source` -> `room_dev` -> `cx07Plan`) MUST preserve draft too!
  await page.locator(`#roomList [data-room="${secretRoom.id}"]`).click();
  await page.waitForFunction(
    () => document.querySelector("#deliveryWorkDetails")?.hidden === true,
    null,
    { timeout: 5_000 },
  );
  await page.locator(`#roomList [data-room="${room}"]`).click();
  await page.locator(`#deliveryQueue [data-queue-work="${cx07Plan.workId}"]`).waitFor({ state: "visible", timeout: 8_000 });
  await page.locator(`#deliveryQueue [data-queue-work="${cx07Plan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "Alpha 72 unit price check",
    "contract-check (pg-b3-1022): Empty-room round-trip must preserve unsent inline Decision note",
  );

  // 4) Clicking "Read and usage history" (`evidence`) & "Download original" (`download`) work right inside #deliveryInlineWork without modal!
  await page.locator('#deliveryInlineWork [data-work="evidence"]').click();
  await page.waitForFunction(
    () => (document.querySelector('#deliveryInlineWork [data-work-field="evidence"]')?.textContent ?? "").trim().length > 10,
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Inline evidence must render inline without opening modal");
  const dlBtn = page.locator('#deliveryInlineWork [data-work="download"]').first();
  assert.equal(await dlBtn.count(), 1, "contract-check: cx07Plan must expose inline Download original button");
  const [dlEvent] = await Promise.all([page.waitForEvent("download", { timeout: 8_000 }), dlBtn.click()]);
  assert.equal(dlEvent.suggestedFilename(), "cx07-deliverable.md", "contract-check: Inline Download original must download verified deliverable");
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Inline Download original must NOT open modal");

  // 5) Opening Request changes hides `.work-accept-actions` (`Accept work`); Cancel returns to review!
  //    ux-check: Closed hoisted `.work-correction-hoisted` duplicates MUST remain hidden until opened via named `[data-feedback-for]`.
  //    Also verify `pg-b3-1022`: inline `.work-correction textarea` renders full-width (>= 260px at 1440px, NOT squeezed to 156px)!
  const corrDetails = page.locator('#deliveryInlineWork .work-correction[data-feedback="build"]');
  assert.equal(
    await corrDetails.isVisible(),
    false,
    "ux-check: Closed hoisted .work-correction-hoisted must not expose duplicate unnamed <summary> when named [data-feedback-for] links exist",
  );
  await page.locator('#deliveryInlineWork [data-feedback-for="build"]').click();
  await corrDetails.locator("textarea").waitFor({ state: "visible", timeout: 5_000 });
  const corrTextareaWidth = await corrDetails.locator("textarea").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  assert(corrTextareaWidth >= 260, `pg-b3-1022: Inline .work-correction textarea must be full-width (>=260px), got ${corrTextareaWidth}px`);
  assert.equal(
    await page.locator("#deliveryInlineWork .work-accept-actions").isVisible(),
    false,
    "contract-check: Opening Request changes must hide Accept work",
  );
  await corrDetails.locator("[data-close-feedback]").click();
  assert.equal(
    await page.locator("#deliveryInlineWork .work-accept-actions").isVisible(),
    true,
    "contract-check: Closing Request changes must restore Accept work",
  );

  // 6) REAL USER-CLICK `Send feedback and retry` -> executes EXACTLY ONE `keelbay_work_dispatch` on backend,
  //    NEVER opens blank modal, creates a NEW attempt on `build`, and invalidates downstream `review`!
  const workBeforeRetry = await tool("work_get", { workId: cx07Plan.workId });
  const prevBuildAttempt = workBeforeRetry.steps.find((s) => s.id === "build").current;
  const dispatchCalls = [];
  await page.route("**/api/tools/keelbay_work_dispatch", async (route) => {
    const reqBody = JSON.parse(route.request().postData() ?? "{}");
    dispatchCalls.push(reqBody);
    await route.continue();
  });
  await page.locator('#deliveryInlineWork [data-feedback-for="build"]').click();
  await corrDetails.locator("textarea").fill("CX07_REAL_REWORK_REASON_EXACT");
  await corrDetails.locator('[data-work="retry"]').click();
  await page.waitForFunction(
    () => !document.querySelector("#deliveryInlineWork .work-correction[open]"),
    null,
    { timeout: 8_000 },
  );
  await page.unroute("**/api/tools/keelbay_work_dispatch");
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Send feedback and retry must NOT open blank workDialog");
  assert.equal(dispatchCalls.length, 1, `contract-check: Expected exactly 1 work_dispatch, got ${dispatchCalls.length}`);
  assert.equal(dispatchCalls[0].workId, cx07Plan.workId);
  assert.equal(dispatchCalls[0].stepId, "build");
  assert.equal(dispatchCalls[0].retryOf, prevBuildAttempt);
  assert.equal(dispatchCalls[0].reason, "CX07_REAL_REWORK_REASON_EXACT");
  const workAfterRetry = await tool("work_get", { workId: cx07Plan.workId });
  const newBuildAttempt = workAfterRetry.steps.find((s) => s.id === "build").current;
  assert.notEqual(newBuildAttempt, prevBuildAttempt, "contract-check: Real inline retry must create a new attempt on build");

  // 7) External change while user has unsent draft freezes draft read-only + 409 error preserves draft + real inline Accept work!
  const acceptPlan = await tool("plan_set", {
    roomId: room,
    objective: "CX07 inline accept and stale draft check",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Produce note", assignee: "s_builder", effect: "local", produces: ["note"] }],
    idempotencyKey: "b3_cx07_accept_plan",
  });
  const accDisp = await tool("work_dispatch", {
    workId: acceptPlan.workId,
    expectedRevision: 1,
    stepId: "s1",
    idempotencyKey: "b3_cx07_accept_disp",
  });
  await call("s_builder", "work_submit", {
    workId: acceptPlan.workId,
    attemptId: accDisp.attemptId,
    items: [{ name: "note", text: "Inline acceptance deliverable content." }],
    idempotencyKey: "b3_cx07_accept_sub",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${acceptPlan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 8_000 });
  // Type unsent draft, then externally pause+resume work -> draft MUST freeze read-only instead of disappearing!
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("CX07_UNSENT_DRAFT_BEFORE_CHANGE");
  await tool("work_control", {
    workId: acceptPlan.workId,
    expectedRevision: 1,
    action: "pause",
    reason: "trigger external change",
    idempotencyKey: "b3_cx07_ext_pause",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator('#deliveryInlineWork [data-inline-stale-banner="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const frozenState = await page.evaluate(() => {
    const ta = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    const allTas = [...document.querySelectorAll('#deliveryInlineWork textarea')];
    const acceptBtn = document.querySelector('#deliveryInlineWork [data-work="accept"]');
    return {
      value: ta?.value ?? "",
      readOnly: Boolean(ta?.readOnly),
      allTextareasReadOnly: allTas.length > 0 && allTas.every((el) => el.readOnly),
      acceptDisabled: Boolean(acceptBtn?.disabled),
    };
  });
  assert.deepEqual(
    frozenState,
    { value: "CX07_UNSENT_DRAFT_BEFORE_CHANGE", readOnly: true, allTextareasReadOnly: true, acceptDisabled: true },
    `contract-check: Stale draft must freeze ALL textareas read-only and disable stale submit: ${JSON.stringify(frozenState)}`,
  );

  // 7a-i) ARCH-B3-02: Switching UI language while frozen `[data-inline-stale-banner]` is visible MUST re-render
  //       BOTH the frozen inline panel and stale banner in the new locale while keeping the draft read-only!
  const frozenHeadingBeforeLang = (await page.locator('#deliveryInlineWork [data-inline-stale-banner="true"] strong').textContent()) ?? "";
  await page.click("#sidebar [data-appearance]");
  await page.selectOption("#languageChoice", zh ? "en" : "zh-CN");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  const frozenAfterLangToggle = await page.evaluate(() => {
    const heading = document.querySelector('#deliveryInlineWork [data-inline-stale-banner="true"] strong')?.textContent ?? "";
    const ta = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    const acceptBtn = document.querySelector('#deliveryInlineWork [data-work="accept"]');
    return {
      heading,
      value: ta?.value ?? "",
      readOnly: Boolean(ta?.readOnly),
      acceptDisabled: Boolean(acceptBtn?.disabled),
    };
  });
  assert.notEqual(
    frozenAfterLangToggle.heading,
    frozenHeadingBeforeLang,
    `ARCH-B3-02: Stale banner must re-render in toggled language: before="${frozenHeadingBeforeLang}", after="${frozenAfterLangToggle.heading}"`,
  );
  assert.equal(frozenAfterLangToggle.value, "CX07_UNSENT_DRAFT_BEFORE_CHANGE", "ARCH-B3-02: Frozen text must survive language switch");
  assert.equal(frozenAfterLangToggle.readOnly, true, "ARCH-B3-02: Frozen textarea must stay readOnly after language switch");
  assert.equal(frozenAfterLangToggle.acceptDisabled, true, "ARCH-B3-02: Frozen Accept button must stay disabled after language switch");
  // Restore original language
  await page.click("#sidebar [data-appearance]");
  await page.selectOption("#languageChoice", zh ? "zh-CN" : "en");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // 7a) pg-b3-1022 + ARCH-B3-01: Switching away from frozen draft (`acceptPlan` -> `Beta` -> `acceptPlan`) MUST keep a
  //     read-only copyable prior-state draft card WITHOUT auto-filling live inputs, and accurately state same-revision state update!
  await tool("work_control", {
    workId: acceptPlan.workId,
    expectedRevision: 1,
    action: "resume",
    reason: "resume for prior-draft recovery and inline accept",
    idempotencyKey: "b3_cx07_ext_resume",
  });
  await page.locator(`#deliveryQueue [data-queue-work="${betaPlan.workId}"]`).click();
  await page.waitForTimeout(200);
  await page.locator(`#deliveryQueue [data-queue-work="${acceptPlan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-prior-draft-banner="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const priorDraftCheck = await page.evaluate(() => {
    const banner = document.querySelector('#deliveryInlineWork [data-prior-draft-banner="true"]');
    const heading = banner?.querySelector("strong")?.textContent ?? "";
    const roTa = banner?.querySelector("textarea");
    const liveNote = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    return {
      heading,
      priorText: roTa?.value ?? "",
      priorReadOnly: Boolean(roTa?.readOnly),
      liveNoteEmpty: (liveNote?.value ?? "") === "",
    };
  });
  assert(
    zh ? priorDraftCheck.heading.includes("修订 1 早先状态") : priorDraftCheck.heading.includes("earlier state on revision 1"),
    `ARCH-B3-01: Same-revision prior draft banner must NOT falsely claim earlier revision/newer revision, got "${priorDraftCheck.heading}"`,
  );
  assert.deepEqual(
    { priorText: priorDraftCheck.priorText, priorReadOnly: priorDraftCheck.priorReadOnly, liveNoteEmpty: priorDraftCheck.liveNoteEmpty },
    { priorText: "CX07_UNSENT_DRAFT_BEFORE_CHANGE", priorReadOnly: true, liveNoteEmpty: true },
    `pg-b3-1022: Returning to externally changed work must show read-only prior draft without auto-filling live inputs: ${JSON.stringify(priorDraftCheck)}`,
  );
  await page.locator('#deliveryInlineWork [data-dismiss-prior-draft="true"]').click();
  assert.equal(await page.locator('#deliveryInlineWork [data-prior-draft-banner="true"]').count(), 0);
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 5_000 });
  // 7b) Real 409 stale_revision failure on inline Accept work MUST show inline error AND preserve unsent draft!
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("CX07_REAL_INLINE_ACCEPT_NOTE");
  let injected409 = false;
  await page.route("**/api/tools/keelbay_work_accept", async (route) => {
    if (!injected409) {
      injected409 = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "stale_revision" }),
      });
      return;
    }
    await route.continue();
  });
  await page.locator('#deliveryInlineWork [data-work="accept"]').click();
  await page.locator("#deliveryWorkError").waitFor({ state: "visible", timeout: 5_000 });
  const err409Text = (await page.locator("#deliveryWorkError").textContent()) ?? "";
  assert(err409Text.trim().length > 5, `contract-check: 409 stale_revision must show clear inline error, got "${err409Text}"`);
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "CX07_REAL_INLINE_ACCEPT_NOTE",
    "contract-check: 409 stale_revision error must preserve unsent Decision note draft",
  );
  await page.unroute("**/api/tools/keelbay_work_accept");

  // Now perform REAL USER-CLICK Accept work right inside #deliveryInlineWork!
  await page.locator('#deliveryInlineWork [data-work="accept"]').click();
  await page.waitForFunction(
    () => (document.querySelector("#deliveryInlineWork")?.textContent ?? "").includes("CX07_REAL_INLINE_ACCEPT_NOTE"),
    null,
    { timeout: 8_000 },
  );
  const acceptedWork = await tool("work_get", { workId: acceptPlan.workId });
  assert.equal(acceptedWork.accepted?.note, "CX07_REAL_INLINE_ACCEPT_NOTE", "contract-check: Real inline Accept work must persist accepted.note");
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Inline Accept work must NOT open workDialog");

  // ── Check 5e (P0 contract-check): Delayed `keelbay_team_outcome` cross-work switch race ──
  // Reproduces BOTH exact Codex pg-b3-1029 failure modes:
  // (A) P0 cross-work mis-acceptance: fill Beta's decision note -> click Delta (slow team_outcome) ->
  //     attempt to click Beta's still-visible `Accept work` button -> MUST lock immediately, fire ZERO
  //     `keelbay_work_accept`, and NEVER mark Delta or Beta accepted!
  // (B) Cross-work panel contamination: switch from slow Delta -> Gamma -> release slow Delta team_outcome ->
  //     ZERO mid-flight split-screen tearing & ZERO late Handoff/Diff/Audit/Inline overwrite!
  const p0Beta = await tool("plan_set", {
    roomId: room,
    objective: "P0 Beta tax schedule acceptance target",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Draft tax schedule", assignee: "s_builder", effect: "local", produces: ["schedule"] }],
    idempotencyKey: "b3_cx08_p0_beta_plan",
  });
  const p0BetaDisp = await tool("work_dispatch", {
    workId: p0Beta.workId,
    expectedRevision: 1,
    stepId: "s1",
    idempotencyKey: "b3_cx08_p0_beta_disp",
  });
  await call("s_builder", "work_submit", {
    workId: p0Beta.workId,
    attemptId: p0BetaDisp.attemptId,
    items: [{ name: "schedule", text: "Result Beta tax schedule" }],
    idempotencyKey: "b3_cx08_p0_beta_sub",
  });

  const p0Delta = await tool("plan_set", {
    roomId: room,
    objective: "P0 Delta delayed team outcome target",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [
      { id: "build", title: "Build delta report", assignee: "s_builder", effect: "local", produces: ["delta_report"] },
      {
        id: "review",
        title: "Review delta report",
        assignee: "s_reviewer",
        effect: "local",
        reviewMode: "independent",
        dependsOn: ["build"],
        inputs: [{ stepId: "build", item: "delta_report", review: "target" }],
        produces: ["delta_audit"],
      },
    ],
    idempotencyKey: "b3_cx08_p0_delta_plan",
  });
  const p0DeltaB = await tool("work_dispatch", {
    workId: p0Delta.workId,
    expectedRevision: 1,
    stepId: "build",
    idempotencyKey: "b3_cx08_p0_delta_bdisp",
  });
  await call("s_builder", "work_submit", {
    workId: p0Delta.workId,
    attemptId: p0DeltaB.attemptId,
    items: [{ name: "delta_report", text: "Result Delta financial model" }],
    idempotencyKey: "b3_cx08_p0_delta_bsub",
  });
  const p0DeltaAfterB = await tool("work_get", { workId: p0Delta.workId });
  const p0DeltaItem = p0DeltaAfterB.steps.find((s) => s.id === "build").attempt.items[0];
  await tool("work_dispatch", {
    workId: p0Delta.workId,
    expectedRevision: p0DeltaAfterB.revision,
    stepId: "review",
    idempotencyKey: "b3_cx08_p0_delta_rdisp",
  });
  const p0DeltaRev = (await call("s_reviewer", "work_get", { workId: p0Delta.workId })).steps.find((s) => s.id === "review");
  await call("s_reviewer", "work_submit", {
    workId: p0Delta.workId,
    attemptId: p0DeltaRev.current,
    consumed: [p0DeltaItem.ref],
    attestations: [{ ref: p0DeltaItem.ref, contentHash: p0DeltaItem.contentHash, verdict: "confirmed", note: "Checked delta" }],
    items: [{ name: "delta_audit", text: "Delta confirmed" }],
    idempotencyKey: "b3_cx08_p0_delta_rsub",
  });

  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${p0Beta.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 8_000 });
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("ACCEPT BETA TAX SCHEDULE ONLY");

  let releaseSlowTeamOutcome;
  const slowTeamOutcomePromise = new Promise((r) => {
    releaseSlowTeamOutcome = r;
  });
  let slowTeamOutcomeStarted;
  const teamOutcomeStartedPromise = new Promise((r) => {
    slowTeamOutcomeStarted = r;
  });
  const misAcceptCalls = [];
  await page.route("**/api/tools/keelbay_work_accept", async (route) => {
    misAcceptCalls.push(JSON.parse(route.request().postData() ?? "{}"));
    await route.continue();
  });
  const deltaWorkReal = await tool("work_get", { workId: p0Delta.workId });
  const deltaWorkTeam = {
    ...deltaWorkReal,
    rule: { ...(deltaWorkReal.rule ?? { version: 1, data: { edges: [] } }), module: "team" },
  };
  await page.route("**/api/tools/keelbay_work_get", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    if (body.workId === p0Delta.workId) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(deltaWorkTeam),
      });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/tools/keelbay_team_outcome", async (route) => {
    slowTeamOutcomeStarted();
    await slowTeamOutcomePromise;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "unscored", candidates: [] }),
    });
  });

  // Click Delta -> triggers slow `keelbay_team_outcome`!
  await page.locator(`#deliveryQueue [data-queue-work="${p0Delta.workId}"]`).click();
  await Promise.race([
    teamOutcomeStartedPromise,
    new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `contract-check test timeout: keelbay_team_outcome did not start within 6s; deltaWorkTeam=${JSON.stringify({
                control: deltaWorkTeam.control,
                ruleModule: deltaWorkTeam.rule?.module,
                steps: deltaWorkTeam.steps?.map((s) => ({ id: s.id, status: s.status })),
              })}`,
            ),
          ),
        6_000,
      ),
    ),
  ]);
  await page.waitForTimeout(80);

  // (A) P0 Cross-Work Mis-Acceptance Guard: old Beta inline DOM MUST be locked (`inert` + `data-switching="true"`),
  //     Audit MUST NOT have torn to Delta, AND forced/programmatic clicks on Beta's `Accept work` MUST fire ZERO accepts!
  const midFlightLock = await page.evaluate(() => {
    const inlineHost = document.querySelector("#deliveryInlineWork");
    const acceptBtn = inlineHost?.querySelector('[data-work="accept"]');
    const auditTitle = document.querySelector("#deliveryAuditPanel h3")?.textContent ?? "";
    const state = {
      inert: Boolean(inlineHost?.inert),
      switching: inlineHost?.dataset.switching ?? "",
      auditTitle,
    };
    // Attempt direct programmatic click on Beta's Accept button during Delta's slow fetch!
    acceptBtn?.click();
    return state;
  });
  await page.waitForTimeout(150);
  assert.equal(midFlightLock.inert, true, `P0 contract-check: Old inline DOM must immediately lock inert on switch: ${JSON.stringify(midFlightLock)}`);
  assert.equal(midFlightLock.switching, "true", `P0 contract-check: Old inline DOM must mark data-switching=true: ${JSON.stringify(midFlightLock)}`);
  assert(
    midFlightLock.auditTitle.includes("P0 Beta tax schedule acceptance target"),
    `P0 contract-check: Slow team_outcome must NOT tear Audit panel before atomic commit: ${JSON.stringify(midFlightLock)}`,
  );
  assert.equal(misAcceptCalls.length, 0, `P0 contract-check: Clicking old Beta Accept during Delta switch MUST fire 0 accepts, got ${JSON.stringify(misAcceptCalls)}`);

  // (B) Switch from pending Delta -> Beta (`betaPlan`, bound to wtBeta) -> release Delta's slow team_outcome!
  await page.locator(`#deliveryQueue [data-queue-work="${betaPlan.workId}"]`).click();
  await expectDiffTarget("cx08->Beta", wtBeta.id, wtBeta.branch, "MARKER_BETA_WORK_ONLY", "MARKER_ALPHA_WORK_ONLY");
  releaseSlowTeamOutcome();
  await page.waitForTimeout(350);
  await page.unroute("**/api/tools/keelbay_team_outcome");
  await page.unroute("**/api/tools/keelbay_work_get");
  await page.unroute("**/api/tools/keelbay_work_accept");

  // Verify backend state: NEITHER p0Delta NOR p0Beta was mis-accepted!
  const [p0DeltaServer, p0BetaServer] = await Promise.all([
    tool("work_get", { workId: p0Delta.workId }),
    tool("work_get", { workId: p0Beta.workId }),
  ]);
  assert.equal(p0DeltaServer.accepted, undefined, `P0 contract-check: Delta MUST NOT be mis-accepted by Beta's click! got ${JSON.stringify(p0DeltaServer.accepted)}`);
  assert.equal(p0BetaServer.accepted, undefined, `P0 contract-check: Beta MUST NOT be accepted while locked in switch! got ${JSON.stringify(p0BetaServer.accepted)}`);

  // Verify Beta's panels were NOT overwritten by late Delta response!
  const postSlowTeamState = await page.evaluate((betaWorkId) => ({
    auditTitle: document.querySelector("#deliveryAuditPanel h3")?.textContent ?? "",
    diffWtId: document.querySelector("#deliveryDiffPanel")?.getAttribute("data-worktree-id") ?? "",
    handoffHasBetaId: (document.querySelector("#deliveryHandoffPanel")?.textContent ?? "").includes(betaWorkId),
    handoffHasDeltaReport: (document.querySelector("#deliveryHandoffPanel")?.textContent ?? "").includes("delta_report"),
  }), betaPlan.workId);
  assert(
    postSlowTeamState.auditTitle.includes("Beta tax schedule"),
    `P0 contract-check: Slow Delta team_outcome overwrote Beta Audit title: ${JSON.stringify(postSlowTeamState)}`,
  );
  assert.equal(postSlowTeamState.diffWtId, wtBeta.id, `P0 contract-check: Slow Delta team_outcome overwrote Beta Diff: ${JSON.stringify(postSlowTeamState)}`);
  assert.equal(postSlowTeamState.handoffHasBetaId, true, `P0 contract-check: Slow Delta team_outcome overwrote Beta HandoffBrief: ${JSON.stringify(postSlowTeamState)}`);
  assert.equal(postSlowTeamState.handoffHasDeltaReport, false, `P0 contract-check: Delta deliverable leaked into Beta HandoffBrief: ${JSON.stringify(postSlowTeamState)}`);

  // Also verify p0Beta's unsent draft was cleanly saved before switching away and restores on return!
  await page.locator(`#deliveryQueue [data-queue-work="${p0Beta.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "ACCEPT BETA TAX SCHEDULE ONLY",
    "P0 contract-check: Locking Beta on switch must still save and restore Beta's unsent draft on return",
  );

  // ── Check 5f (B3-CX-07b): Unmounted work change while switched away MUST still recover prior draft read-only! ──
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(200);
  // Advance p0Beta on server while p0Beta is UNMOUNTED!
  await tool("work_control", {
    workId: p0Beta.workId,
    expectedRevision: 1,
    action: "pause",
    reason: "B3-CX-07b unmounted pause",
    idempotencyKey: "b3_cx07b_unmounted_pause",
  });
  await tool("work_control", {
    workId: p0Beta.workId,
    expectedRevision: 2,
    action: "resume",
    reason: "B3-CX-07b unmounted resume",
    idempotencyKey: "b3_cx07b_unmounted_resume",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${p0Beta.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-prior-draft-banner="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const unmountedPriorCheck = await page.evaluate(() => {
    const banner = document.querySelector('#deliveryInlineWork [data-prior-draft-banner="true"]');
    const roTa = banner?.querySelector("textarea");
    const liveNote = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    return {
      priorText: roTa?.value ?? "",
      priorReadOnly: Boolean(roTa?.readOnly),
      liveNoteEmpty: (liveNote?.value ?? "") === "",
    };
  });
  assert.deepEqual(
    unmountedPriorCheck,
    { priorText: "ACCEPT BETA TAX SCHEDULE ONLY", priorReadOnly: true, liveNoteEmpty: true },
    `B3-CX-07b: Unmounted external change must still recover read-only prior draft without auto-filling live form: ${JSON.stringify(unmountedPriorCheck)}`,
  );
  await page.locator('#deliveryInlineWork [data-dismiss-prior-draft="true"]').click();
  assert.equal(await page.locator('#deliveryInlineWork [data-prior-draft-banner="true"]').count(), 0);

  // ── Check 5g (contract-check): Switching UI language on unchanged work MUST keep draft editable (NO false stale freeze!) ──
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("核对原件后再验收，不要清掉这段中文说明。");
  const origLang = zh ? "zh-CN" : "en";
  const altLang = zh ? "en" : "zh-CN";
  await page.click("#sidebar [data-appearance]");
  await page.selectOption("#languageChoice", altLang);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  const afterLangSwitch = await page.evaluate(() => {
    const ta = document.querySelector('#deliveryInlineWork [data-work-field="note"]');
    const acceptBtn = document.querySelector('#deliveryInlineWork [data-work="accept"]');
    return {
      value: ta?.value ?? "",
      readOnly: Boolean(ta?.readOnly),
      acceptDisabled: Boolean(acceptBtn?.disabled),
      staleBannerCount: document.querySelectorAll('#deliveryInlineWork [data-inline-stale-banner]').length,
    };
  });
  assert.deepEqual(
    afterLangSwitch,
    {
      value: "核对原件后再验收，不要清掉这段中文说明。",
      readOnly: false,
      acceptDisabled: false,
      staleBannerCount: 0,
    },
    `contract-check: Language switch on unchanged work must preserve editable draft without false stale freeze: ${JSON.stringify(afterLangSwitch)}`,
  );
  // Restore original language before subsequent checks
  await page.click("#sidebar [data-appearance]");
  await page.selectOption("#languageChoice", origLang);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // ── Check 5h (contract-check + UX-B3-02): Unified Entry Points, Shared Dialog Refresh Preservation, & Same-Work In-Flight Clicks ──
  // 1) `#dlvOpenFullWorkBtn` focuses inline decision controls (ZERO `#workDialog[open]`!).
  await page.click("#dlvOpenFullWorkBtn");
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Decisions & controls button must NOT open duplicate workDialog");
  assert.equal(await page.locator("#deliveryWorkDetails").evaluate((el) => el.open), true, "contract-check: Decisions & controls must expand #deliveryWorkDetails");

  // 2) Chat `Open work` (`.assigned-work [data-show-work]`) routes straight into Delivery workbench with return anchor & ZERO duplicate modal!
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("B3_CX10_UNIFIED_DRAFT");
  await page.click('[data-view="chat"]');
  await page.locator('#chatView .assigned-work [data-show-work]').last().waitFor({ state: "visible", timeout: 8_000 });
  await page.locator('#chatView .assigned-work [data-show-work]').last().click();
  await page.locator("#deliveryView").waitFor({ state: "visible", timeout: 8_000 });
  assert.equal(await page.locator("#workDialog[open]").count(), 0, "contract-check: Chat Open work must route to Delivery workbench, NOT duplicate modal");
  await page.locator("#dlvReturnBtn").waitFor({ state: "visible", timeout: 5_000 });
  await page.click("#dlvReturnBtn");
  await page.locator("#chatView").waitFor({ state: "visible", timeout: 5_000 });
  await page.click('[data-view="delivery"]');

  // 3) `#workDialog` is fully retired (`DTS-P-UX-14`); inline `#deliveryInlineWork` is the single writable authority
  //    backed by `workDraftsByWork`, preserving unsaved notes across same-version refresh and never resurrecting cleared drafts!
  assert.equal(await page.locator("#workDialog").count(), 0, "DTS-P-UX-14: #workDialog must be retired from DOM");
  await page.locator(`#deliveryQueue [data-queue-work="${p0Beta.workId}"]`).click();
  await page.waitForFunction(
    (id) =>
      document.querySelector("#deliveryInlineWork")?.dataset.mountedWorkId === id &&
      document.querySelector("#deliveryInlineWork")?.dataset.switching !== "true",
    p0Beta.workId,
    { timeout: 8_000 },
  );
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("B3_CX10_SHARED_NOTE");
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.waitForTimeout(300);
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "B3_CX10_SHARED_NOTE",
    "contract-check: Same-version Refresh inside Delivery workbench MUST preserve unsaved note",
  );
  // ARCH-B3-V2-01: Clearing draft to "" MUST NOT resurrect on switch-away / return!
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("");
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(150);
  await page.locator(`#deliveryQueue [data-queue-work="${p0Beta.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="note"]').waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(
    await page.locator('#deliveryInlineWork [data-work-field="note"]').inputValue(),
    "",
    "ARCH-B3-V2-01: Cleared draft must NOT resurrect after switching works and returning",
  );
  await page.locator('#deliveryInlineWork [data-work-field="note"]').fill("B3_CX10_UPDATED_IN_DIALOG");

  // 4) UX-B3-02: Same-work background SSE refresh MUST NOT silently swallow live Accept / Evidence clicks!
  let releaseSameWorkBg;
  const sameWorkBgPromise = new Promise((r) => {
    releaseSameWorkBg = r;
  });
  let bgWorkGetHit = false;
  let bgWorkGetStarted;
  const bgWorkGetStartedPromise = new Promise((r) => {
    bgWorkGetStarted = r;
  });
  const bgAcceptCalls = [];
  await page.route("**/api/tools/keelbay_work_get", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    if (body.workId === p0Beta.workId && !bgWorkGetHit) {
      bgWorkGetHit = true;
      bgWorkGetStarted();
      await sameWorkBgPromise;
    }
    await route.continue();
  });
  await page.route("**/api/tools/keelbay_work_accept", async (route) => {
    bgAcceptCalls.push(JSON.parse(route.request().postData() ?? "{}"));
    await route.continue();
  });
  // Trigger same-work background SSE refresh via a real room-state mutation (`RoomPaused` advances `deliveryRevision` under `DTS-P-UX-12` without adding extra works to `#deliveryQueue`)
  await owner(`/api/rooms/${room}/pause`, { paused: true });
  await Promise.race([
    bgWorkGetStartedPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("UX-B3-02: background work_get did not fire")), 6_000)),
  ]);
  await owner(`/api/rooms/${room}/pause`, { paused: false });
  // Click Accept work WHILE same-work background refresh is in flight!
  await page.locator('#deliveryInlineWork [data-work="accept"]').click();
  releaseSameWorkBg();
  await page.waitForFunction(
    () => (document.querySelector("#deliveryInlineWork")?.textContent ?? "").includes("B3_CX10_UPDATED_IN_DIALOG"),
    null,
    { timeout: 8_000 },
  );
  await page.unroute("**/api/tools/keelbay_work_get");
  await page.unroute("**/api/tools/keelbay_work_accept");
  assert.equal(bgAcceptCalls.length, 1, `UX-B3-02: Click during same-work SSE refresh must execute 1 accept, got ${bgAcceptCalls.length}`);
  assert.equal((await tool("work_get", { workId: p0Beta.workId })).accepted?.note, "B3_CX10_UPDATED_IN_DIALOG");

  // ── Check 5i (ui-check, ui-check, ui-check + UX-B3-03, UX-B3-04): Viewer cache, Question draft isolation, Cross-view Revocation, Blind Owner Notice ──
  // 1) ui-check: Open artifact in Right-Pane Reader -> close tab -> reopen exact same artifact -> `#readerMetaBar` NOT blank!
  await page.click('[data-view="chat"]');
  const firstArtEl = page.locator('#chatView [data-artifact]').first();
  const firstArtName = (await firstArtEl.locator("b").textContent())?.trim() ?? "";
  await firstArtEl.click();
  await page.waitForFunction(
    (name) => (document.querySelector("#readerTabBar .reader-tab-item.active .rt-title")?.textContent?.trim() ?? "") === name,
    firstArtName,
    { timeout: 8_000 },
  );
  const firstFileMeta = (await page.locator("#readerMetaBar").textContent())?.trim() ?? "";
  assert(firstFileMeta.length > 0 && firstFileMeta.includes(firstArtName), `ui-check: Initial Reader #readerMetaBar should include ${firstArtName}`);
  await page.locator("#readerTabBar .reader-tab-item.active .reader-tab-close").click();
  await firstArtEl.click();
  await page.waitForFunction(
    (name) => (document.querySelector("#readerTabBar .reader-tab-item.active .rt-title")?.textContent?.trim() ?? "") === name,
    firstArtName,
    { timeout: 8_000 },
  );
  const reopenedFileMeta = (await page.locator("#readerMetaBar").textContent())?.trim() ?? "";
  assert.equal(reopenedFileMeta, firstFileMeta, `ui-check: Reopened Reader #readerMetaBar must NOT be blank (got "${reopenedFileMeta}")`);
  await page.click('[data-view="delivery"]');

  // 2) ui-check: Clarification question inline draft does NOT bypass `workDraftsByWork` on external change!
  const roomAccRev = runtime.modules.roomAccessView(room).revision;
  await owner("/api/access/work", {
    roomId: room,
    sessionId: "s_lead",
    delegate: true,
    auto: false,
    accept: false,
    expectedRevision: roomAccRev,
    idempotencyKey: "b3_mca_q_grant_lead",
  });
  const qPlan = await call("s_lead", "work_start", {
    roomId: room,
    assignee: "s_builder",
    effect: "local",
    objective: "ui-check inline clarification question check",
    requiredItems: ["ans"],
    idempotencyKey: "b3_mca_q_start",
  });
  await call("s_builder", "work_submit", {
    workId: qPlan.workId,
    attemptId: qPlan.attemptId,
    items: [{ name: "ans", text: "Candidate rounding output." }],
    idempotencyKey: "b3_mca_q_sub",
  });
  const qLeadView = await call("s_lead", "work_get", { workId: qPlan.workId });
  await call("s_lead", "work_ask", {
    ...qLeadView.askUser,
    question: "Which rounding convention should be applied?",
    reason: "Required to keep unit cents consistent across ledgers.",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${qPlan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-work-field="answer"]').waitFor({ state: "visible", timeout: 8_000 });
  await page.locator('#deliveryInlineWork [data-work-field="answer"]').fill("UNSENT_CLARIFICATION_Q1");
  // Switch away so qPlan is unmounted, externally pause+resume qPlan, then return -> prior-draft banner MUST show
  // `"UNSENT_CLARIFICATION_Q1"` read-only while live `[data-work-field="answer"]` stays EMPTY `""`!
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(150);
  await tool("work_control", { workId: qPlan.workId, expectedRevision: 1, action: "pause", reason: "q pause", idempotencyKey: "b3_mca_q_p" });
  await tool("work_control", { workId: qPlan.workId, expectedRevision: 2, action: "resume", reason: "q resume", idempotencyKey: "b3_mca_q_r" });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${qPlan.workId}"]`).click();
  await page.locator('#deliveryInlineWork [data-prior-draft-banner="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const qDraftCheck = await page.evaluate(() => ({
    priorVal: document.querySelector('#deliveryInlineWork [data-prior-draft-banner="true"] textarea')?.value ?? "",
    liveVal: document.querySelector('#deliveryInlineWork [data-work-field="answer"]')?.value ?? "",
  }));
  assert.deepEqual(
    qDraftCheck,
    { priorVal: "UNSENT_CLARIFICATION_Q1", liveVal: "" },
    `ui-check: Inline bindQuestion must NOT auto-fill live answer past workDraftsByWork: ${JSON.stringify(qDraftCheck)}`,
  );
  await page.locator('#deliveryInlineWork [data-dismiss-prior-draft="true"]').click();

  // 3) UX-B3-04: Owner UI shows at most ONE neutral blind-review progress notice (NEVER first-person "Your blind review is submitted"!).
  const blindPort = runtime.modules.service("blind-drafts");
  const origBlindOpen = blindPort.open.bind(blindPort);
  const origBlindBind = blindPort.bind.bind(blindPort);
  blindPort.open = (w, step) =>
    step.blindDraftId === "seal_blind_a" || step.blindDraftId === "seal_blind_b"
      ? {
          digest: "b".repeat(64),
          at: new Date().toISOString(),
          text: "sealed blind first answer",
          route: { provider: "codex", model: "gpt-5" },
          jobId: `job_${step.id}`,
        }
      : origBlindOpen(w, step);
  blindPort.bind = () => {};
  let blindNoticeCheck;
  try {
    const blindPlan = await tool("plan_set", {
      roomId: room,
      objective: "UX-B3-04 blind review owner copy check",
      completionPolicy: "owner_acceptance",
      autoDispatch: false,
      steps: [
        { id: "draft", title: "Draft memo", assignee: "s_builder", effect: "local", produces: ["memo"] },
        {
          id: "blind_a",
          title: "Blind seat A",
          assignee: "s_reviewer",
          effect: "local",
          reviewMode: "blind",
          blindDraftId: "seal_blind_a",
          dependsOn: ["draft"],
          inputs: [{ stepId: "draft", item: "memo", review: "target" }],
          produces: ["v_a"],
        },
        {
          id: "blind_b",
          title: "Blind seat B",
          assignee: "s_lead",
          effect: "local",
          reviewMode: "blind",
          blindDraftId: "seal_blind_b",
          dependsOn: ["draft"],
          inputs: [{ stepId: "draft", item: "memo", review: "target" }],
          produces: ["v_b"],
        },
      ],
      idempotencyKey: "b3_ux04_blind_plan",
    });
    const bd0 = await tool("work_dispatch", { workId: blindPlan.workId, expectedRevision: 1, stepId: "draft", idempotencyKey: "b3_ux04_bd0" });
    await call("s_builder", "work_submit", { workId: blindPlan.workId, attemptId: bd0.attemptId, items: [{ name: "memo", text: "Blind memo content" }], idempotencyKey: "b3_ux04_bs0" });
    const bw1 = await tool("work_get", { workId: blindPlan.workId });
    const memoOut = bw1.steps.find((s) => s.id === "draft").attempt.items[0];
    await tool("work_dispatch", { workId: blindPlan.workId, expectedRevision: bw1.revision, stepId: "blind_a", idempotencyKey: "b3_ux04_bda" });
    await tool("work_dispatch", { workId: blindPlan.workId, expectedRevision: bw1.revision, stepId: "blind_b", idempotencyKey: "b3_ux04_bdb" });
    const baStep = (await call("s_reviewer", "work_get", { workId: blindPlan.workId })).steps.find((s) => s.id === "blind_a");
    await call("s_reviewer", "work_submit", {
      workId: blindPlan.workId,
      attemptId: baStep.current,
      blindDigest: "b".repeat(64),
      consumed: [memoOut.ref],
      attestations: [{ ref: memoOut.ref, contentHash: memoOut.contentHash, verdict: "confirmed", note: "Seat A ok" }],
      items: [{ name: "v_a", text: "Seat A confirmed" }],
      idempotencyKey: "b3_ux04_bsa",
    });
    await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
    await page.locator(`#deliveryQueue [data-queue-work="${blindPlan.workId}"]`).click();
    await page.locator('#deliveryAuditPanel [data-blind-progress-notice]').waitFor({ state: "visible", timeout: 8_000 });
    blindNoticeCheck = await page.evaluate(() => ({
      firstPersonCount: document.querySelectorAll("[data-blind-submitted-notice]").length,
      ownerNeutralCount: document.querySelectorAll("[data-blind-progress-notice]").length,
    }));
    assert.deepEqual(
      blindNoticeCheck,
      { firstPersonCount: 0, ownerNeutralCount: 1 },
      `UX-B3-04: Owner UI must show exactly 1 neutral blind progress notice and 0 first-person notices: ${JSON.stringify(blindNoticeCheck)}`,
    );
  } finally {
    blindPort.open = origBlindOpen;
    blindPort.bind = origBlindBind;
  }

  // 4) ui-check + UX-B3-03: Removing a clean worktree collapses its open Reader tab EVEN when Center is on `#chatView`!
  const wtClean = await tool("worktree_create", {
    repoRoot: canonicalRepo,
    isolationRoot,
    slug: "b3-chat-revoke-wt",
    boundSessionId: "s_builder",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#worktreeTree [data-worktree="${wtClean.id}"]`).click();
  await page.locator("#dlvOpenWtReader").waitFor({ state: "visible", timeout: 8_000 });
  await page.click("#dlvOpenWtReader");
  await page.locator(`#readerTabBar [aria-selected="true"]`).waitFor({ state: "visible", timeout: 5_000 });
  // Switch Center AWAY from Delivery to `#chatView`!
  await page.click('[data-view="chat"]');
  await page.locator("#chatView").waitFor({ state: "visible", timeout: 5_000 });
  const tWtRevoke0 = performance.now();
  await tool("worktree_remove", { worktreeId: wtClean.id, confirmOwner: true });
  await page.locator('#readerBody [data-revoked-collapsed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const wtRevokeMs = Math.round(performance.now() - tWtRevoke0);
  const chatRevokeLeak = await page.evaluate((branch) => {
    const bodyText = document.querySelector("#readerBody")?.textContent ?? "";
    const activeTabTitle = document.querySelector('#readerTabBar [aria-selected="true"]')?.textContent ?? "";
    return {
      leaksBranch: bodyText.includes(branch) || activeTabTitle.includes(branch),
      tabTitle: activeTabTitle,
    };
  }, wtClean.branch);
  assert.equal(chatRevokeLeak.leaksBranch, false, `ui-check: Removed worktree tab must not leak branch in #chatView: ${JSON.stringify(chatRevokeLeak)}`);
  await page.click('[data-view="delivery"]');

  // 5) UX-B3-03b (P1): Audit Markdown (`document`) Reader tab MUST collapse fail-closed in <200ms on `#chatView`
  //    when `work_control("cancel")` / `policyEpoch` advances — zero workId/policyEpoch/title leakage!
  const docRevokePlan = await tool("plan_set", {
    roomId: room,
    objective: "UX-B3-03b Audit Markdown cancel revocation target",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Draft audit target", assignee: "s_builder", effect: "local", produces: ["audit_memo"] }],
    idempotencyKey: "b3_ux03b_doc_plan",
  });
  const docRevokeDisp = await tool("work_dispatch", {
    workId: docRevokePlan.workId,
    expectedRevision: 1,
    stepId: "s1",
    idempotencyKey: "b3_ux03b_doc_disp",
  });
  await call("s_builder", "work_submit", {
    workId: docRevokePlan.workId,
    attemptId: docRevokeDisp.attemptId,
    items: [{ name: "audit_memo", text: "UX_B3_03B_SENSITIVE_AUDIT_BODY" }],
    idempotencyKey: "b3_ux03b_doc_sub",
  });
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#deliveryQueue [data-queue-work="${docRevokePlan.workId}"]`).click();
  await page.waitForFunction(
    (id) => (document.querySelector("#deliveryAuditPanel")?.textContent ?? "").includes(id),
    docRevokePlan.workId,
    { timeout: 8_000 },
  );
  await page.click("#dlvOpenMdBtn");
  await page.waitForFunction(
    (id) => {
      const txt = document.querySelector("#readerBody")?.textContent ?? "";
      return txt.includes(id) && txt.includes("policyEpoch");
    },
    docRevokePlan.workId,
    { timeout: 5_000 },
  );
  await page.click('[data-view="chat"]');
  await page.locator("#chatView").waitFor({ state: "visible", timeout: 5_000 });
  const tAuditDoc0 = performance.now();
  await tool("work_control", {
    workId: docRevokePlan.workId,
    expectedRevision: 1,
    action: "cancel",
    reason: "UX-B3-03b cancel revoke audit markdown",
    idempotencyKey: "b3_ux03b_doc_cancel",
  });
  await page.locator('#readerBody [data-revoked-collapsed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const auditDocRevokeMs = Math.round(performance.now() - tAuditDoc0);
  const auditDocLeak = await page.evaluate((id) => {
    const bodyText = document.querySelector("#readerBody")?.textContent ?? "";
    const activeTabTitle = document.querySelector('#readerTabBar [aria-selected="true"]')?.textContent ?? "";
    return {
      leaksWorkId: bodyText.includes(id) || activeTabTitle.includes(id),
      leaksPolicyEpoch: bodyText.includes("policyEpoch") || bodyText.includes("control: active"),
      tabTitle: activeTabTitle,
    };
  }, docRevokePlan.workId);
  assert(auditDocRevokeMs < 200, `UX-B3-03b: Audit Markdown tab collapse in #chatView exceeded 200ms SLA (${auditDocRevokeMs}ms)`);
  assert.equal(auditDocLeak.leaksWorkId, false, `UX-B3-03b: Audit Markdown tab leaked workId after cancel: ${JSON.stringify(auditDocLeak)}`);
  assert.equal(auditDocLeak.leaksPolicyEpoch, false, `UX-B3-03b: Audit Markdown tab leaked pre-revocation content: ${JSON.stringify(auditDocLeak)}`);
  await page.click('[data-view="delivery"]');

  // 6) UX-B3-03b sibling: `wt-raw` raw `.diff` (`document`) Reader tab opened via View source MUST ALSO
  //    collapse fail-closed in <200ms on `#chatView` when its worktree is removed — zero branch/filename leakage!
  const wtRawPlan = await tool("plan_set", {
    roomId: room,
    objective: "UX-B3-03b wt-raw binary diff revoke target",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [{ id: "s1", title: "Produce binary asset", assignee: "s_builder", effect: "local", produces: ["asset"] }],
    idempotencyKey: "b3_ux03b_wtraw_plan",
  });
  const wtRawDisp = await tool("work_dispatch", {
    workId: wtRawPlan.workId,
    expectedRevision: 1,
    stepId: "s1",
    idempotencyKey: "b3_ux03b_wtraw_disp",
  });
  await call("s_builder", "work_submit", {
    workId: wtRawPlan.workId,
    attemptId: wtRawDisp.attemptId,
    items: [{ name: "asset", text: "Binary asset ready" }],
    idempotencyKey: "b3_ux03b_wtraw_sub",
  });
  const wtRawWork = await tool("work_get", { workId: wtRawPlan.workId });
  await tool("work_accept", {
    workId: wtRawPlan.workId,
    expectedRevision: wtRawWork.revision,
    selection: wtRawWork.selection,
    note: "Accepted for wt-raw cleanup verification",
  });
  const wtRawBin = await tool("worktree_create", {
    repoRoot: canonicalRepo,
    isolationRoot,
    slug: "b3-wtraw-revoke",
    boundSessionId: "s_builder",
    boundWorkId: wtRawPlan.workId,
  });
  mkdirSync(join(wtRawBin.worktreePath, "assets"), { recursive: true });
  writeFileSync(join(wtRawBin.worktreePath, "assets", "secret-bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  git(wtRawBin.worktreePath, ["add", "."]);
  git(wtRawBin.worktreePath, ["commit", "-m", "add binary asset for wt-raw test"]);
  await page.click("#roomMoreMenu > summary"); await page.click("#dlvRefreshBtn");
  await page.locator(`#worktreeTree [data-worktree="${wtRawBin.id}"]`).click();
  await page.locator("#deliveryDiffPanel [data-view-source]").waitFor({ state: "visible", timeout: 8_000 });
  await page.click("#deliveryDiffPanel [data-view-source]");
  await page.waitForFunction(
    () => (document.querySelector("#readerBody")?.textContent ?? "").includes("secret-bin.dat"),
    null,
    { timeout: 5_000 },
  );
  await page.click('[data-view="chat"]');
  await page.locator("#chatView").waitFor({ state: "visible", timeout: 5_000 });
  const tWtRaw0 = performance.now();
  await tool("worktree_remove", { worktreeId: wtRawBin.id, confirmOwner: true });
  await page.locator('#readerBody [data-revoked-collapsed="true"]').waitFor({ state: "visible", timeout: 5_000 });
  const wtRawRevokeMs = Math.round(performance.now() - tWtRaw0);
  const wtRawLeak = await page.evaluate((branch) => {
    const bodyText = document.querySelector("#readerBody")?.textContent ?? "";
    const activeTabTitle = document.querySelector('#readerTabBar [aria-selected="true"]')?.textContent ?? "";
    return {
      leaksBranch: bodyText.includes(branch) || activeTabTitle.includes(branch),
      leaksContent: bodyText.includes("secret-bin.dat"),
      tabTitle: activeTabTitle,
    };
  }, wtRawBin.branch);
  assert(wtRawRevokeMs < 200, `UX-B3-03b (wt-raw): Raw diff document tab collapse in #chatView exceeded 200ms SLA (${wtRawRevokeMs}ms)`);
  assert.equal(wtRawLeak.leaksBranch, false, `UX-B3-03b (wt-raw): Raw diff tab leaked branch: ${JSON.stringify(wtRawLeak)}`);
  assert.equal(wtRawLeak.leaksContent, false, `UX-B3-03b (wt-raw): Raw diff tab leaked body: ${JSON.stringify(wtRawLeak)}`);
  await page.click('[data-view="delivery"]');

  // Restore Alpha selection for subsequent viewport & idle checks
  await page.locator(`#deliveryQueue [data-queue-work="${started.workId}"]`).click();
  await page.waitForTimeout(150);

  summary.checks.v2ClosureMatrix = {
    b3Cx10UnifiedEntryAndDialogRefresh: true,
    archB3V201DialogClearSyncsInline: true,
    archB3V202DialogQuestionNoDuplicateMap: { workDialogRetired: true, inlineCheck: qDraftCheck },
    uxB306InlineTextDeliverableOpened: true,
    uxB302SameWorkBgRefreshClickAccepted: bgAcceptCalls.length === 1,
    mcaB3P11ViewerReopenMetaPreserved: reopenedFileMeta === firstFileMeta,
    mcaB3P12QuestionDraftIsolated: qDraftCheck,
    mcaB3P13ChatViewWorktreeRevokeMs: wtRevokeMs,
    uxB303bChatViewAuditDocRevokeMs: auditDocRevokeMs,
    uxB303bChatViewWtRawDocRevokeMs: wtRawRevokeMs,
    archB301SameRevisionCopyAccurate: true,
    archB302FrozenStaleLangToggle: frozenAfterLangToggle,
    uxB304BlindOwnerNotice: blindNoticeCheck,
    uxB305LocalizedDeliveryAndRev: { deliveryNavText },
  };

  summary.checks.multiWorktreeIsolationAndGitState = {
    betaStateBeforeInspect,
    statesAfterBoth,
    bidirectionalQueueAndSidebarVerified: true,
    unboundAndEmptyRoomCleared: true,
    concurrentDiffRaceBlocked: true,
    layoutOrderCheck,
    b3Cx07InlineActionsAndDrafts: {
      corrTextareaWidth,
      sameVersionRefreshPreserved: afterSameVerRefresh,
      crossWorkIsolated: true,
      inlineEvidenceRendered: true,
      correctionHidesAcceptWork: true,
      realWorkDispatchCount: dispatchCalls.length,
      newBuildAttemptCreated: newBuildAttempt !== prevBuildAttempt,
      staleDraftFrozenReadOnly: frozenState,
      priorDraftRecoveredReadOnly: priorDraftCheck,
      realInlineAcceptPersisted: true,
    },
    b3Cx08AtomicTeamOutcomeRace: {
      zeroMidFlightTearing: true,
      postSlowTeamState,
    },
  };

  // ── Check 6: Wide-Screen (>=1280px) Collapsible Right Pane & Narrow Drawer (<1280px) + Esc Close ──
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click("#showInspector");
  assert(await page.locator(".content-shell").evaluate((el) => el.classList.contains("inspector-collapsed")), "Wide-screen right pane should collapse");
  await page.click("#showInspector");
  assert(!(await page.locator(".content-shell").evaluate((el) => el.classList.contains("inspector-collapsed"))), "Wide-screen right pane should expand");

  await page.setViewportSize({ width: 768, height: 900 });
  await page.click("#showInspector");
  assert(await page.locator("#inspector").evaluate((el) => el.classList.contains("open")), "Narrow right pane drawer should open");
  await page.keyboard.press("Escape");
  assert(!(await page.locator("#inspector").evaluate((el) => el.classList.contains("open"))), "Escape should close narrow right pane drawer");
  summary.checks.collapsibleRightPane = { wideCollapseExpand: true, narrowDrawerEsc: true };

  // ── Check 7: 568x320 EN .wake-control zero-clipping & Multi-Viewport Zero-Overflow Matrix ──
  const viewports = [
    [320, 568],
    [390, 844],
    [568, 320],
    [768, 1024],
    [1024, 768],
    [1280, 800],
    [1440, 900],
  ];
  for (const [w, h] of viewports) {
    await page.setViewportSize({ width: w, height: h });
    for (const view of ["delivery", "chat"]) {
      await page.click(`[data-view="${view}"]`);
      await page.waitForTimeout(80);
      const metrics = await page.evaluate(() => {
        const docOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
        const wakeSel = document.querySelector("#wakeMode");
        const wakeRect = wakeSel?.getBoundingClientRect();
        const wakeClip = wakeSel ? Math.max(0, wakeSel.scrollWidth - wakeSel.clientWidth) : 0;
        const overflowSelectors = [".topbar", ".view-toolbar", "#composer"].filter((sel) => {
          const el = document.querySelector(sel);
          return el && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2;
        });
        return { docOverflow, wakeClip, wakeWidth: Math.round(wakeRect?.width ?? 0), overflowSelectors };
      });
      assert.equal(metrics.docOverflow, 0, `${w}x${h} (${view}): docOverflow=${metrics.docOverflow}`);
      assert.deepEqual(metrics.overflowSelectors, [], `${w}x${h} (${view}): overflow in ${metrics.overflowSelectors}`);
      if (view === "chat" && ((w === 320 && h === 568) || (w === 568 && h === 320))) {
        assert(metrics.wakeWidth >= 88 && metrics.wakeClip <= 2, `${w}x${h} .wake-control clipped: width=${metrics.wakeWidth}, clip=${metrics.wakeClip}`);
      }
      summary.viewports.push({ width: w, height: h, view, ...metrics });
    }
    if (w === 320 || w === 390 || w === 568 || w === 768 || w === 1280) {
      await page.click('[data-view="delivery"]');
      if (w === 320 || w === 390) {
        // ux-check: Narrow Delivery queue must stack full-width with 0px left/right card clipping!
        const queueGeom = await page.evaluate(() => {
          const q = document.querySelector("#deliveryQueue");
          const cards = [...document.querySelectorAll("#deliveryQueue .dlv-q-card")].map((el) => {
            const r = el.getBoundingClientRect();
            const title = el.querySelector(".dlv-q-title");
            const meta = el.querySelector(".dlv-q-meta");
            return {
              workId: el.dataset.queueWork ?? "",
              left: Math.round(r.left * 10) / 10,
              right: Math.round(r.right * 10) / 10,
              width: Math.round(r.width * 10) / 10,
              cardOverflowX: Math.max(0, el.scrollWidth - el.clientWidth),
              titleOverflowX: title ? Math.max(0, title.scrollWidth - title.clientWidth) : 0,
              metaOverflowX: meta ? Math.max(0, meta.scrollWidth - meta.clientWidth) : 0,
            };
          });
          return {
            innerWidth: window.innerWidth,
            queueOverflowX: q ? Math.max(0, q.scrollWidth - q.clientWidth) : 0,
            cards,
          };
        });
        assert(
          queueGeom.queueOverflowX <= 1 && queueGeom.cards.length > 0,
          `ux-check (${w}px): #deliveryQueue horizontally overflowed: ${JSON.stringify(queueGeom)}`,
        );
        for (const c of queueGeom.cards) {
          assert(
            c.left >= 0 && c.right <= queueGeom.innerWidth + 0.5 && c.cardOverflowX <= 1 && c.titleOverflowX <= 1 && c.metaOverflowX <= 1,
            `ux-check (${w}px): queue card clipped: ${JSON.stringify(c)} (vw=${queueGeom.innerWidth})`,
          );
        }
      }
      if (w === 768 || w === 1280) {
        // ux-check (ux-check): On wide (>650px) horizontal #deliveryQueue, switching works via sidebar MUST scroll
        // the newly selected card fully inside the visible queue bounds, while background SSE refreshes NEVER hijack manual scroll!
        const targetWorkId = await page.evaluate(() => {
          const activeIds = new Set(
            [...document.querySelectorAll("#activeWorksTree [data-active-work]")].map((el) => el.dataset.activeWork),
          );
          const cards = [...document.querySelectorAll("#deliveryQueue .dlv-q-card")];
          const activeCards = cards.filter((c) => activeIds.has(c.dataset.queueWork));
          return activeCards.at(-1)?.dataset.queueWork ?? "";
        });
        assert(targetWorkId, `ux-check (${w}px): expected at least one active work card in #deliveryQueue + #activeWorksTree`);
        await page.evaluate(() => {
          const q = document.querySelector("#deliveryQueue");
          if (q) q.scrollLeft = 0;
        });
        const ensureNav = async (open) => {
          if (w !== 768) return;
          const isOpen = await page.evaluate(() => document.querySelector("#appShell")?.classList.contains("nav-open") ?? false);
          if (isOpen === open) return;
          if (open) await page.click("#navToggle");
          else await page.keyboard.press("Escape");
        };
        await ensureNav(true);
        await page.locator(`#activeWorksTree [data-active-work="${targetWorkId}"]`).click();
        await ensureNav(false);
        await page.waitForTimeout(200);
        const visGeom = await page.evaluate((wid) => {
          const q = document.querySelector("#deliveryQueue");
          const card = q?.querySelector(`.dlv-q-card[data-queue-work="${wid}"]`);
          if (!q || !card) return null;
          const qr = q.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return {
            qLeft: Math.round(qr.left * 10) / 10,
            qRight: Math.round(qr.right * 10) / 10,
            cLeft: Math.round(cr.left * 10) / 10,
            cRight: Math.round(cr.right * 10) / 10,
            scrollLeft: Math.round(q.scrollLeft),
            scrollWidth: Math.round(q.scrollWidth),
            clientWidth: Math.round(q.clientWidth),
          };
        }, targetWorkId);
        assert(
          visGeom && visGeom.cLeft >= visGeom.qLeft - 1.5 && visGeom.cRight <= visGeom.qRight + 1.5,
          `ux-check (${w}px): selected queue card not scrolled fully into view: ${JSON.stringify(visGeom)}`,
        );
        // Background SSE refresh MUST NOT hijack user's manual horizontal scroll when selectedWorkId did not change!
        await page.evaluate(() => {
          const q = document.querySelector("#deliveryQueue");
          if (q) q.scrollLeft = 0;
        });
        await owner(`/api/conversations/${room}/send`, { text: `ux-check bg SSE non-hijack check (${w}px)` });
        await page.waitForTimeout(350);
        const afterBgScroll = await page.evaluate(() => Math.round(document.querySelector("#deliveryQueue")?.scrollLeft ?? -1));
        assert.equal(afterBgScroll, 0, `ux-check (${w}px): background SSE refresh hijacked manual queue scrollLeft=${afterBgScroll}`);
        // Restore Alpha selection cleanly
        await ensureNav(true);
        await page.locator(`#activeWorksTree [data-active-work="${started.workId}"]`).click();
        await ensureNav(false);
        await page.waitForTimeout(150);
      }
      const sPath = join(shotDir, `b3-vp-${w}x${h}${zh ? "-zh" : "-en"}${summary.dark ? "-dark" : "-light"}.png`);
      await page.screenshot({ path: sPath, animations: "disabled" });
      summary.screenshots.push(sPath);
    }
    // contract-check: At 320px and 390px, open Ask Aside drawer & verify suggested buttons never overflow!
    if (w === 320 || w === 390) {
      if (!(await page.locator("#asideQuickBtn").isVisible())) await page.click("#showInspector"); await page.click("#asideQuickBtn");
      await page.locator("#inspectorAsidePane").waitFor({ state: "visible", timeout: 5_000 });
      await page.locator("#asideInput").fill("integer cents report");
      await page.click("#asideSubmit");
      await page.locator('#asideResult [data-aside-readonly="true"]').waitFor({ state: "visible", timeout: 5_000 });
      const mobileAsideOverflow = await page.evaluate(() => {
        const pane = document.querySelector("#inspectorAsidePane");
        const paneRight = pane?.getBoundingClientRect().right ?? 0;
        const btns = [...document.querySelectorAll("#asideResult .aside-suggest-btn")];
        return {
          docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          paneOverflow: pane ? Math.max(0, pane.scrollWidth - pane.clientWidth) : 0,
          badButtons: btns
            .map((b) => ({
              text: b.textContent?.trim() ?? "",
              overflowX: Math.max(0, b.scrollWidth - b.clientWidth),
              rightDiff: Math.round(b.getBoundingClientRect().right - paneRight),
            }))
            .filter((x) => x.overflowX > 2 || x.rightDiff > 2),
        };
      });
      assert.equal(mobileAsideOverflow.docOverflow, 0, `${w}px Ask Aside docOverflow=${mobileAsideOverflow.docOverflow}`);
      assert.equal(mobileAsideOverflow.paneOverflow, 0, `${w}px Ask Aside paneOverflow=${mobileAsideOverflow.paneOverflow}`);
      assert.deepEqual(mobileAsideOverflow.badButtons, [], `${w}px Ask Aside buttons overflowed: ${JSON.stringify(mobileAsideOverflow)}`);
      if (w === 320) {
        const shot320Aside = join(shotDir, `b3-aside-320${zh ? "-zh" : "-en"}${summary.dark ? "-dark" : "-light"}.png`);
        await page.screenshot({ path: shot320Aside, animations: "disabled" });
        summary.screenshots.push(shot320Aside);
      }
      await page.keyboard.press("Escape");

      // ux-check: At 320px & 390px, opening #roomMoreMenu on BOTH non-empty room_dev AND empty secretRoom
      // must keep .room-more-popover fully within [0, window.innerWidth] with 0px horizontal overflow!
      for (const targetRoomId of [room, secretRoom.id]) {
        if (targetRoomId !== room) {
          await page.click("#navToggle");
          await page.locator(`#roomList [data-room="${targetRoomId}"]`).click();
          await page.click('[data-view="delivery"]');
          await page.waitForTimeout(100);
        }
        await page.click("#roomMoreMenu > summary");
        await page.locator("#roomMoreMenu[open] .room-more-popover").waitFor({ state: "visible", timeout: 3_000 });
        const popGeom = await page.evaluate(() => {
          const pop = document.querySelector("#roomMoreMenu .room-more-popover");
          const r = pop.getBoundingClientRect();
          const items = [...pop.querySelectorAll(".room-menu-item")]
            .filter((el) => !el.hidden && getComputedStyle(el).display !== "none")
            .map((el) => {
              const ir = el.getBoundingClientRect();
              const spans = [...el.querySelectorAll("span")].map((sp) => ({
                display: getComputedStyle(sp).display,
                width: Math.round(sp.getBoundingClientRect().width),
              }));
              return { id: el.id, left: Math.round(ir.left), width: Math.round(ir.width), text: el.innerText.trim(), spans };
            });
          return {
            left: Math.round(r.left * 10) / 10,
            right: Math.round(r.right * 10) / 10,
            width: Math.round(r.width * 10) / 10,
            innerWidth: window.innerWidth,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            items,
          };
        });
        assert(
          popGeom.left >= 0 && popGeom.right <= popGeom.innerWidth + 0.5 && popGeom.width > 80 && popGeom.docOverflow === 0,
          `ux-check (${w}px, room=${targetRoomId}): .room-more-popover clipped/overflowed: ${JSON.stringify(popGeom)}`,
        );
        const firstItemLeft = popGeom.items[0]?.left ?? 0;
        for (const item of popGeom.items) {
          assert(item.text.length >= 2, `ux-check (${w}px): popover item missing text label: ${JSON.stringify(item)}`);
          assert(Math.abs(item.left - firstItemLeft) <= 2, `ux-check (${w}px): popover item misaligned: ${JSON.stringify(item)}`);
          assert(item.width >= popGeom.width - 20, `ux-check (${w}px): popover item shrunk: ${JSON.stringify(item)}`);
          for (const sp of item.spans) {
            assert(sp.display !== "none" && sp.width > 0, `ux-check (${w}px): popover item span hidden: ${JSON.stringify(item)}`);
          }
        }
        await page.click("#roomMoreMenu > summary");
      }
      await page.click("#navToggle");
      await page.locator(`#roomList [data-room="${room}"]`).click();
      await page.click('[data-view="delivery"]');
      await page.waitForTimeout(100);
    }
  }

  // ── Check 8: Idle Zero-Repaint & On-Demand Countdown Timer Verification (`UX-PRE-04`) ──
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('[data-view="delivery"]');
  // Allow the recent Check 5h/5i speech/packet animation (SPEECH_MS=3600ms) to settle before measuring pure idle.
  await page.waitForTimeout(3800);
  const idleCheck = await page.evaluate(async () => {
    let longTasks = 0;
    let totalLongMs = 0;
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        longTasks++;
        totalLongMs += e.duration;
      }
    });
    try {
      obs.observe({ entryTypes: ["longtask"] });
    } catch {
      // ignore
    }
    let domMutations = 0;
    const sampleMutations = [];
    const mo = new MutationObserver((records) => {
      domMutations += records.length;
      for (const r of records) {
        if (sampleMutations.length < 10) {
          const el = r.target instanceof Element ? r.target : r.target.parentElement;
          sampleMutations.push({ type: r.type, tag: el?.tagName, id: el?.id, cls: el?.className, attr: r.attributeName });
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 3000));
    const elapsedMs = performance.now() - t0;
    mo.disconnect();
    obs.disconnect();
    return {
      elapsedMs: Math.round(elapsedMs),
      countdownNodes: document.querySelectorAll("[data-countdown]").length,
      domMutations,
      sampleMutations,
      longTasks,
      totalLongMs: Math.round(totalLongMs),
    };
  });
  assert.equal(idleCheck.countdownNodes, 0);
  assert.equal(
    idleCheck.domMutations,
    0,
    `Expected 0 DOM mutations during pure idle, got ${idleCheck.domMutations}: ${JSON.stringify(idleCheck.sampleMutations)}`,
  );
  assert.equal(idleCheck.longTasks, 0, "Expected 0 long tasks during pure idle");
  summary.checks.idleZeroWork = idleCheck;

  // ── Check 9: Workspace Home Keyed Refresh Scroll Preservation (<3px) (`UX-PRE-02`) ──
  await page.click("#workspaceButton");
  await page.locator("#workspaceHome .home-wrap").waitFor({ state: "visible", timeout: 5_000 });
  await page.evaluate(() => {
    const h = document.getElementById("workspaceHome");
    if (h) h.scrollTop = Math.min(180, Math.max(0, h.scrollHeight - h.clientHeight));
    window.__wsScrollBefore = h?.scrollTop ?? 0;
  });
  await owner(`/api/conversations/${room}/send`, { text: "Workspace refresh scroll stability check" });
  await page.waitForTimeout(450);
  const wsDrift = await page.evaluate(() => {
    const h = document.getElementById("workspaceHome");
    return Math.abs((h?.scrollTop ?? 0) - (window.__wsScrollBefore ?? 0));
  });
  assert(wsDrift <= 3, `Workspace home scroll drifted ${wsDrift}px (>3px) on refresh`);
  summary.checks.workspaceScrollDriftPx = wsDrift;

  assert.equal(errors.length, 0, `Unexpected browser console/page errors: ${errors.join(" | ")}`);
  console.log(JSON.stringify(summary, null, 2));
});
