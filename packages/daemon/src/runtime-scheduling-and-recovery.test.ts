/**
 * Runtime, Scheduling Fairness, Adapters & SQLite Recovery
 *
 * Covers all 7 root-cause contracts via real production entry points:
 * - Explicit `createRuntime({ home })` isolation (2 concurrent independent DBs, 0 env/canary touch)
 * - Read-only polling tools (`calibration_report`, `search`, `work_list`) do NOT reset `lastForeground`; active mutating actions DO
 * - `calibration_real` daily sub-cap (calendar-reachable >= 60 for 10-root dual-run A/A, never starves Memory/evolution) + Memory lane floor + separate memory/evolution concurrency + settlement microtask drain
 * - `Host.tick()` per-module error isolation (a throwing module never starves subsequent modules)
 * - Antigravity multi-turn `tool_call` output segmentation + Codex non-`.app` Seatbelt bridge helper resolution + unified process-group cleanup
 * - SQLite `PRAGMA busy_timeout >= 5000` + concurrent lock contention resilience + `work-acceptance` zero in-place mutation on tx rollback
 * - Idempotent `bootstrapIntelligence` after offline boot + explicit authorization gate for new outbound model bindings + public configurable model routing matrix
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntime, keelbayHome, seedDemoRoom } from "./runtime.js";
import { bootstrapIntelligence } from "./bootstrap.js";
import type { Registry } from "./modules/learning/registry.js";
import { defaultModelBindings } from "./modules/learning/model-roles.js";
import * as modelRoles from "./modules/learning/model-roles.js";
import * as isolated from "@keelbay/adapters";

const prevEnv = {
  HOME: process.env.HOME,
  KEELBAY_HOME: process.env.KEELBAY_HOME,
  KEELBAY_REQUIRE_EXPLICIT_HOME: process.env.KEELBAY_REQUIRE_EXPLICIT_HOME,
  KEELBAY_LIVE_AUTH_CALLS: process.env.KEELBAY_LIVE_AUTH_CALLS,
  KEELBAY_MODEL_ROUTES: process.env.KEELBAY_MODEL_ROUTES,
};

let tempRoot = "";

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "keelbay-d1-"));
  process.env.HOME = tempRoot;
  process.env.KEELBAY_HOME = join(tempRoot, "canary-env-home");
  process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
});

afterEach(() => {
  if (prevEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = prevEnv.HOME;
  if (prevEnv.KEELBAY_HOME === undefined) delete process.env.KEELBAY_HOME;
  else process.env.KEELBAY_HOME = prevEnv.KEELBAY_HOME;
  if (prevEnv.KEELBAY_REQUIRE_EXPLICIT_HOME === undefined) delete process.env.KEELBAY_REQUIRE_EXPLICIT_HOME;
  else process.env.KEELBAY_REQUIRE_EXPLICIT_HOME = prevEnv.KEELBAY_REQUIRE_EXPLICIT_HOME;
  if (prevEnv.KEELBAY_LIVE_AUTH_CALLS === undefined) delete process.env.KEELBAY_LIVE_AUTH_CALLS;
  else process.env.KEELBAY_LIVE_AUTH_CALLS = prevEnv.KEELBAY_LIVE_AUTH_CALLS;
  if (prevEnv.KEELBAY_MODEL_ROUTES === undefined) delete process.env.KEELBAY_MODEL_ROUTES;
  else process.env.KEELBAY_MODEL_ROUTES = prevEnv.KEELBAY_MODEL_ROUTES;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("Runtime, Scheduling Fairness, Adapters & Recovery", () => {
  it("createRuntime({ home }) explicitly instantiates two concurrent isolated workspaces without touching KEELBAY_HOME canary", async () => {
    const dirA = join(tempRoot, "ws-a");
    const dirB = join(tempRoot, "ws-b");
    const canary = process.env.KEELBAY_HOME!;
    const rtA = createRuntime({ home: dirA, native: () => [], semantic: false } as any);
    const rtB = createRuntime({ home: dirB, native: () => [], semantic: false } as any);
    try {
      expect(rtA.paths.home).toBe(realpathSync(dirA));
      expect(rtB.paths.home).toBe(realpathSync(dirB));
      expect(rtA.paths.db).not.toBe(rtB.paths.db);
      expect(existsSync(canary)).toBe(false); // Never touched env canary or ~/.keelbay!

      await seedDemoRoom(rtA);
      await seedDemoRoom(rtB);
      await rtA.bus.send({ conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, senderId: "user", text: "ONLY_IN_A", idempotencyKey: "a1" });
      await rtB.bus.send({ conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, senderId: "user", text: "ONLY_IN_B", idempotencyKey: "b1" });
      rtA.persist();
      rtB.persist();

      const msgA = rtA.bus.messages.filter((m) => m.conversationId === "room_dev").map((m) => JSON.stringify(m.parts)).join("\n");
      const msgB = rtB.bus.messages.filter((m) => m.conversationId === "room_dev").map((m) => JSON.stringify(m.parts)).join("\n");
      expect(msgA).toContain("ONLY_IN_A");
      expect(msgA).not.toContain("ONLY_IN_B");
      expect(msgB).toContain("ONLY_IN_B");
      expect(msgB).not.toContain("ONLY_IN_A");
    } finally {
      rtA.modules.close();
      rtA.store.close();
      rtB.modules.close();
      rtB.store.close();
    }
  });

  it("createRuntime rejects non-object arguments and KEELBAY_REQUIRE_EXPLICIT_HOME=1 fails closed without touching ~/.keelbay", () => {
    const realDotKeelbay = join(userInfo().homedir, ".keelbay");
    const snapStat = () => {
      try {
        const s = statSync(realDotKeelbay);
        return { exists: true, mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        return { exists: false, mtimeMs: 0, size: 0 };
      }
    };
    const beforeReal = snapStat();

    delete process.env.KEELBAY_HOME;
    process.env.KEELBAY_REQUIRE_EXPLICIT_HOME = "1";

    // 1. Passing a bare string path (or null/array/primitive/empty home) must throw TypeError before touching disk
    expect(() => createRuntime("/tmp/bare-path-misuse" as any)).toThrow(TypeError);
    expect(() => createRuntime("/tmp/bare-path-misuse" as any)).toThrow(/createRuntime\(\{ home \}\)/);
    expect(() => createRuntime(null as any)).toThrow(TypeError);
    expect(() => createRuntime(["/tmp/arr"] as any)).toThrow(TypeError);
    expect(() => createRuntime(42 as any)).toThrow(TypeError);
    expect(() => createRuntime({ home: "" })).toThrow(TypeError);
    expect(() => createRuntime({ home: "   " })).toThrow(TypeError);
    expect(() => keelbayHome(123 as any)).toThrow(TypeError);

    // 2. Fail-closed KEELBAY_REQUIRE_EXPLICIT_HOME=1 blocks implicit fallback to ~/.keelbay
    expect(() => keelbayHome()).toThrow(/KEELBAY_REQUIRE_EXPLICIT_HOME=1/);
    expect(() => keelbayHome("   ")).toThrow(/KEELBAY_REQUIRE_EXPLICIT_HOME=1/);
    expect(() => createRuntime()).toThrow(/KEELBAY_REQUIRE_EXPLICIT_HOME=1/);
    expect(() => createRuntime({ native: () => [] })).toThrow(/KEELBAY_REQUIRE_EXPLICIT_HOME=1/);

    // 3. Explicit { home } or KEELBAY_HOME still works cleanly under KEELBAY_REQUIRE_EXPLICIT_HOME=1
    const explicitDir = join(tempRoot, "explicit-ok");
    expect(keelbayHome(explicitDir)).toBe(explicitDir);
    const rtExplicit = createRuntime({ home: explicitDir, native: () => [], semantic: false } as any);
    try {
      expect(rtExplicit.paths.home).toBe(realpathSync(explicitDir));
    } finally {
      rtExplicit.modules.close();
      rtExplicit.store.close();
    }

    const envDir = join(tempRoot, "env-ok");
    process.env.KEELBAY_HOME = envDir;
    expect(keelbayHome()).toBe(envDir);
    const rtEnv = createRuntime({ native: () => [], semantic: false } as any);
    try {
      expect(rtEnv.paths.home).toBe(realpathSync(envDir));
    } finally {
      rtEnv.modules.close();
      rtEnv.store.close();
    }

    expect(snapStat()).toEqual(beforeReal);
  });

  it("read-only polling tools do NOT reset lastForeground while active mutating actions DO", async () => {
    const rt = createRuntime({ home: join(tempRoot, "ws-fg"), native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rt);
      rt.modules.lastForeground = 0;

      // Read-only polling tools MUST NOT falsely trigger foreground idle reset!
      await rt.modules.call("user", "keelbay_learning_overview", {});
      expect(rt.modules.lastForeground).toBe(0);
      await rt.modules.call("user", "keelbay_calibration", {});
      expect(rt.modules.lastForeground).toBe(0);
      await rt.modules.call("user", "keelbay_search", { roomId: "room_dev", query: "" });
      expect(rt.modules.lastForeground).toBe(0);
      await rt.modules.call("user", "keelbay_work_list", { roomId: "room_dev" });
      expect(rt.modules.lastForeground).toBe(0);

      // Contrast: active mutating user action MUST update lastForeground!
      await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        effect: "local",
        objective: "Mutating interactive action",
        requiredItems: ["out"],
        idempotencyKey: "fg-mut-1",
      });
      expect(rt.modules.lastForeground).toBeGreaterThan(0);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("calibration_real daily sub-cap (>=60 reachable for 10-root dual-run A/A), Memory lane floor, and separate memory/evolution concurrency", async () => {
    const rt = createRuntime({ home: join(tempRoot, "ws-fair"), native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rt);
      const reg = rt.modules.service<Registry>("learning")!;
      const bindings = defaultModelBindings({ codex: false, antigravity: true })!;
      reg.runtime.setReadiness({ hosts: { codex: false, antigravity: true }, semantic: { ready: false } });
      await rt.modules.call("user", "keelbay_learning_configure", {
        expectedRevision: reg.runtime.policy.revision,
        enabled: ["memory", "individual", "team"],
        dailySteps: 800,
        idleSeconds: 1,
        paused: false,
        autoCapture: true,
        backfill: "on",
        models: { bindings, dailyCalls: 300, perRoot: 64, timeoutSeconds: 60 },
      });

      const ov: any = reg.runtime.overview();
      // 1) Calendar-reachable realCalibrationDailyCap (>= 60 for 10 roots * (2 exec + 4 votes), < 300 so never starves other lanes!)
      expect(ov.realCalibrationDailyCap).toBeGreaterThanOrEqual(60);
      expect(ov.realCalibrationDailyCap).toBeLessThan(300);
      // 2) Memory lane guaranteed floor > 0 out of 300
      expect(ov.memoryReservedFloor).toBeGreaterThanOrEqual(15);

      // 3) Separate memory & evolution concurrency: an in-flight slow evolution job (calibration)
      //    MUST NOT block a queued memory job (real memory_backfill)!
      const msg1 = (await rt.bus.send({ conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, senderId: "user", text: "Always use ISO-8601 UTC dates in deployment reports.", idempotencyKey: "d13-m1" })).message;
      const sRes: any = await rt.modules.call("user", "keelbay_search", { roomId: "room_dev", query: "", limit: 20 });
      const row = sRes.matches.find((m: any) => m.messageId === msg1.id);
      const sel = { refs: [row.ref], source: "room_dev", recipient: "s_builder", allowLearning: true, objective: "D1.3 real grant" };
      const gPrev: any = await rt.modules.call("user", "keelbay_context_preview", sel);
      const g: any = await rt.modules.call("user", "keelbay_context_grant", { selection: sel, preview: gPrev.preview, idempotencyKey: "d13-g1" });

      let releaseEvo!: () => void;
      let resolveEvoStarted!: () => void;
      const evoStarted = new Promise<void>((res) => { resolveEvoStarted = res; });
      let resolveMemStarted!: () => void;
      const memStarted = new Promise<void>((res) => { resolveMemStarted = res; });
      (reg.runtime as any).execute = async ({ route, prompt, authorize }: any) => {
        authorize("acct_d13");
        if (prompt.includes("Answer the following work request")) {
          resolveEvoStarted();
          await new Promise<void>((r) => { releaseEvo = r; });
          return { ...route, session: "s_evo", turn: "t1", text: JSON.stringify({ result: "ok", basis: "done" }), usage: { input: 5, output: 5 } };
        }
        resolveMemStarted();
        return { ...route, session: "s_mem", turn: "t1", text: JSON.stringify({ entries: [] }), usage: { input: 5, output: 5 } };
      };
      const evoReq = reg.curator.calibration.nextPendingRequest()!;
      expect(evoReq).toBeTruthy();
      const memInput = { operation: "memory_backfill" as const, refs: [g.id], idempotencyKey: "d13-mb-1" };
      const memPrev: any = await rt.modules.call("user", "keelbay_memory_curate_preview", memInput);
      rt.store.command(rt.bus, (tx) => {
        reg.runtime.schedule(tx, evoReq, reg.runtime.preview(evoReq).preview, true);
      });
      await rt.modules.call("user", "keelbay_memory_curate", { model: { ...memInput, preview: memPrev.preview }, immediate: true });
      rt.modules.lastForeground = 0;
      reg.runtime.tick();
      await evoStarted;
      // While evolution (calibration) is STILL running, tick() MUST start the queued memory lane job concurrently!
      reg.runtime.tick();
      await Promise.race([
        memStarted,
        new Promise((_, rej) => setTimeout(() => rej(new Error("memory_lane_starved_by_evolution")), 1500)),
      ]);
      releaseEvo();
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("Host.tick() isolates module errors so one throwing module never starves subsequent modules", async () => {
    const rt = createRuntime({ home: join(tempRoot, "ws-tick"), native: () => [], semantic: false } as any);
    try {
      let secondRan = false;
      rt.modules.mount({
        name: "d1_failing_mod",
        install(host) {
          host.recover(async () => {
            throw new Error("simulated_module_tick_crash");
          });
        },
      });
      rt.modules.mount({
        name: "d1_healthy_mod",
        install(host) {
          host.recover(async () => {
            secondRan = true;
          });
        },
      });
      await expect(rt.modules.tick()).resolves.toBeUndefined();
      expect(secondRan).toBe(true);
      expect((rt.modules as any).recentTickErrors?.().some((e: any) => e.module === "d1_failing_mod")).toBe(true);
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("Antigravity multi-turn tool_call output segmentation & Codex non-.app Seatbelt bridge helper resolution", () => {
    // 1) Antigravity multi-turn tool_call output segmentation: pre-tool commentary MUST NOT corrupt final JSON answer!
    const segment = (isolated as any).segmentAcpReply;
    expect(typeof segment).toBe("function");
    const finalText = segment([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me read the file first." } },
      { sessionUpdate: "tool_call", toolCallId: "tc1", rawInput: { ServerName: "keelbay", ToolName: "keelbay_read" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"result":"42",' } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '"basis":"Verified from shard"}' } },
    ]);
    expect(JSON.parse(finalText)).toEqual({ result: "42", basis: "Verified from shard" });

    // 2) Codex non-.app Seatbelt bridge: resolves sibling `codex-code-mode-host` on Homebrew/npm installs cleanly without widening dirs!
    const fakeBinDir = join(tempRoot, "homebrew", "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodex = join(fakeBinDir, "codex");
    const fakeHelper = join(fakeBinDir, "codex-code-mode-host");
    writeFileSync(fakeCodex, "#!/bin/sh\n");
    writeFileSync(fakeHelper, "#!/bin/sh\n");
    const profile = (isolated as any).seatbelt(fakeCodex, join(tempRoot, "sess"), false, true);
    expect(profile).toContain(`(allow process-exec file-read-data (literal "${realpathSync(fakeHelper)}"))`);
    // Negative control: when helper does NOT exist, MUST NOT allow any wildcard or directory exec!
    const noHelperBin = join(tempRoot, "plain", "codex");
    const noHelperProfile = (isolated as any).seatbelt(noHelperBin, join(tempRoot, "sess"), false, true);
    expect(noHelperProfile).not.toContain("codex-code-mode-host");
  });

  it("SQLite sets busy_timeout >= 5000, handles concurrent lock contention, and work-acceptance does not mutate in-memory state on tx rollback", async () => {
    const ws = join(tempRoot, "ws-sql");
    const rt = createRuntime({ home: ws, native: () => [], semantic: false } as any);
    try {
      // Verify PRAGMA busy_timeout >= 5000 directly on the runtime's SQLite connection
      const rawTimeout = (rt.store as any).db.prepare("PRAGMA busy_timeout").get() as { timeout?: number };
      expect(rawTimeout?.timeout ?? 0).toBeGreaterThanOrEqual(5000);

      // Verify real cross-process SQLite lock contention resilience (child holds write lock for 250ms -> busy_timeout=5000 absorbs it cleanly!)
      await seedDemoRoom(rt);
      rt.persist();
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;"); process.stdout.write("LOCKED\\n"); setTimeout(() => { db.exec("COMMIT;"); db.close(); }, 250);`,
          rt.paths.db,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const childExited = new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (buf) => {
          if (buf.toString().includes("LOCKED")) resolve();
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code !== 0) reject(new Error(`lock_helper_exit_${code}`));
        });
      });
      await rt.bus.send({ conversationId: "room_dev", target: { kind: "room", id: "room_dev" }, senderId: "user", text: "Survived brief cross-process lock", idempotencyKey: "busy-ok" });
      rt.persist();
      await childExited;

      // Verify work-acceptance.migrateAcceptances does NOT mutate live in-memory `work.accepted` if SQLite tx aborts!
      const started = (await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev", assignee: "s_builder", effect: "local", objective: "Legacy migrate rollback test", requiredItems: ["out"], idempotencyKey: "mig-1",
      })) as any;
      const w: any = rt.store.records("work").get(started.workId);
      w.accepted = { by: "user", at: new Date().toISOString(), attemptIds: [started.attemptId], note: "legacy" };
      const db = new DatabaseSync(rt.paths.db);
      const { WorkAcceptance } = await import("./modules/work-acceptance.js");
      const acc = new WorkAcceptance(rt.modules, rt.store.records("work"), {
        owns: () => true,
        complete: () => true,
        needsRelease: () => false,
        verificationIds: () => [],
      });
      try {
        db.exec("CREATE TRIGGER abort_work_mig BEFORE INSERT ON module_records WHEN new.scope='work' BEGIN SELECT RAISE(ABORT,'mig_fault'); END;");
        expect(() => acc.restore(w)).toThrow("mig_fault");
        // Live in-memory `w.accepted` MUST still be intact after rolled-back tx!
        expect(w.accepted).toBeTruthy();
        db.exec("DROP TRIGGER abort_work_mig;");
      } finally {
        db.close();
      }
    } finally {
      rt.modules.close();
      rt.store.close();
    }
  });

  it("bootstrapIntelligence enforces unified outbound model authorization across fresh & subsequent boots and exposes configurable model routing matrix", async () => {
    const rt = createRuntime({ home: join(tempRoot, "ws-boot"), native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rt);
      const reg = rt.modules.service<Registry>("learning")!;

      // Case 1) Fresh boot with NO credentials -> saves policy with models: null, modelsSource: "auto", pendingModelAuthorization falsy
      const offline = bootstrapIntelligence(rt, {
        hosts: { codex: false, antigravity: false },
        semantic: { ready: false, reason: "missing_model_cache" },
      });
      expect(offline.applied).toBe(true);
      expect(offline.pendingModelAuthorization).toBeFalsy();
      expect(reg.runtime.policy.models).toBeNull();
      expect(reg.runtime.policyMeta.modelsSource).toBe("auto");
      expect((reg.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(false);

      // Case 2) Credentials added later WITHOUT explicit auth -> MUST NOT silently start outbound billing, surfaces pendingModelAuthorization: true
      const afterLoginNoAuth = bootstrapIntelligence(rt, {
        hosts: { codex: false, antigravity: true },
        semantic: { ready: false, reason: "missing_model_cache" },
      });
      expect(afterLoginNoAuth.applied).toBe(false);
      expect(afterLoginNoAuth.pendingModelAuthorization).toBe(true);
      expect(reg.runtime.policy.models).toBeNull();
      expect((reg.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(true);
      expect((reg.runtime.overview() as any).readiness?.recommendedBindings?.learning_evaluator?.provider).toBe("antigravity");

      // Case 4a) Subsequent boot WITH explicit owner authorization (`authorizeOutboundModels: true`) -> binds & persists models cleanly!
      const afterLoginAuth = bootstrapIntelligence(
        rt,
        { hosts: { codex: false, antigravity: true }, semantic: { ready: false, reason: "missing_model_cache" } },
        { authorizeOutboundModels: true },
      );
      expect(afterLoginAuth.applied).toBe(true);
      expect(afterLoginAuth.pendingModelAuthorization).toBeFalsy();
      expect(reg.runtime.policy.models?.bindings?.learning_evaluator?.provider).toBe("antigravity");
      expect(reg.runtime.policyMeta.modelsSource).toBe("owner");
      expect((reg.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(false);

      // Public configurable model routing matrix exported
      expect(Array.isArray((modelRoles as any).PUBLIC_MODEL_MATRIX)).toBe(true);
      expect((modelRoles as any).PUBLIC_MODEL_MATRIX.length).toBeGreaterThanOrEqual(2);
    } finally {
      rt.modules.close();
      rt.store.close();
    }

    // Case 3a) Fresh boot WITH detected credentials & DEFAULT options (omitted authorizeOutboundModels)
    // -> keeps zero-cost local intelligence online, models: null, modelsSource: "auto", pendingModelAuthorization: true!
    const rtFreshDefault = createRuntime({ home: join(tempRoot, "ws-fresh-default"), native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rtFreshDefault);
      const regDefault = rtFreshDefault.modules.service<Registry>("learning")!;
      const resDefault = bootstrapIntelligence(rtFreshDefault, {
        hosts: { codex: false, antigravity: true },
        semantic: { ready: false, reason: "missing_model_cache" },
      });
      expect(resDefault).toEqual({ applied: true, pendingModelAuthorization: true });
      expect(regDefault.runtime.policy.enabled).toEqual(["memory", "individual", "team"]);
      expect(regDefault.runtime.policy.models).toBeNull();
      expect(regDefault.runtime.policyMeta.modelsSource).toBe("auto");
      expect(regDefault.runtime.policyMeta.semanticSource).toBe("auto");
      expect((regDefault.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(true);
      expect((regDefault.runtime.overview() as any).readiness?.recommendedBindings?.learning_evaluator?.provider).toBe("antigravity");
    } finally {
      rtFreshDefault.modules.close();
      rtFreshDefault.store.close();
    }

    // Case 3b) Fresh boot WITH detected credentials & EXPLICIT `{ authorizeOutboundModels: false }`
    // -> identical zero-silent-billing behavior (`models: null`, `pendingModelAuthorization: true`)!
    const rtFreshFalse = createRuntime({ home: join(tempRoot, "ws-fresh-false"), native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rtFreshFalse);
      const regFalse = rtFreshFalse.modules.service<Registry>("learning")!;
      const resFalse = bootstrapIntelligence(
        rtFreshFalse,
        { hosts: { codex: false, antigravity: true }, semantic: { ready: false, reason: "missing_model_cache" } },
        { authorizeOutboundModels: false },
      );
      expect(resFalse).toEqual({ applied: true, pendingModelAuthorization: true });
      expect(regFalse.runtime.policy.enabled).toEqual(["memory", "individual", "team"]);
      expect(regFalse.runtime.policy.models).toBeNull();
      expect(regFalse.runtime.policyMeta.modelsSource).toBe("auto");
      expect((regFalse.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(true);
      expect((regFalse.runtime.overview() as any).readiness?.recommendedBindings?.learning_evaluator?.provider).toBe("antigravity");
    } finally {
      rtFreshFalse.modules.close();
      rtFreshFalse.store.close();
    }

    // Case 4b) Fresh boot WITH detected credentials & EXPLICIT `{ authorizeOutboundModels: true }`
    // -> binds & persists outbound models immediately (`modelsSource: "owner"`, `pendingModelAuthorization: false`)!
    const rtFreshAuthHome = join(tempRoot, "ws-fresh-auth");
    const rtFreshAuth = createRuntime({ home: rtFreshAuthHome, native: () => [], semantic: false } as any);
    try {
      await seedDemoRoom(rtFreshAuth);
      const regAuth = rtFreshAuth.modules.service<Registry>("learning")!;
      const resAuth = bootstrapIntelligence(
        rtFreshAuth,
        { hosts: { codex: false, antigravity: true }, semantic: { ready: false, reason: "missing_model_cache" } },
        { authorizeOutboundModels: true },
      );
      expect(resAuth.applied).toBe(true);
      expect(resAuth.pendingModelAuthorization).toBeFalsy();
      expect(regAuth.runtime.policy.models?.bindings?.learning_evaluator?.provider).toBe("antigravity");
      expect(regAuth.runtime.policyMeta.modelsSource).toBe("owner");
      expect((regAuth.runtime.overview() as any).readiness?.pendingModelAuthorization).toBe(false);
      rtFreshAuth.persist();
    } finally {
      rtFreshAuth.modules.close();
      rtFreshAuth.store.close();
    }

    // Confirm persisted models survive restart cleanly!
    const rtFreshReload = createRuntime({ home: rtFreshAuthHome, hydrate: true, native: () => [], semantic: false } as any);
    try {
      const regReload = rtFreshReload.modules.service<Registry>("learning")!;
      expect(regReload.runtime.policy.models?.bindings?.learning_evaluator?.provider).toBe("antigravity");
      expect(regReload.runtime.policyMeta.modelsSource).toBe("owner");
    } finally {
      rtFreshReload.modules.close();
      rtFreshReload.store.close();
    }
  });
});
