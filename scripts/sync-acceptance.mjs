// Exercise the production transcript readers, HTTP, SQLite, SSE and Web.
// The files are generated in a private fixture directory. No model calls.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NativeTurnAdapter,
  codexDialect,
  claudeDialect,
  antigravityDialect,
  codexCli,
  claudeCli,
  antigravityCli,
} from "@keelbay/adapters";
import { fixtureRequest } from "./fixture-http.ts";
import { runBrowser } from "./web-fixture.mjs";

const files = {};
const line = (provider, index, text) => {
  const timestamp = new Date().toISOString();
  const row =
    provider === "codex"
      ? {
          type: "response_item",
          timestamp,
          payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
        }
      : provider === "claude"
        ? {
            type: "user",
            timestamp,
            uuid: "r" + index,
            sessionId: "conversation",
            cwd: dirname(files[provider]),
            message: { content: text },
          }
        : {
            step_index: index,
            type: "USER_INPUT",
            status: "DONE",
            created_at: timestamp,
            content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>",
          };
  return JSON.stringify(row) + "\n";
};
const providers = ["codex", "claude", "antigravity"];
function native(home, onTurnEnd) {
  const cd = join(home, "codex", "sessions"),
    cl = join(home, "claude", "projects"),
    ag = join(home, "antigravity");
  files.codex = join(cd, "2026", "12", "14", "rollout-test-conversation.jsonl");
  files.claude = join(cl, "project", "conversation.jsonl");
  files.antigravity = join(ag, "brain", "conversation", ".system_generated", "logs", "transcript_full.jsonl");
  for (const provider of providers) {
    mkdirSync(dirname(files[provider]), { recursive: true });
    const meta =
      provider === "codex"
        ? JSON.stringify({ type: "session_meta", payload: { id: "conversation", cwd: home } }) + "\n"
        : "";
    writeFileSync(
      files[provider],
      meta + Array.from({ length: 24 }, (_, i) => line(provider, i, provider + " record " + i + (i === 14 ? " Evidence".repeat(85) : ""))).join(""),
    );
  }
  return [
    [codexDialect(cd), codexCli],
    [claudeDialect(cl), claudeCli],
    [antigravityDialect(ag), antigravityCli],
  ].map(
    ([dialect, cli], i) =>
      new NativeTurnAdapter({
        id: providers[i] + "-native",
        dialect,
        cli,
        mcp: { command: "unavailable", args: [] },
        onTurnEnd,
      }),
  );
}

