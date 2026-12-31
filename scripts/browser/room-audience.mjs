import assert from "node:assert/strict";
import { runBrowser } from "../web-fixture.mjs";

await runBrowser(async ({ page, owner, runtime }) => {
  const { bus, modules } = runtime;
  const title = "Monthly review";
  const create = async actor => {
    const room = await owner("/api/rooms", { title });
    await owner("/api/rooms/" + room.id + "/members", { participantId: actor, historyScope: "since_join" });
    return room.id;
  };
  const first = await create("p_builder");
  const second = await create("p_reviewer");
  const preview = async id => {
    await page.click('#roomList [data-room="' + id + '"]');
    await page.click("[data-view=chat]");
    await page.fill("#messageInput", "Draft");
    await page.click("#previewQuery");
    const label = await page.innerText("#queryDescription");
    assert.ok(label.includes(title));
    await page.keyboard.press("Escape");
    return label;
  };
  const a = await preview(second);
  const b = await preview(first);
  assert.ok(a.includes("@reviewer") && b.includes("@builder") && a !== b);
  for (const targeted of [false, true]) {
    const id = targeted ? await create("p_builder") : first;
    await page.click('#roomList [data-room="' + id + '"]');
    const text = "confidential " + id;
    await page.fill("#messageInput", text);
    if (targeted) await page.selectOption("#sendTarget", "s_builder");
    await page.setInputFiles("#fileInput", {
      name: "statement.csv", mimeType: "text/csv", buffer: Buffer.from("amount\n100"),
    });
    const post = "/api/conversations/" + id + "/send";
    const requests = [];
    const before = () => [bus.messageCount, bus.deliveries.length];
    const counts = before();
    await page.route("**" + post, async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1)
        await owner("/api/rooms/" + id + "/members", { participantId: "p_reviewer", historyScope: "since_join" });
      await route.continue();
    });
    const send = async () => {
      const response = page.waitForResponse(r => r.url().endsWith(post));
      await page.click("#sendButton");
      return (await response).status();
    };
    assert.equal(await send(), 409);
    const change = page.locator("#audienceChange");
    await change.waitFor();
    await page.waitForSelector('#sendButton[aria-busy="false"]');
    assert.match(await change.innerText(), /@reviewer/);
    assert.equal(await page.inputValue("#messageInput"), text);
    assert.match(await page.innerText("#attachmentPreview"), /statement.csv/);
    const [file] = requests[0].artifactIds;
    assert.ok(file);
    for (const actor of ["s_builder", "s_reviewer"]) assert.equal(modules.artifactAccess(actor, file), undefined);
    await change.locator("button").click();
    await change.waitFor({ state: "hidden" });
    assert.equal(requests.length, 1);
    assert.deepEqual(before(), counts);
    assert.equal(await send(), 200);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].artifactIds, [file]);
    assert.equal(requests[1].idempotencyKey, requests[0].idempotencyKey);
    assert.notEqual(requests[1].expectedAudience, requests[0].expectedAudience);
    assert.deepEqual(before(), [counts[0] + 1, counts[1] + Number(targeted)]);
    assert.ok(modules.artifactAccess("s_reviewer", file));
  }
});
