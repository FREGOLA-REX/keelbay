// Web UI Chrome E2E Acceptance Suite:
// Verifies ALL Web UI fixes in live Chrome (EN/ZH, Light/Dark, 320px responsive):
//  1) `--off` (intelligenceDisabled: true) graceful empty state in Learning tab with 0 HTTP 404/500
//  2) `codexHint` isolated-auth notice rendered cleanly in Learning panel
//  3) `toggle-evolution` from global pause (never inverts)
//  4) Curator-studied cross-project `kind: "method"` appears in Evolution section (isEvolvable)
//  5) Reason-free 1-click `undo` on active `playbook`/`skill`
//  6) `feedback/v1` and `tidy_ledger` background jobs omit dead `curator_record` button
//  7) Inline `promote` form preserves draft (`stopPropagation`) and supports `retireSource`
//  8) `memory_findings` shows `appliedMaintenance` + 1-click atomic `take_back` (0 ledger pollution)
//     and `memory_resolve` works cleanly for BOTH `promote` (with replacement) and `rescope` (with targetScope) -> 0 HTTP 422
//  9) `jointWith` paired two-layer proposal card renders cleanly
// 10) Calibration & Gain Gate panel renders inspect/gain-report actions
import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { runBrowser, zh } from "../web-fixture.mjs";
import { defaultModelBindings } from "../../packages/daemon/src/modules/learning/model-roles.ts";

// ── Part 1: `--off` hard escape hatch -> 0 HTTP 404/500 & graceful degraded Learning view ──
await runBrowser(
  async ({ page, ui }) => {
    const badStatuses = [];
    page.on("response", (res) => {
      if (res.url().includes("/api/") && res.status() >= 400) {
        badStatuses.push(`${res.status()} ${res.url()}`);
      }
    });
    await page.click("#openContext");
    await ui.locator("[data-tab=learning]").click();
    await ui.locator("#contextBody:not([inert])").waitFor();
    await page.waitForTimeout(300);
    const bodyText = await ui.innerText();
    assert.match(bodyText, /disabled|已禁用|--off|KEELBAY_DISABLE_INTELLIGENCE/i, "Expected graceful --off empty state in Learning tab: " + bodyText);
    await page.setViewportSize({ width: 320, height: 740 });
    const overflow = await ui.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, "Expected 0 horizontal overflow on --off Learning tab at 320px, got " + overflow);
    assert.deepEqual(badStatuses, [], "Expected ZERO 4xx/5xx API responses under --off: " + JSON.stringify(badStatuses));
  },
  { intelligenceDisabled: true },
);

