// Build the Web app first. This optional browser check uses installed Playwright
// and an isolated local workspace. It never connects to an existing daemon.
import { fixtureRequest } from "./fixture-http.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { preview } from "vite";
export const zh = process.argv.includes("--zh");
const { chromium } = await import(process.env.KEELBAY_PLAYWRIGHT ?? "playwright");
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { startServer } from "../packages/daemon/src/server.ts";
import { KeelbayClient } from "../packages/mcp/src/client.ts";
// On macOS, taking the first frame immediately after a viewport resize
// can repeat the old compositor surface at the bottom of the screenshot.
// Allow layout and one completed paint before capturing visual evidence.
export async function captureFrame(page,path) {
  await page.evaluate(async ()=>{
    await document.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  });
  return page.screenshot({path,animations:"disabled"});
}

export async function runBrowser(test, { seedDemo = true, native = () => [], beforePair, intelligenceDisabled } = {}) {
  process.env.KEELBAY_REQUIRE_EXPLICIT_HOME ??= "1";
  const dir = mkdtempSync(join(tmpdir(), "keelbay-ui-")) + "/";
  console.log("Browser evidence", dir);
  const home = realpathSync(mkdtempSync(dir + "isolated-"));
  process.env.KEELBAY_HOME = home;
  const { server, runtime, port } = await startServer(0, {
    seedDemo,
    ...(intelligenceDisabled ? { intelligenceDisabled: true } : {}),
    native: native === "live" ? undefined : (onTurnEnd, mcp) => native(home, onTurnEnd, mcp),
  });
  try {
    await pairedBrowser(test, {runtime,port,seedDemo,dir,beforePair});
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(home, { recursive: true, force: true });
  }
}

// Also usable with the isolated native fixture that owns its daemon lifecycle.
export async function pairedBrowser(test, {runtime,port,seedDemo=false,dir,beforePair}) {
  assert.equal(runtime.paths.home, realpathSync(process.env.KEELBAY_HOME));
  const base = "http://127.0.0.1:" + port;
  let vite, browser;
  try {
    vite = await preview({
      configFile: false,
      root: fileURLToPath(new URL("../apps/web", import.meta.url)),
      preview: { port: 0, host: "127.0.0.1", proxy: { "/api": { target: base, changeOrigin: true } } },
    });
    browser = await chromium.launch({ executablePath: process.env.KEELBAY_CHROME, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 930 } });
    const page = await context.newPage();
    if (process.argv.includes("--dark")) await page.emulateMedia({ colorScheme: "dark" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("dialog", (d) => d.accept());
    page.setDefaultTimeout(10000);
    const worker = (id) => new KeelbayClient(base, { sessionId: id });
    const call = (id, name, params) => worker(id).invoke("keelbay_" + name, params);
    const click = (action) =>
      page
        .locator('[data-work="' + action + '"]')
        .first()
        .click();
    const ui = page.locator("#contextView");
    const owner = async (p, b) => {
      const r = await fixtureRequest(base + p, { method: "POST", body: JSON.stringify(b) });
      const result = await r.json();
      assert(r.ok, result.error);
      return result;
    };
    const tool = (n, b = {}) => owner("/api/tools/keelbay_" + n, b);
    try {
      const assets = new Map();
      page.on("response", async (r) => {
        if (r.url().includes("/assets/") && r.ok()) {
          const file = r.url().split("/").at(-1);
          assets.set(file, (await r.body().catch(() => [])).length);
        }
      });
      await page.goto("http://127.0.0.1:" + vite.httpServer.address().port + "/");
      await page.locator("#ownerCode").waitFor();
      if (process.argv.includes("--dark")) {
        await page.locator("#offline [data-appearance]").click();
        await page.locator("#appearanceDialog[open]").waitFor();
        assert.equal(await page.locator("#appearanceDialog input:checked").getAttribute("value"), "system");
        await page.keyboard.press("Escape");
        assert(await page.locator("#ownerCode").isVisible());
      }
      await page.waitForTimeout(450);
      await page.screenshot({ path: dir + "pair.png" });
      await beforePair?.({ page, dir });
      const { stdout } = await promisify(execFile)("npm", ["run", "pair"], {
        env: { ...process.env, KEELBAY_PORT: String(port) },
      });
      const code = stdout.trim().split("\n").pop();
      await page.fill("#ownerCode", "invalid-code-fixture");
      await page.click("#connectOwner button");
      await page.getByText(/code is invalid/).waitFor();
      await page.fill("#ownerCode", code);
      await page.click("#connectOwner button");
      await page.locator("#offline").waitFor({ state: "hidden" });
      await page.reload();
      await page.locator(seedDemo ? "#openWork" : "#workspaceHome").waitFor();
      assert.equal(await page.locator("#offline").isVisible(), false);

      if (zh) {
        await page.click("#sidebar [data-appearance]");
        await page.selectOption("#languageChoice", "zh-CN");
        await page.keyboard.press("Escape");
        assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
      }
      const resources = () => [...assets.entries()];
      const initial = await resources();
      console.log(JSON.stringify({ initial }));
      assert(!initial.some(([name]) => /elk-|cpp-|emacs-lisp-|learning-|diagram-/.test(name)));
      await test({ page, dir, runtime, owner, tool, call, ui, click, errors, resources, base });
      assert.deepEqual(errors, []);
    } catch (e) {
      console.log(errors, await ui.innerText().catch(() => ""));
      await page.screenshot({ path: dir + "failed.png" });
      throw e;
    }
  } finally {
    await browser?.close();
    if (vite) await new Promise((resolve) => vite.httpServer.close(resolve));
  }
}

// Let Chrome complete the real, paired request. Hold delivery to the UI
// even if a subsequent selection aborts the original request.
export async function delayToolResponse(page, tool, fields) {
  await page.evaluate(({ tool, fields }) => {
    const actual = window.fetch;
    const release = Promise.withResolvers();
    const complete = Promise.withResolvers();
    window.slowTool = { release: release.resolve, result: complete.promise };
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/keelbay_" + tool)) return actual(url, options);
      const body = JSON.parse(options.body);
      if (!Object.entries(fields).every(([key, value]) => body[key] === value)) return actual(url, options);
      window.fetch = actual;
      const response = await actual(url, options);
      const text = await response.text();
      complete.resolve({ status: response.status, data: JSON.parse(text) });
      await release.promise;
      return new Response(text, { status: response.status });
    };
  }, { tool, fields });
  return {
    arrived: () => page.evaluate(() => window.slowTool.result),
    release: () => page.evaluate(() => window.slowTool.release()),
  };
}
