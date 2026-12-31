// Hold a real search open and change filters before it returns. Also
// exercise an ordinary keyboard selection with a failed catalog refresh.
import assert from "node:assert/strict";
import { runBrowser, captureFrame } from "../web-fixture.mjs";

await runBrowser(async ({ page, ui, dir, owner, runtime, tool }) => {
  const seed = async (title) => {
    const { id } = await owner("/api/rooms", { title });
    await owner("/api/conversations/" + id + "/send", {
      text: title + " record", target: { kind: "participant", id: "user" },
    });
    return id;
  };
  const a = await seed("First"), b = await seed("Second"), c = await seed("Third");
  const group = await tool("project_set", { title: "Only second", sources: [b] });
  const deliveries = runtime.bus.deliveries.length;
  const results = ui.locator(".context-entry");
  const field = name => ui.locator(`#contextForm [name="${name}"]`);
  const source = field("source");
  const idle = () => ui.locator("#contextBody:not([aria-busy])").waitFor();
  const change = async (select, value) => { await select.selectOption(value); await idle(); };
  const click = async op => { await ui.locator(`[data-context="${op}"]`).click(); await idle(); };
  const shot = name => captureFrame(page, dir + name + ".png");
  const searches = [], previews = [];
  page.on("request", req => {
    if (req.url().endsWith("/keelbay_search")) searches.push(req.postDataJSON().source);
    if (req.url().endsWith("/keelbay_context_preview")) previews.push(req.postDataJSON());
  });
  const expectScope = async (id, text) => {
    assert.equal(await source.inputValue(), id);
    assert.equal(await results.count(), 1);
    assert((await results.innerText()).includes(text + " record"));
  };
  const preview = async () => {
    await click("share");
    await field("recipient").selectOption("s_builder");
    await field("objective").fill("Verify only selected records");
    await ui.locator("#contextForm button.primary").click();
    await ui.locator("#reviewEntries").waitFor();
    await idle();
    return ui.locator("#reviewEntries").innerText();
  };

  await page.click("#openContext");
  await idle();
  await change(source, a);
  await expectScope(a, "First");
  await page.click("#closeContext");
  await ui.waitFor({ state: "hidden" });
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route("**/api/tools/keelbay_search", async route => {
    arrived.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  searches.length = 0;
  await page.click("#openContext");
  await arrived.promise;
  // Assert the real interaction fence, then deliver two already queued
  // DOM events. Recent Playwright refuses selectOption on inert controls.
  // The trusted keyboard path below still runs on the ordinary active UI.
  try {
    await source.evaluate((field, values) => {
      if (!field.closest("[inert]")) throw Error("Expected a locked source during search");
      for (const value of values) {
        field.value = value;
        if (field.value !== value) throw Error("Missing source option");
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }, [b, c]);
  } finally {
    release.resolve();
  }
  await idle();
  await expectScope(c, "Third");
  assert.deepEqual(searches, [a, c]);
  await results.locator("input").check();
  const ref = await results.locator("input").getAttribute("data-ref");
  await shot("latest");

  const failCatalog = () => page.route("**/api/tools/keelbay_context_overview", route =>
    route.fulfill({ status: 503, json: { error: "temporary_unavailable" } }), { times: 1 });
  await failCatalog();
  await source.evaluate(el => el.addEventListener("change", event => el.dataset.trusted = String(event.isTrusted)));
  // Native type-ahead selects the Coordinator in both languages.
  await source.press("c");
  assert.equal(await source.getAttribute("data-trusted"), "true");
  await ui.locator("#contextError details.tech-details > summary").click();
  await ui.locator("#contextError details.tech-details code").getByText("temporary_unavailable", { exact: true }).waitFor();
  await idle();
  await expectScope(c, "Third");
  assert(await results.locator("input").isChecked());
  await shot("catalog-failed");

  await failCatalog();
  await change(field("project"), group.id);
  assert.equal(await field("project").inputValue(), "");
  await expectScope(c, "Third");
  assert(await results.locator("input").isChecked());

  // Intentional cross-source selections are still possible. Handoff scope
  // must use the checked references even if the current filter differs.
  await change(source, a);
  await expectScope(a, "First");
  const selected = await preview();
  assert.match(selected, /Third record/);
  assert.doesNotMatch(selected, /First record|Second record/);
  assert.deepEqual(previews[0].refs, [ref]);
  assert(!previews[0].source);
  await shot("selected-preview");
  await click("editShare");
  await click("back");
  await change(field("project"), group.id);
  await expectScope(b, "Second");
  assert(await ui.locator("#chosenRecords").isHidden());
  assert(!(await results.locator("input").isChecked()));
  await results.locator("input").check();
  const second = await results.locator("input").getAttribute("data-ref");
  const revised = await preview();
  assert.match(revised, /Second record/);
  assert.doesNotMatch(revised, /First record|Third record/);
  assert.deepEqual(previews[1].refs, [second]);
  assert.equal(previews[1].projectId, group.id);
  await shot("project-preview");
  assert.equal((await tool("context_overview")).grants.length, 0);
  assert.equal(runtime.bus.deliveries.length, deliveries);
  console.log(JSON.stringify({ a, b, c, searches, selections: previews.map(p => p.refs), published: 0, extraWakes: 0 }));
});