// ── Part 2: Full Learning Web UI controls, memory_resolve, promote, take_back, jointWith, method & undo ──
await runBrowser(async ({ page, ui, tool, runtime }) => {
  const roomId = "room_dev";
  const builder = "s_builder";
  const badStatuses = [];
  page.on("response", (res) => {
    if (res.url().includes("/api/") && res.status() >= 400) {
      badStatuses.push(`${res.status()} ${res.url()}`);
    }
  });

  const reg = runtime.modules.service("learning");
  const bindings = defaultModelBindings({ codex: false, antigravity: true });
  reg.runtime.setReadiness({
    hosts: {
      codex: false,
      antigravity: true,
      codexHint: "Codex CLI detected, but KEELBAY_ISOLATED_CODEX_HOME/auth.json is not configured.",
    },
    semantic: { ready: false },
  });

  const setPolicy = async (patch) => {
    const cur = (await tool("learning_overview")).policy;
    return tool("learning_configure", {
      expectedRevision: cur.revision,
      enabled: cur.enabled,
      paused: cur.paused,
      evolutionPaused: cur.evolutionPaused ?? false,
      dailySteps: cur.dailySteps,
      idleSeconds: cur.idleSeconds,
      backfill: cur.backfill,
      maintenance: cur.maintenance,
      autoCapture: cur.autoCapture,
      semantic: cur.semantic,
      models: cur.models,
      ...patch,
    });
  };

  // Start paused globally so we can prove `toggle-evolution` never inverts global pause!
  await setPolicy({
    enabled: ["memory", "individual", "team"],
    paused: true,
    evolutionPaused: true,
    autoCapture: true,
    maintenance: "on",
    models: { bindings, dailyCalls: 80, perRoot: 32, timeoutSeconds: 60 },
  });

  const project = await tool("project_set", {
    title: "Ledger Ops",
    sources: [roomId],
  });
  const sendGrant = async (text, objective, withProject = true) => {
    const { message } = await runtime.bus.send({
      conversationId: roomId,
      senderId: "user",
      source: "user",
      text,
      target: { kind: "participant", id: "user" },
      idempotencyKey: randomBytes(12).toString("hex"),
    });
    const row = (await tool("search", { roomId, query: "" })).matches.find((m) => m.messageId === message.id);
    const selection = { source: roomId, refs: [row.ref], recipient: builder, allowLearning: true, objective, ...(withProject ? { projectId: project.id } : {}) };
    const { preview } = await tool("context_preview", selection);
    return (await tool("context_grant", { selection, preview, idempotencyKey: message.id })).id;
  };
  const pinOf = (v) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });

  // 1) Seed 2 duplicate project memories + 1 project memory for inline promote + 1 active playbook for reason-free 1-click undo
  const g1 = await sendGrant("Retry webhook deliveries with 500ms exponential backoff up to 4 retries.", "dup 1");
  const g2 = await sendGrant("Outbound webhook retry backoff starts at 500ms with max 4 retries.", "dup 2");
  const g3 = await sendGrant("Ledger Ops API responses always include X-Trace-Id header for debugging.", "promote target");
  const g4 = await sendGrant("Release briefs always include Summary and Verification headings.", "playbook undo", false);
  const g5 = await sendGrant("Cross-project review workflow requires independent verification before sign-off.", "abstract method", false);
  const g6 = await sendGrant("Adapter builder local shortcut: run vitest with --bail=1 during triage.", "rescope target", false);

  const vDup1 = await tool("memory_propose", {
    topic: "Webhook Backoff A", kind: "decision", scope: { kind: "project", id: project.id }, grants: [g1],
    content: "Retry webhook deliveries with 500ms exponential backoff up to 4 retries.",
  });
  await tool("asset_decide", { ...pinOf(vDup1), action: "adopt", reason: "Seed dup A" });

  const vDup2 = await tool("memory_propose", {
    topic: "Webhook Backoff B", kind: "decision", scope: { kind: "project", id: project.id }, grants: [g2],
    content: "Outbound webhook retry backoff starts at 500ms with max 4 retries.",
  });
  await tool("asset_decide", { ...pinOf(vDup2), action: "adopt", reason: "Seed dup B" });

  const vProm = await tool("memory_propose", {
    topic: "Trace Header Policy", kind: "decision", scope: { kind: "project", id: project.id }, grants: [g3],
    content: "Ledger Ops API responses always include X-Trace-Id header for debugging.",
  });
  await tool("asset_decide", { ...pinOf(vProm), action: "adopt", reason: "Seed promote target" });

  const vRescope = await tool("memory_propose", {
    topic: "Local Vitest Shortcut", kind: "lesson", scope: { kind: "room", id: roomId }, grants: [g6],
    content: "Adapter builder local shortcut: run vitest with --bail=1 during triage.",
  });
  await tool("asset_decide", { ...pinOf(vRescope), action: "adopt", reason: "Seed rescope target" });

  const vPb = await tool("individual_propose", {
    scope: { kind: "room", id: roomId }, topic: "Release Brief Playbook", grants: [g4],
    method: {
      kind: "playbook", applies: "Release briefs", excludes: "One-line pings",
      instructions: "Include Summary and Verification headings.",
      rules: [{ id: "r1", principle: "Add Summary & Verification", except: "Pings", verify: "Check headings", stop: "Never omit" }],
    },
  });
  await tool("asset_decide", { ...pinOf(vPb), action: "adopt", reason: "Adopt playbook" });

  // 2) Seed a Curator-studied cross-project `kind: "method"` (mode: "memory", study: "study-method-1")
  //    AND a `jointWith` paired two-layer candidate + `feedback/v1` and `tidy_ledger` background jobs!
  let methodId = "";
  let teamPartnerId = "";
  let indPartnerId = "";
  let maintJobId = "";
  runtime.store.command(runtime.bus, (tx) => {
    const vm = reg.propose(
      tx, "memory", { grants: [g5], topic: "Cross-Project Independent Check", scope: { kind: "workspace" }, parents: [] },
      "method", JSON.stringify({
        kind: "method",
        instructions: "Coordinator assigns independent author and verifier before release.",
        applies: "Cross-project releases",
        excludes: "Single-file typo edits",
        requires: { roles: ["coordinator", "worker", "reviewer"], tools: ["keelbay_work_get"], evidence: [] },
      }), { study: "study-method-1" },
    );
    methodId = vm.id;

    const vIndComp = reg.propose(
      tx, "individual", { grants: [g4], topic: "Paired Clearing Policy", scope: { kind: "room", id: roomId }, parents: [] },
      "skill", JSON.stringify({
        kind: "skill", instructions: "Verify both vault totals.", applies: "Clearing reviews", excludes: "Docs",
        rules: [{ id: "chk", principle: "Verify both vaults", except: "Docs", verify: "Sum check", stop: "Missing file" }],
        references: [{ title: "Checklist", body: "Check both vault subtotals before signing." }],
      }), {},
    );
    const vTeamMain = reg.propose(
      tx, "team", { grants: [g4], topic: "Paired Clearing Policy", scope: { kind: "room", id: roomId }, parents: [] },
      "team", JSON.stringify({
        members: ["s_lead", "s_reviewer"],
        contracts: [{
          when: { fileAccess: "partitioned" }, mode: "parallel", primary: "s_lead", review: "independent",
          duties: [
            { member: "s_lead", responsibility: "Read north vault", tools: ["keelbay_work_get"] },
            { member: "s_reviewer", responsibility: "Read south vault", tools: ["keelbay_work_get"] },
            { member: "s_builder", responsibility: "Review totals", tools: ["keelbay_work_get"] },
          ],
          handoff: "Cite subtotals.", disagreement: "Ask owner.", refuse: "Reject unsupported sums.",
        }],
      }), { reviewCheck: vIndComp },
    );
    teamPartnerId = vTeamMain.id;
    indPartnerId = vIndComp.id;

    // Seed finished `feedback/v1` and `tidy_ledger` jobs (must NOT show dead `curator_record` button!)
    const mkJob = (id, role, refs) => {
      const job = {
        id, mode: "individual", purpose: role, refs, state: "finished", steps: 1, cursor: 1,
        provider: "isolated-model", account: "native", startEpoch: 1, createdAt: new Date().toISOString(),
        model: {
          mode: "individual", role, refs, key: "k-" + id, root: "r-" + id,
          route: bindings.review, revision: 1, inputHash: "h-" + id, authorization: "a-" + id,
          charge: "recorded",
        },
      };
      runtime.store.putRecord(tx, "learning.jobs", id, job);
      runtime.store.records("learning.jobs").set(id, job);
    };
    mkJob("job-fb-1", "learning_evaluator", ["feedback/v1", roomId, "m1", builder]);
    mkJob("job-tidy-1", "learning_study", ["tidy_ledger/v1", "bucket-1", "sig-1", "m1", "m2"]);
  });

  // 3) Run a controlled `memory_maintenance` job that produces:
  //    - 1 auto-applied lossless merge (`appliedMaintenance`) for 1-click atomic `take_back`
  //    - 1 `promote` suggestion (tests `memory_resolve` with `replacement`)
  //    - 1 `rescope` suggestion (tests `memory_resolve` with `targetScope`)
  await setPolicy({ paused: false, evolutionPaused: false });
  const scheduler = reg.runtime;
  scheduler.execute = async ({ route, prompt, authorize }) => {
    authorize("controlled-w4");
    const payload = JSON.parse(prompt.split("\n").at(-1));
    const byTopic = (t) => payload.versions.find((v) => v.topic === t);
    const mDup1 = byTopic("Webhook Backoff A");
    const mDup2 = byTopic("Webhook Backoff B");
    const mProm = byTopic("Trace Header Policy");
    const mResc = byTopic("Local Vitest Shortcut");
    return {
      ...route,
      session: "s-w4-maint",
      text: JSON.stringify({
        suggestions: [
          {
            action: "merge",
            versions: [mDup1.id, mDup2.id],
            reason: "Exact duplicate webhook backoff rules.",
            source: mDup1.sources[0],
            quote: "500ms exponential backoff",
          },
          {
            action: "promote",
            versions: [mProm.id],
            reason: "Promote scrubbed trace-header policy to workspace scope.",
            source: mProm.sources[0],
            quote: "X-Trace-Id header",
          },
          {
            action: "rescope",
            versions: [mResc.id],
            reason: "Narrow local vitest shortcut to adapter builder session.",
            source: mResc.sources[0],
            quote: "vitest with --bail=1",
            targetScope: { kind: "session", id: builder },
          },
        ],
      }),
      usage: { input: 60, output: 50 },
    };
  };
  const maintReq = { operation: "memory_maintenance", refs: [vDup1.id, vDup2.id, vProm.id, vRescope.id], idempotencyKey: "w4-maint-1" };
  const { preview: maintPrev } = await tool("memory_curate_preview", maintReq);
  const maintJob = await tool("memory_curate", { model: { ...maintReq, preview: maintPrev }, immediate: true });
  maintJobId = maintJob.id;
  for (let i = 0; i < 40; i++) {
    await runtime.modules.tick();
    const cur = (await tool("learning_overview")).jobs.find((j) => j.id === maintJobId);
    if (cur && cur.state === "finished") break;
    await page.waitForTimeout(80);
  }
  const maintFindings = await tool("memory_findings", { jobId: maintJobId });
  assert.ok(maintFindings.appliedMaintenance.length >= 1, "Expected auto-applied lossless maintenance entries");
  assert.equal(maintFindings.appliedMaintenance[0].action, "merge");

  // Also run a manual-confirm (`autoCapture: false`) maintenance job with `rescope` so we test the UI `memory_resolve` rescope button live!
  const g7 = await sendGrant("Room note to narrow: check staging metrics before rollout.", "rescope manual", false);
  const vRescManual = await tool("memory_propose", {
    topic: "Staging Metrics Check", kind: "lesson", scope: { kind: "room", id: roomId }, grants: [g7],
    content: "Room note to narrow: check staging metrics before rollout.",
  });
  await tool("asset_decide", { ...pinOf(vRescManual), action: "adopt", reason: "Seed manual rescope target" });
  await setPolicy({ autoCapture: false });
  scheduler.execute = async ({ route, prompt, authorize }) => {
    authorize("controlled-w4-2");
    const payload = JSON.parse(prompt.split("\n").at(-1));
    const m = payload.versions.find((v) => v.topic === "Staging Metrics Check");
    return {
      ...route,
      session: "s-w4-maint-2",
      text: JSON.stringify({
        suggestions: [{
          action: "rescope",
          versions: [m.id],
          reason: "Narrow staging metrics reminder to adapter builder.",
          source: m.sources[0],
          quote: "check staging metrics",
          targetScope: { kind: "session", id: builder },
        }],
      }),
      usage: { input: 40, output: 30 },
    };
  };
  const rescReq = { operation: "memory_maintenance", refs: [vRescManual.id], idempotencyKey: "w4-maint-resc" };
  const { preview: rescPrev } = await tool("memory_curate_preview", rescReq);
  const rescJob = await tool("memory_curate", { model: { ...rescReq, preview: rescPrev }, immediate: true });
  for (let i = 0; i < 40; i++) {
    await runtime.modules.tick();
    const cur = (await tool("learning_overview")).jobs.find((j) => j.id === rescJob.id);
    if (cur && cur.state === "finished") break;
    await page.waitForTimeout(80);
  }
  await setPolicy({ autoCapture: true });

  // Re-pause globally right before opening Web UI to verify `toggle-evolution` from global pause!
  await setPolicy({ paused: true, evolutionPaused: true });

  const clickSettled = async (loc) => {
    await loc.click();
    await page.waitForTimeout(80);
    if (await page.locator("#confirmDialog[open]").count()) {
      await page.click("#confirmSubmit");
    }
    await ui.locator("#contextBody:not([inert])").waitFor();
  };
  await page.reload();
  await page.click("#openContext");
  await clickSettled(ui.locator("[data-tab=learning]"));

  // Check 1: `codexHint` notice visible
  await ui.locator("[data-codex-hint]").waitFor();
  const configHint = ui.locator("[data-codex-hint] > summary");
  assert.match(await configHint.innerText(), /Codex/);
  assert.doesNotMatch(await ui.innerText(), /KEELBAY_ISOLATED_CODEX_HOME/);
  await configHint.click();
  assert.match(await ui.locator("[data-codex-hint]").innerText(), /Codex CLI.*(isolated|独立隔离)/i);

  // Check 2: `toggle-evolution` from global `paused: true` unpauses BOTH instead of inverting!
  await clickSettled(ui.locator('[data-learning="toggle-evolution"]'));
  const ovAfterToggle = await tool("learning_overview");
  assert.equal(ovAfterToggle.policy.paused, false, "toggle-evolution from global pause must clear paused");
  assert.equal(ovAfterToggle.policy.evolutionPaused, false, "toggle-evolution from global pause must clear evolutionPaused");

  // Check 3: Calibration & Gain Gate inspect controls render real structured data (zero crashes, zero #contextError!)
  await ui.locator('[data-model="calibration-inspect"]').locator("xpath=ancestor::details[1]/summary").click();
  await clickSettled(ui.locator('[data-model="calibration-inspect"]'));
  assert.equal((await ui.locator("#contextError").innerText()).trim(), "", "Expected empty #contextError after calibration-inspect");
  const calText = await ui.locator("[data-calibration-status]").innerText();
  assert.match(calText, /0\/\d+/, "Expected calibration complete/total ratio, got: " + calText);
  assert.doesNotMatch(calText, /undefined|NaN/i, "Expected no undefined/NaN in calibration panel: " + calText);
  assert.match(calText, zh ? /真实同组对照 \d+/ : /Real A\/A cases \d+/, "Expected realAA count in calibration panel: " + calText);

  await clickSettled(ui.locator('[data-model="gain-report"]'));
  assert.equal((await ui.locator("#contextError").innerText()).trim(), "", "Expected empty #contextError after gain-report");
  // C76: Default layer presents human 1-sentence conclusion; raw case counts live inside collapsed tech details.
  const gainHeadline = await ui.locator("[data-gain-report] [data-gain-summary]").innerText();
  assert(gainHeadline.trim().length > 10, "C76: Expected human headline in [data-gain-summary], got: " + gainHeadline);
  const gainDetails = ui.locator("[data-gain-report] [data-gain-reconcile-guards]");
  assert.equal(await gainDetails.evaluate((el) => el.open), false, "C76: Raw counts/guards must be collapsed by default");
  await gainDetails.locator("summary").click();
  const gainText = await ui.locator("[data-gain-report]").innerText();
  assert.match(gainText, /(Enrolled cases|入池样本):\s*\d+/, "Expected enrolled cases in expanded gain-report: " + gainText);
  assert.doesNotMatch(gainText, /undefined|NaN/i, "Expected no undefined/NaN in gain-report: " + gainText);

  // Check 4: Curator-studied `kind: "method"` appears in Evolution section formatted cleanly (NOT raw JSON!) & paired `jointWith` renders!
  assert.equal(
    await ui.locator(`[data-versions="evolution"] [data-version="${methodId}"]`).count(),
    1,
    "Studied cross-project method must render in Evolution section (isEvolvable)",
  );
  const methodCardText = await ui.locator(`[data-version="${methodId}"]`).innerText();
  assert.doesNotMatch(methodCardText, /"requires":\s*\{/, "Studied method must render formatted text, not raw JSON: " + methodCardText);
  assert.equal(
    await ui.locator(`[data-versions="memory"] [data-version="${methodId}"]`).count(),
    0,
    "Studied cross-project method must NOT render in Memory section",
  );
  assert.equal(
    await ui.locator(`[data-version="${teamPartnerId}"] [data-learning="linked"][value="${indPartnerId}"]`).count(),
    1,
    "Paired joint team+skill proposal link must render",
  );
  // Also assert `toggle-evolution` from non-paused state works cleanly (pauses evolution only, leaves global paused=false!).
  await clickSettled(ui.locator('[data-learning="toggle-evolution"]'));
  const ovPausedEvoOnly = await tool("learning_overview");
  assert.equal(ovPausedEvoOnly.policy.paused, false);
  assert.equal(ovPausedEvoOnly.policy.evolutionPaused, true);
  await clickSettled(ui.locator('[data-learning="toggle-evolution"]'));
  const ovUnpausedAgain = await tool("learning_overview");
  assert.equal(ovUnpausedAgain.policy.paused, false);
  assert.equal(ovUnpausedAgain.policy.evolutionPaused, false);

  // Check 5: Reason-free 1-click `undo` on active Playbook works from Web UI without typing a reason!
  const pbCard = ui.locator(`[data-version="${vPb.id}"]`);
  const recipient = pbCard.locator('input[name="recipient"][value="s_reviewer"]');
  const outputs = pbCard.locator('[data-model="outputs"]');
  await clickSettled(outputs);
  const handoff = pbCard.locator(".practice-handoff");
  const save = handoff.locator("button[type=submit]");
  assert.ok(await save.isDisabled());
  await recipient.check();
  assert.ok(await save.isEnabled());
  await handoff.locator("[data-handoff-cancel]").click();
  assert.equal(await handoff.count(), 0);
  await clickSettled(outputs);
  assert.ok(!(await recipient.isChecked()));
  await recipient.check();
  await clickSettled(pbCard.locator('[data-model-details] button[type="submit"]'));
  const approved = (await tool("learning_overview")).versions.find(v => v.id === vPb.id);
  assert.deepEqual(approved.workOutputRecipients, ["s_reviewer"]);
  assert.deepEqual(approved.readers.map(r => r.id), [builder]);
  await clickSettled(outputs);
  assert.ok(await recipient.isChecked());
  assert.ok(await save.isDisabled());
  assert.ok(!(await handoff.locator("[data-handoff-warning]").isVisible()));
  await recipient.uncheck();
  assert.ok(await handoff.locator("[data-handoff-warning]").isVisible());
  await clickSettled(pbCard.locator('[data-model-details] button[type="submit"]'));
  assert.equal((await tool("learning_overview")).versions.find(v => v.id === vPb.id).workOutputRecipients, undefined);
  await clickSettled(pbCard.locator('[data-learning="undo"]'));
  const pbAfterUndo = (await tool("learning_overview")).versions.find((v) => v.id === vPb.id);
  assert.equal(pbAfterUndo.status, "retired");
  assert.equal(pbAfterUndo.active, false);

  // Check 6: `feedback/v1` and `tidy_ledger` jobs have NO dead `curator_record` button
  const findingsBtn = ui.locator(`[data-model="findings"][value="${maintJobId}"]`);
  await findingsBtn.locator("xpath=ancestor::details[1]/summary").click();
  assert.equal(await ui.locator('[data-model="record"][value="k-job-fb-1"]').count(), 0, "feedback/v1 job must NOT render dead curator_record button");
  assert.equal(await ui.locator('[data-model="record"][value="k-job-tidy-1"]').count(), 0, "tidy_ledger job must NOT render dead curator_record button");

  // Check 7: `memory_findings` shows `appliedMaintenance` + 1-click atomic `take_back` AND `memory_resolve` (promote + rescope) with 0 HTTP 422!
  await clickSettled(findingsBtn);
  const ledgerBeforeTakeBack = runtime.store.records("memory.ledger").size;
  await clickSettled(ui.locator('[data-model="maint-take-back"]').first());
  const ovAfterTb = await tool("learning_overview");
  assert.equal(ovAfterTb.versions.find((v) => v.id === vDup1.id).active, true, "take_back must restore source 1");
  assert.equal(ovAfterTb.versions.find((v) => v.id === vDup2.id).active, true, "take_back must restore source 2");
  assert.equal(runtime.store.records("memory.ledger").size, ledgerBeforeTakeBack, "atomic take_back must NOT pollute memory.ledger");

  // Re-open findings and click `memory_resolve` for `promote` (from maintJobId) AND `rescope` (from rescJob.id) -> 0 HTTP 422!
  const resolveSuggestion = async (btn, promote) => {
    await clickSettled(btn);
    const editor = ui.locator("[data-resolve-form]");
    assert.equal(await editor.isVisible(), true);
    assert.equal(await editor.locator("textarea").count(), promote ? 1 : 0);
    if (promote) {
      await editor.locator("textarea").fill("Workspace generalized trace header rule confirmed by owner");
      assert.equal(await editor.evaluate(form => form.checkValidity()), false);
      await editor.locator("[name=confirmGeneral]").check();
    }
    await editor.locator("[name=reason]").fill("Scope and source checked");
    assert.equal(await editor.evaluate(form => form.checkValidity()), true);
    await clickSettled(editor.locator("button[type=submit]"));
  };
  const openFindings = async (jid) => {
    const btn = ui.locator(`[data-model="findings"][value="${jid}"]`);
    const det = btn.locator("xpath=ancestor::details[1]");
    if ((await det.getAttribute("open")) === null) await det.locator(":scope > summary").click();
    await clickSettled(btn);
  };
  await openFindings(maintJobId);
  const promoteResolveBtn = ui.locator('[data-model="resolve"]').first();
  assert.ok((await promoteResolveBtn.count()) >= 1, "Expected resolve button for promote");
  await resolveSuggestion(promoteResolveBtn, true); // promote with replacement -> 0 HTTP 422!
  assert.equal((await ui.locator("#contextError").innerText()).trim(), "", "Expected empty #contextError after promote resolve");
  await openFindings(rescJob.id);
  await resolveSuggestion(ui.locator('[data-model="resolve"]').first(), false); // rescope with targetScope -> 0 HTTP 422!
  assert.equal((await ui.locator("#contextError").innerText()).trim(), "", "Expected empty #contextError after rescope resolve");
  const ovAfterResolves = await tool("learning_overview");
  assert.ok(
    ovAfterResolves.versions.some((v) => v.scope.kind === "workspace" && v.topic === vProm.topic && v.status === "current"),
    "memory_resolve promote must create an adopted workspace version in learning_overview",
  );
  assert.ok(
    ovAfterResolves.versions.some((v) => v.scope.kind === "session" && v.topic === vRescManual.topic && v.status === "current"),
    "memory_resolve rescope must create an adopted session-scoped version in learning_overview",
  );

  // Check 8: Inline `promote` form inside restored project memory card (`vDup1`) preserves draft (`stopPropagation`) + `retireSource` checkbox!
  const promCard = ui.locator(`[data-version="${vDup1.id}"]`);
  await clickSettled(promCard.locator('[data-model="promote"]'));
  const promForm = promCard.locator("[data-promote-form]");
  await promForm.waitFor();
  await promForm.locator('input[name="topic"]').click();
  await promForm.locator('input[name="topic"]').fill("Workspace Backoff Policy");
  await promForm.locator('textarea[name="content"]').fill("All workspace webhook deliveries use 500ms exponential backoff up to 4 retries.");
  await promForm.locator('input[name="retireSource"]').check();
  await promForm.locator('input[name="confirmGeneral"]').check();
  await clickSettled(promForm.locator('button[type="submit"]'));
  const ovAfterInlineProm = await tool("learning_overview");
  assert.ok(
    ovAfterInlineProm.versions.some((v) => v.scope.kind === "workspace" && v.topic === "Workspace Backoff Policy"),
    "Inline promote form must create workspace memory candidate",
  );
  assert.equal(
    ovAfterInlineProm.versions.find((v) => v.id === vDup1.id)?.status,
    "retired",
    "Inline promote with retireSource=true must retire source project version",
  );
  assert.equal((await ui.locator("#contextError").innerText()).trim(), "", "Expected empty #contextError at end of the learning scenario");

  // Check 9: 320px responsive check (0 horizontal overflow) & 0 4xx/5xx API responses!
  await page.setViewportSize({ width: 320, height: 740 });
  const overflow = await ui.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(overflow <= 1, "Expected 0 horizontal overflow at 320px, got " + overflow);
  assert.deepEqual(badStatuses, [], "Expected ZERO 4xx/5xx API errors across all learning UI actions: " + JSON.stringify(badStatuses));

  console.log(JSON.stringify({
    learningStudio: "ok",
    lang: zh ? "zh" : "en",
    dark: process.argv.includes("--dark"),
    overflow,
    apiErrors: badStatuses.length,
  }));
});
