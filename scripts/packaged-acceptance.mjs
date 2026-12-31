// Exercise the installed package from an empty cwd, with an isolated home.
// Only OS browser dispatch is substituted. No provider login or prompts.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const { chromium } = await import(process.env.KEELBAY_PLAYWRIGHT ?? "playwright");
const run = promisify(execFile);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const archive = resolve(process.argv[2] ?? `dist/keelbay-workspace-${version}.tgz`);
const root = mkdtempSync(join(tmpdir(), "keelbay-install-"));
const shots = mkdtempSync(join(tmpdir(), "keelbay-first-run-"));
const cwd = join(root, "empty folder");
mkdirSync(cwd);
const bin = join(root, "install", "node_modules", ".bin");
const cli = join(bin, "keelbay");
const mcp = join(bin, "keelbay-mcp");
const socket = join(root, "open.sock");
const env = {
  PATH: [root, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  HOME: root, TMPDIR: root, KEELBAY_HOME: join(root, "workspace"),
  KEELBAY_PORT: "0", KEELBAY_OPEN_SOCKET: socket,
};
const opener = createServer();
const launch = Promise.withResolvers();
opener.once("connection", (stream) => {
  let url = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => { url += chunk; });
  stream.on("end", () => launch.resolve(url));
});
let browser, child, finished;
const start = async (...args) => {
  child = spawn(cli, ["up", ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  finished = once(child, "exit");
  let log = "", diagnostic = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { diagnostic += chunk; });
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw Error(diagnostic.slice(-500));
    const base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    const code = log.match(/minutes\)\n([\w-]+)\n/)?.[1];
    if (base && (!args.length || code)) return { base, code, logs: () => log + diagnostic };
    await sleep(50);
  }
  throw Error("Workspace did not start");
};
const stop = async () => {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  const [status] = await finished;
  clearTimeout(force);
  assert.equal(status, 0);
};
try {
  await run("npm", ["install", "--offline", "--no-fund", "--no-audit", "--prefix", join(root, "install"),
    "--cache", join(root, "empty-cache"), archive], { cwd, env });
  console.log("Installed offline using an empty cache. Browser evidence", shots);
  const installed = createRequire(join(root, "install/node_modules/keelbay-workspace/package.json"));
  assert.equal(typeof installed("fs-native-extensions").tryLock, "function");
  const verOut = (await run(cli, ["--version"], { cwd, env })).stdout.trim();
  assert.equal(verOut, `keelbay ${version}`);
  await assert.rejects(run(cli, ["pair"], { cwd, env }), /Start Keelbay first/);
  const config = (await run(mcp, ["--print-config"], { cwd, env })).stdout;
  assert(config.includes("keelbay-workspace/bin/keelbay-mcp.mjs"));
  opener.listen(socket);
  await once(opener, "listening");
  writeFileSync(join(root, process.platform === "darwin" ? "open" : "xdg-open"), `#!/usr/bin/env node
require("node:net").connect(process.env.KEELBAY_OPEN_SOCKET).end(process.argv[2])
`, { mode: 0o700 });
  browser = await chromium.launch({ executablePath: process.env.KEELBAY_CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  page.setDefaultTimeout(10000);
  const errors = [], requests = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (request) => requests.push(request.url()));
  const first = await start();
  const url = await Promise.race([launch.promise, sleep(12000, "", { ref: false })]);
  assert(url.startsWith(first.base + "/#connect="), "Missing OS launch");
  const code = new URL(url).hash.slice("#connect=".length);
  assert(code && !first.logs().includes(code));
  const status = async path => (await fetch(first.base + path)).status;
  const index = await fetch(first.base + "/");
  assert.equal(index.headers.get("cache-control"), "no-store");
  const asset = (await index.text()).match(/src="(\/assets\/[^"]+\.js)"/)[1];
  const bundle = await fetch(first.base + asset, { method: "HEAD" });
  assert.match(bundle.headers.get("content-type"), /javascript/);
  assert.match(bundle.headers.get("cache-control"), /immutable/);
  assert.equal(await status("/api/health"), 200);
  assert.equal(await status("/api/snapshot"), 401);
  assert.equal(await status("/package.json"), 404);
  assert.equal(await status("/assets/missing.js"), 404);
  await page.goto(url);
  await page.locator("#workspaceHome [data-find-sessions]").first().waitFor();
  const parsedUrl = new URL(page.url());
  assert.equal(parsedUrl.origin + parsedUrl.pathname, first.base + "/");
  assert.equal(parsedUrl.hash, "");
  assert(!page.url().includes(code));
  assert(requests.every(x => !x.includes(code)));
  await page.screenshot({ path: join(shots, "home.png"), animations: "disabled" });
  await page.click("#workspaceHome [data-new-room]");
  await page.fill("#nameInput", "First ledger");
  await page.click("#nameForm button[type=submit]");
  await page.locator("#roomEmpty:not([hidden])").waitFor();
  await page.click("[data-view=chat]");
  const note = "A17 · 收到两笔回款，净额 75.80";
  for (const value of ["A170 · private note", note]) {
    await page.fill("#messageInput", value);
    await page.click("#sendButton");
    await page.locator("#messages").getByText(value, { exact: true }).first().waitFor();
  }
  await page.reload();
  await page.getByText("First ledger", { exact: true }).first().waitFor();
  // Verify first-run auto-enabled intelligence defaults & clean two-zone UI (Memory + Evolution, Advanced collapsed)
  await page.click("#openContext");
  await page.locator("#contextView [data-tab=learning]").click();
  await page.locator("#contextBody:not([aria-busy])").waitFor();
  await page.locator('#contextView [data-section="memory"]').waitFor();
  await page.locator('#contextView [data-section="evolution"]').waitFor();
  assert.equal(await page.locator("#contextView [data-advanced]").evaluate((el) => el.open), false);
  await page.click("#closeContext");
  assert(first.logs().includes("intelligence: active"), "Expected startup readiness log");
  const other = await browser.newPage({ viewport: { width: 390, height: 844 } });
  other.setDefaultTimeout(10000);
  await other.goto(url);
  await other.locator("#ownerCode").waitFor();
  assert.equal(await other.locator("#connectionCommand").innerText(), "keelbay pair");
  await other.screenshot({ path: join(shots, "pair.png"), animations: "disabled" });
  const port = new URL(first.base).port;
  const inUse = { ...env, KEELBAY_PORT: port };
  await assert.rejects(run(cli, ["up", "--no-open"], { cwd, env: inUse }), /port is in use/);
  const issued = await run(cli, ["pair"], { cwd, env: inUse });
  await other.fill("#ownerCode", issued.stdout.trim().split("\n").at(-1));
  await other.click("#connectOwner button");
  await other.locator("#offline").waitFor({ state: "hidden" });
  const client = new Client({ name: "packaged-client", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: mcp, args: ["--daemon", first.base], cwd, env }));
    const invoke = (name, args = {}) => client.callTool({ name: "keelbay_" + name, arguments: args });
    const call = async (name, args) => {
      const result = await invoke(name, args);
      assert(!result.isError, name + " failed");
      return JSON.parse(result.content[0].text);
    };
    assert((await client.listTools()).tools.some(t => t.name === "keelbay_pair"));
    const waiting = await call("pair");
    assert.equal(waiting.state, "waiting");
    await page.click("#openContext");
    const ui = page.locator("#contextView");
    const click = async selector => {
      await ui.locator(selector).click();
      await ui.locator("#contextBody:not([aria-busy])").waitFor();
    };
    await click('[data-tab="pair"]');
    await ui.locator('[name="name"]').fill("Ledger reader");
    await ui.locator('[name="code"]').fill(waiting.code);
    await click("#contextForm button.primary");
    const reader = await call("pair");
    assert.equal(reader.state, "paired");
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(tools, ["keelbay_handoff_update", "keelbay_handoffs", "keelbay_pair", "keelbay_read", "keelbay_search"]);
    assert.deepEqual((await call("search", { query: "A17" })).matches, []);
    await click('[data-tab="history"]');
    await ui.locator('[name="query"]').fill("A17");
    await click("#contextForm button[type=submit]");
    const row = ui.locator("#contextResults .context-entry");
    assert.equal(await row.count(), 1);
    assert((await row.innerText()).includes(note));
    await row.locator("input").check();
    await click('[data-context="share"]');
    await ui.locator('[name="recipient"]').selectOption(reader.sessionId);
    await ui.locator('[name="objective"]').fill("Read the signed amount");
    assert(await ui.locator('[name="once"]').isChecked());
    await click("#contextForm button.primary");
    assert.equal(await ui.locator("#reviewEntries .context-copy").count(), 1);
    await click('[data-context="publish"]');
    const [offer] = await call("handoffs");
    const handoffId = offer.id;
    const update = action => call("handoff_update", { action, handoffId, idempotencyKey: "ledger-read-once" });
    await update("claim");
    const { matches } = await call("search", { query: "", handoffId });
    assert.equal(matches.length, 1);
    const ref = matches[0].ref;
    assert.equal((await call("read", { ref })).text, note);
    assert((await invoke("handoff_update", { handoffId, action: "finish", idempotencyKey: "unrelated" })).isError);
    assert.equal((await call("read", { ref })).text, note);
    await update("finish");
    assert((await invoke("read", { ref })).isError);
    await click('[data-tab="pair"]');
    await click('[data-context="disconnect"]');
    assert((await invoke("search", { query: "A17" })).isError);
    console.log(JSON.stringify({ readOnlyTools: tools.length, exact: 1, opened: 1, finished: true, disconnected: true }));
  } finally {
    await client.close();
  }
  await stop();
  env.KEELBAY_PORT = port;
  const second = await start("--no-open");
  await page.goto(second.base);
  await page.locator("#ownerCode").waitFor();
  await page.fill("#ownerCode", second.code);
  await page.click("#connectOwner button");
  await page.getByText("First ledger", { exact: true }).first().waitFor();
  await page.screenshot({ path: join(shots, "restored.png"), animations: "disabled" });
  // Also verify --off startup keeps intelligence disabled cleanly on a fresh home
  await stop();
  const offHome = join(root, "workspace-off");
  const offChild = spawn(cli, ["up", "--no-open", "--off"], {
    cwd,
    env: { ...env, KEELBAY_HOME: offHome, KEELBAY_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let offLog = "";
  offChild.stdout.on("data", (c) => { offLog += c; });
  for (let i = 0; i < 200 && !offLog.includes("intelligence: off"); i++) await sleep(50);
  assert(offLog.includes("intelligence: off"), "Expected --off intelligence log");
  offChild.kill("SIGTERM");
  await once(offChild, "exit");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ node: process.version, paired: true, replayDenied: true, mcp: true, restored: true, autoIntelligence: true, offFlag: true }));
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page && !page.isClosed()) {
    console.error("Page state", await page.evaluate(() => ({
      dialog: document.querySelector("dialog[open]")?.id,
      error: document.getElementById("contextError")?.textContent,
      view: document.getElementById("viewTitle")?.textContent,
    })).catch(() => "unavailable"));
  }
  throw error;
} finally {
  await browser?.close();
  try { await stop(); } finally {
    opener.close();
    rmSync(root, { recursive: true, force: true });
  }
}
