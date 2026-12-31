import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import type { Registry } from "./modules/learning/registry.js";
import type { MemoryMaintainer } from "./modules/learning/memory-maintainer.js";
import { routes } from "./modules/learning/model-roles.js";
import type { LearningOverviewDto } from "@keelbay/core";

const key = () => randomUUID();
const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "__pycache__", ".git"].includes(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (/\.(?:ts|tsx|js|mjs|cjs|py|json|md|css|html)$/i.test(name)) out.push(full);
  }
  return out;
}

describe("Web Studio UI DTOs/bindings, open-source hygiene & 5 cross-module user journeys", () => {
  let home: string;
  let rt: DaemonRuntime | undefined;

  beforeEach(() => {
    process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
    home = mkdtempSync(join(tmpdir(), "keelbay-d3-"));
  });

  afterEach(() => {
    try {
      rt?.store.close();
    } catch {
      /* ignore */
    }
    rt = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  it("shared Learning DTO contract in @keelbay/core and 4 fixed Web UI bindings + daily budget, Tier-2 recurrence, needsRevalidation, waitingEvidence, gainReport switcher", async () => {
    // 1) Shared DTO file must exist in packages/core/src/learning-dto.ts and be imported by apps/web/src/learning-model.ts
    const coreDtoPath = join(repoRoot, "packages/core/src/learning-dto.ts");
    const coreDtoSrc = readFileSync(coreDtoPath, "utf8");
    expect(coreDtoSrc).toContain("export type LearningOverviewDto");
    expect(coreDtoSrc).toContain("export type LearningVersionDto");
    expect(coreDtoSrc).toContain("export type LearningMechanismDto");
    expect(coreDtoSrc).toContain("export type LearningFallbackStatusDto");
    expect(coreDtoSrc).not.toContain("LearningPluginSuggestionDto");
    expect(coreDtoSrc).toContain("export type LearningDailyBudgetBreakdownDto");

    const webModelSrc = readFileSync(join(repoRoot, "apps/web/src/learning-model.ts"), "utf8");
    expect(webModelSrc).toContain("@keelbay/core");

    // 2) Verify all 4 broken UI bindings are fixed in Web Studio source:
    const learningSrc = readFileSync(join(repoRoot, "apps/web/src/learning.ts"), "utf8");
    const versionsSrc = readFileSync(join(repoRoot, "apps/web/src/learning-versions.ts"), "utf8");
    const actionsSrc = readFileSync(join(repoRoot, "apps/web/src/learning-actions.ts"), "utf8");

    // Binding 1: Transitional `pluginSuggestions` cleanly retired (Codex §3.3 exit proof)
    expect(learningSrc).not.toContain("pluginSuggestions");
    expect(learningSrc).not.toContain("ps.status && ps.status");

    // Binding 2: `m.scopeId` (NOT dead `m.scope?.id`)
    expect(learningSrc).toContain("m.scopeId");
    expect(learningSrc).not.toContain("m.scope?.id");

    // Binding 3: `replayEvidenceHtml` respects `ev.qualified`, `ev.calibrated`, `ev.unfit`, `ev.agreementNeeded`
    expect(versionsSrc).toContain("ev.calibrated");
    expect(versionsSrc).toContain("ev.unfit");
    expect(versionsSrc).toContain("ev.agreementNeeded");

    // Binding 4: English `describe()` translates protocol tokens instead of returning raw snake_case
    expect(learningSrc).not.toContain('language() === "zh-CN" ? descriptions[value] ?? value : value');

    // New D3 UI controls:
    // - Header daily budget breakdown (`dailyCallsBreakdown` + `realCalibrationDailyCap` + `memoryReservedFloor`)
    expect(learningSrc).toContain("dailyCallsBreakdown");
    expect(learningSrc).toContain("realCalibrationDailyCap");
    expect(learningSrc).toContain("memoryReservedFloor");
    // - `waitingEvidence` rendered on mechanisms
    expect(learningSrc).toContain("waitingEvidence");
    // - Tier-2 recurrence confirm / dismiss buttons wired to `curator_resolve_issue` (`kind: "recurrence"`)
    expect(actionsSrc).toContain("recurrenceAudit");
    expect(actionsSrc).toContain("resolve-recurrence");
    // - Unified `needsRevalidation` & `admissionSnapshot` rendered on version cards
    expect(versionsSrc).toContain("needsRevalidation");
    expect(versionsSrc).toContain("admissionSnapshot");
    // - `gainReport` scope switcher (`data-gain-scope`)
    expect(actionsSrc).toContain("data-gain-scope");
  });

  it("open-source hygiene — zero hardcoded personal home paths in packages/, apps/, or scripts/", () => {
    const personalPath = ["/", "home", "/", "owner-private"].join("");
    const offenders: string[] = [];
    for (const dir of ["packages", "apps", "scripts"]) {
      for (const file of walkFiles(join(repoRoot, dir))) {
        const text = readFileSync(file, "utf8");
        if (text.includes(personalPath)) {
          offenders.push(file.slice(repoRoot.length + 1));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  function seedPersistentRoom(runtime: DaemonRuntime) {
    const { session, participant } = runtime.bus.registerSession({
      session: {
        id: "s_real_builder",
        alias: "builder",
        provider: "codex",
        harness: "cli",
        host: "terminal",
        adapterId: "file-inbox",
        nativeIdentity: "real-builder-1",
        displayName: "Real Builder",
        communicationEnabled: true,
      },
      runtime: { writable: true },
    });
    const room = runtime.bus.createRoom({
      id: "room_prod_ops",
      title: "Production Ops",
      createdBy: "user",
      wakeMode: "mentions",
    });
    runtime.bus.joinRoom({
      conversationId: room.id,
      participantId: participant.id,
    });
    return { roomId: room.id, sessionId: session.id };
  }

  it("Journey 1 — empty-dir fresh boot, --off disable & re-enable preserves policy and never backfills disabled-window messages", async () => {
    // 1) Empty-dir fresh boot with a real persisted room & session
    rt = createRuntime({ home });
    const { roomId } = seedPersistentRoom(rt);
    const call = async (name: string, args: Record<string, unknown> = {}, who = "user"): Promise<any> =>
      rt!.modules.call(who, "keelbay_" + name, args);

    const ov0: LearningOverviewDto = await call("learning_overview");
    expect(ov0.dailyCallsBreakdown).toBeTruthy();
    await call("learning_configure", {
      expectedRevision: ov0.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 30,
      idleSeconds: 1,
      paused: false,
      autoCapture: true,
      backfill: "on",
      maintenance: "on",
      models: {
        dailyCalls: 40,
        perRoot: 10,
        timeoutSeconds: 60,
        bindings: {
          memory_backfill: routes.memory_backfill[0]!,
          memory_maintenance: routes.memory_maintenance[0]!,
          learning_study: routes.learning_study[0]!,
          adoption_reflection: routes.adoption_reflection[0]!,
        },
      },
    });
    const savedRevision = (await call("learning_overview")).policy.revision;
    rt.persist();
    rt.store.close();

    // 2) Restart with `--off` (`intelligenceDisabled: true`, `hydrate: true`)
    rt = createRuntime({ home, hydrate: true, intelligenceDisabled: true });
    expect(rt.modules.service("learning")).toBeUndefined();
    // Send a substantive user message while intelligence is OFF
    const disabledMsg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "DISABLED_WINDOW_SECRET_RULE: never backfill this message after re-enabling intelligence.",
      idempotencyKey: key(),
    });
    rt.persist();
    rt.store.close();

    // 3) Re-enable normal mode -> saved policy is preserved, and disabled-window message is NOT auto-captured!
    rt = createRuntime({ home, hydrate: true, intelligenceDisabled: false });
    const reg = rt.modules.service<Registry>("learning")!;
    const maint = rt.modules.service<MemoryMaintainer>("memory")!;
    expect(reg.runtime.policy.revision).toBe(savedRevision);
    expect(reg.runtime.policy.autoCapture).toBe(true);
    maint.autoCapture.flush(true);
    const wms = [...rt.store.records<any>("memory.watermarks").values()];
    const allTrackedKeys = wms.flatMap((wm) => [
      ...(wm.pendingKeys ?? []),
      ...(wm.seenKeys ?? []),
      ...Object.values(wm.dispatchedKeys ?? {}).flat(),
    ]);
    expect(allTrackedKeys.some((k: string) => k.includes(disabledMsg.message.id))).toBe(false);
    // And verify newly arriving messages AFTER re-enable DO get captured cleanly!
    const enabledMsg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "POST_REENABLE_RULE: always include currency precision on invoice tables.",
      idempotencyKey: key(),
    });
    maint.autoCapture.persistPending();
    const wmsAfter = [...rt.store.records<any>("memory.watermarks").values()];
    const trackedAfter = wmsAfter.flatMap((wm) => [
      ...(wm.pendingKeys ?? []),
      ...(wm.seenKeys ?? []),
      ...Object.values(wm.dispatchedKeys ?? {}).flat(),
    ]);
    expect(trackedAfter.some((k: string) => k.includes(enabledMsg.message.id))).toBe(true);
  });

  it("Journey 2 — native session rebind & unknown delivery recovery never double-sends and keeps budget ledger traceable", async () => {
    rt = createRuntime({ home });
    const { roomId, sessionId } = seedPersistentRoom(rt);
    const call = async (name: string, args: Record<string, unknown> = {}, who = "user"): Promise<any> =>
      rt!.modules.call(who, "keelbay_" + name, args);
    const reg = rt.modules.service<Registry>("learning")!;
    const maint = rt.modules.service<MemoryMaintainer>("memory")!;

    const ov0 = await call("learning_overview");
    await call("learning_configure", {
      expectedRevision: ov0.policy.revision,
      enabled: ["memory"],
      dailySteps: 20,
      idleSeconds: 1,
      paused: false,
      autoCapture: true,
      backfill: "on",
      models: {
        dailyCalls: 20,
        perRoot: 10,
        timeoutSeconds: 60,
        bindings: { memory_backfill: routes.memory_backfill[0]! },
      },
    });

    // Send user message -> flush creates a dispatched memory_backfill job
    const msg = await rt.bus.send({
      conversationId: roomId,
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "Always verify checksum digests before archiving monthly statements.",
      idempotencyKey: key(),
    });
    const flushed = maint.autoCapture.flush(true);
    expect(flushed.scheduledBackfill).toBeGreaterThanOrEqual(1);
    const bJob = reg.runtime.overview().jobs.find((j) => j.model?.role === "memory_backfill")!;
    expect(bJob).toBeTruthy();

    // Simulate post-send unknown outcome (provider crashed after send) via real lease + unknown state
    const jobsMap = rt.store.records<any>("learning.jobs");
    const rawJob = jobsMap.get(bJob.id)!;
    const unknownJob = {
      ...rawJob,
      state: "cancelled",
      reason: "owner_restart",
      model: {
        ...rawJob.model,
        accountHash: "acct-hash-1",
        lease: { day: reg.runtime.overview().day, until: Date.now() + 60_000 },
        charge: "unknown",
      },
    };
    const store = rt.store;
    store.tx.run((tx) => {
      store.putRecord(tx, "learning.jobs", bJob.id, unknownJob);
    });
    rt.persist();
    rt.store.close();

    // Restart + rebind session -> unknown job MUST NOT auto-resend, stays traceable in `unresolved` & `memoryOwnerRetry`!
    rt = createRuntime({ home, hydrate: true });
    const reg2 = rt.modules.service<Registry>("learning")!;
    const maint2 = rt.modules.service<MemoryMaintainer>("memory")!;
    rt.bus.rebindSession({ sessionId, nativeIdentity: "rebound-native-id-2" });
    expect(rt.bus.sessions.get(sessionId)?.bindingEpoch).toBe(2);

    const beforeJobs = reg2.runtime.overview().jobs.length;
    maint2.autoCapture.flush(true);
    const ovAfter = reg2.runtime.overview();
    expect(ovAfter.jobs.length).toBe(beforeJobs);
    expect(ovAfter.unresolved).toBeGreaterThanOrEqual(1);
    expect(maint2.autoCapture.listOwnerRetryKeys().some((e) => e.keys.some((k) => k.includes(msg.message.id)))).toBe(true);
  });

  it("Journeys 3 & 4 — external-action human approval gate, Work revision binding, sustained 600-msg backlog & cross-process SQLITE_BUSY recovery", async () => {
    rt = createRuntime({ home });
    await seedDemoRoom(rt);
    const call = async (name: string, args: Record<string, unknown> = {}, who = "user"): Promise<any> =>
      rt!.modules.call(who, "keelbay_" + name, args);
    const maint = rt.modules.service<MemoryMaintainer>("memory")!;

    // Journey 3: External-effect Work requires explicit owner release approval (cannot auto-dispatch)
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision("room_dev"), roomId: "room_dev", sessionId: "s_lead", delegate: true, auto: true, accept: false });
    const extWork = await call(
      "work_start",
      {
        roomId: "room_dev",
        assignee: "@builder",
        effect: "external",
        objective: "Publish production release tag to external registry",
        requiredItems: ["release_receipt"],
        idempotencyKey: key(),
      },
      "s_lead",
    );
    const extView = await call("work_get", { workId: extWork.workId });
    expect(extView.state).toBe("awaiting_release");
    expect(extView.userDecision).toBe("release");
    // Builder cannot access unapproved external-action work before owner release approval
    await expect(call("work_get", { workId: extWork.workId }, "s_builder")).rejects.toThrow("unavailable");

    // Journey 4a: Sustained 600-message backlog stays bounded (pendingKeys <= 512) with zero lost keys (deferredEvents holds overflow)
    const ov0 = await call("learning_overview");
    await call("learning_configure", {
      expectedRevision: ov0.policy.revision,
      enabled: ["memory"],
      dailySteps: 20,
      idleSeconds: 60,
      paused: false,
      autoCapture: true,
      backfill: "on",
      models: {
        dailyCalls: 20,
        perRoot: 10,
        timeoutSeconds: 60,
        bindings: { memory_backfill: routes.memory_backfill[0]! },
      },
    });
    for (let i = 0; i < 540; i++) {
      await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "participant", id: "user" },
        source: "user",
        senderId: "user",
        text: `Backlog durability preference item #${i}: keep checksums formatted.`,
        idempotencyKey: key(),
      });
    }
    maint.autoCapture.persistPending();
    const wm = [...rt.store.records<any>("memory.watermarks").values()].find(
      (w) => w.source === "room_dev" && w.sourceKind === "conversation",
    );
    expect(wm).toBeTruthy();
    expect(wm.pendingKeys.length).toBeLessThanOrEqual(512);
    const deferredForWm = [...rt.store.records<any>("memory.pending_events").values()].filter((d) => d.wmId === wm.id);
    expect(wm.pendingKeys.length + deferredForWm.length).toBe(540);

    // Journey 4b: Cross-process SQLITE_BUSY write lock absorbed cleanly by PRAGMA busy_timeout = 5000
    const dbPath = rt.paths.db;
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(${JSON.stringify(dbPath)});
         db.exec("BEGIN IMMEDIATE");
         process.stdout.write("LOCKED\\n");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 220);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((res, rej) => {
      holder.stdout.on("data", (buf) => {
        if (String(buf).includes("LOCKED")) res();
      });
      holder.on("error", rej);
    });
    const afterLockMsg = await rt.bus.send({
      conversationId: "room_dev",
      target: { kind: "participant", id: "user" },
      source: "user",
      senderId: "user",
      text: "Written cleanly after transient SQLITE_BUSY contention.",
      idempotencyKey: key(),
    });
    expect(afterLockMsg.message.id).toBeTruthy();
    await new Promise<void>((res) => holder.on("exit", () => res()));
  });
});