await runBrowser(
  async ({ page, runtime, owner, dir, base }) => {
    const updates = [], automatic = [];
    const states = [];
    const unsubscribe = runtime.bus.onEvent((e) => {
      if (e.eventType === "NativeSyncChanged") states.push(e.payload.state);
    });
    try {
      const ids = {};
      for (const provider of providers) {
        const slot = await owner("/api/sessions", {
          provider,
          nativeIdentity: "conversation",
          adapterId: provider + "-native",
          displayName: provider + " audit",
        });
        ids[provider] = slot.id;
        assert.equal(runtime.bus.listNativeEvents(slot.id).length, 20);
      }
      const messages = page.locator("#messages");
      const status = page.locator("#recordStatus");
      const visible = async (text) => page.locator("#chatView").getByText(text, { exact: false }).first().waitFor();
      const capture = async (name, width) => {
        await page.setViewportSize({ width, height: 850 });
        await page.screenshot({ path: dir + name + width + ".png", animations: "disabled" });
        const layout = await messages.evaluate((el) => {
          const area = el.getBoundingClientRect(),
            tag = document.getElementById("recordStatus").getBoundingClientRect();
          return {
            overflow: el.scrollWidth - el.clientWidth,
            visible: tag.top >= 0 && tag.height > 0 && tag.bottom <= area.top + 1 && tag.right <= innerWidth + 1,
          };
        });
        assert(layout.visible && layout.overflow <= 1, JSON.stringify(layout));
        console.log(JSON.stringify({ name, width, ...layout }));
      };
      for (const provider of providers) {
        const id = ids[provider],
          file = files[provider];
        await page.setViewportSize({ width: 1360, height: 900 });
        await page.locator('.session-row[data-session="' + id + '"]').click();
        await page.locator("#nativeChatTab").click();
        await visible(provider + " record 23");
        assert(!(await messages.innerText()).includes(provider + " record 0\n"));
        assert.match(await status.innerText(), /Recent entries/);
        // Include time waiting for the daemon. Do not prompt the reader or
        // refresh the page. A native update should not replace earlier rows.
        const expanded = messages.locator(".native-event details").first();
        await expanded.locator("summary").click();
        const token = await expanded.elementHandle();
        const prior = await expanded.evaluate((el) => {
          el.scrollIntoView({ block: "center", behavior: "instant" });
          el.querySelector("summary").focus({ preventScroll: true });
          return el.getBoundingClientRect().top;
        });
        for (let k = 0; k < 3; k++) {
          const marker = provider + " automatic " + k;
          let observed;
          const off = runtime.bus.onEvent((event) => {
            if (event.eventType === "NativeEventObserved" && event.payload.sessionId === id)
              observed = performance.now();
          });
          const start = performance.now();
          try {
            appendFileSync(file, line(provider, k + 24, marker));
            await page.waitForFunction((value) =>
              [...document.querySelectorAll("#messages .native-event .native-body")].some((el) => el.textContent === value),
              marker,
            );
            const painted = performance.now();
            assert(observed);
            const reading = await token.evaluate((el) => ({
              retained: el.isConnected && el.open && el.contains(document.activeElement),
              top: el.getBoundingClientRect().top,
            }));
            const sample = {
              provider, k, commitMs: Math.round(observed - start), screenMs: Math.round(painted - start),
              retained: reading.retained, shift: Math.round(Math.abs(prior - reading.top)),
            };
            console.log(JSON.stringify({ automatic: sample }));
            automatic.push(sample);
          } finally {
            off();
          }
        }
        await token.dispose();
        if (await expanded.evaluate((el) => el.open)) await expanded.locator("summary").click();
        await messages.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        const cp = runtime.bus.nativeCheckpoints.get(id);
        const next = line(provider, 27, provider + " verified increment");
        appendFileSync(file, next.slice(0, -1));
        await runtime.syncNative(id);
        await visible("Entry incomplete");
        assert.equal(runtime.bus.nativeCheckpoints.get(id).cursor, cp.cursor);
        assert(!(await messages.innerText()).includes("verified increment"));
        const started = performance.now();
        appendFileSync(file, "\n");
        await runtime.syncNative(id);
        await visible(provider + " verified increment");
        await visible("Recent entries");
        updates.push({ provider, ms: +(performance.now() - started).toFixed(2) });
        await runtime.syncNative(id);
        assert.equal(runtime.bus.listNativeEvents(id).filter((e) => e.text.includes("verified increment")).length, 1);
        await capture(provider, 1360);
        const pending = file + ".unavailable";
        renameSync(file, pending);
        await runtime.syncNative(id);
        await visible("Read interrupted");
        assert((await messages.innerText()).includes("verified increment"));
        const previous = states.length;
        await runtime.syncNative(id);
        assert.equal(states.length, previous);
        if (provider === "codex") await capture("interrupted", 390);
        renameSync(pending, file);
        await runtime.syncNative(id);
        await status.getByText("Read interrupted").waitFor({ state: "hidden" });
        assert(!runtime.bus.nativeCheckpoints.get(id).error);
        appendFileSync(file, "not-json\n" + line(provider, 28, "x".repeat(7999) + "💡end"));
        await runtime.syncNative(id);
        await visible("Gaps in record");
        assert.match(await status.innerText(), /1 unreadable line/);
        assert.match(await status.innerText(), /1 shortened entry/);
        const tip = runtime.bus.listNativeEvents(id).at(-1);
        assert.equal(tip.clipped, true);
        assert(!tip.text.includes("\uFFFD") && !/[\uD800-\uDBFF]…$/.test(tip.text));
        if (provider === "codex") await capture("gaps", 320);
      }
      assert.equal(states.filter((s) => s === "restored").length, 3);
      assert.equal(states.filter((s) => s === "interrupted").length, 3);
      // Drive the production subscription or its polling fallback and
      // keep a previously expanded record from another binding off the screen.
      const current = ids.antigravity;
      appendFileSync(files.antigravity, line("antigravity", 29, "automatic poll marker"));
      await visible("automatic poll marker");
      const endpoint = base + "/api/sessions/" + current + "/native";
      const pageOne = await (await fixtureRequest(endpoint + "?limit=1")).json();
      assert.equal(pageOne.hasEarlier, true);
      assert.equal(pageOne.events.length, 1);
      assert.equal(pageOne.events[0].text, "automatic poll marker");
      assert.equal((await fixtureRequest(endpoint + "?limit=0")).status, 422);
      await owner("/api/sessions/" + current + "/rebind", { nativeIdentity: "another" });
      await page.waitForFunction(
        () => !document.getElementById("messages").textContent.includes("automatic poll marker"),
      );
      const rebound = await (await fixtureRequest(endpoint)).json();
      assert(rebound.bindingEpoch > pageOne.bindingEpoch);
      assert.equal(rebound.events.length, 0);
      console.log(
        JSON.stringify({
          automaticRefresh: true,
          oldEntriesAfterRebind: rebound.events.length,
          visibleLimit: pageOne.events.length,
          hasEarlier: pageOne.hasEarlier,
        }),
      );
      assert.equal(runtime.bus.deliveries.length, 0);
      assert.equal(runtime.bus.receipts.length, 0);
      assert.equal(automatic.length, 9);
      assert(automatic.every((s) => s.retained && s.shift <= 1), "native reading interrupted");
      assert(automatic.every((s) => s.screenMs < 2000), "automatic refresh too slow on this local volume");
      console.log(JSON.stringify({ updates, states, deliveries: 0, receipts: 0 }));
    } finally {
      unsubscribe();
    }
  },
  { native },
);
