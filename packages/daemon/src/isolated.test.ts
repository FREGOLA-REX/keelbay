import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { runIsolated, type ModelReceipt } from "@keelbay/adapters";
import { createRuntime, type DaemonRuntime, seedDemoRoom } from "./runtime.js";
import { verifyQuote } from "./modules/learning/evidence.js";

vi.mock("@keelbay/adapters", async original => ({
  ...await original<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));
const executor = vi.mocked(runIsolated);
const route = { provider: "codex", model: "gpt-5.4-mini", effort: "high" } as const;
const config = { enabled: ["memory"], dailySteps: 10, idleSeconds: 1, paused: false,
  models: { dailyCalls: 1, perRoot: 2, timeoutSeconds: 5, bindings: { verify: route } } };
const original = "冷链 📦\nA19 须质检放行。";
const roomId = "room_dev";
let rt: DaemonRuntime, home: string, grantId: string, now: number;
const call = async (name: string, args: object = {}, actor = "user"): Promise<any> =>
  rt.modules.call(actor, "keelbay_" + name, args);
const overview = () => call("learning_overview");
const configure = async (settings = {}) => call("learning_configure",
  { ...config, ...settings, expectedRevision: (await overview()).policy.revision });
const request = (idempotencyKey = "verify") => ({ grantId, idempotencyKey });
const queue = async (key?: string) => {
  const { preview } = await call("learning_verify_preview", request(key));
  return call("learning_verify", { ...request(key), preview });
};
const tick = async () => { now += 1100; await rt.modules.tick(); await setImmediate(); };
function close() { rt.modules.close(); rt.store.close(); }
function delayed() {
  let finish!: (changes?: Partial<ModelReceipt>, raw?: string) => void;
  let stopped = false;
  executor.mockImplementationOnce(({ prompt, authorize, signal }) => {
    authorize("account");
    signal.addEventListener("abort", () => { stopped = true; });
    const { source } = JSON.parse(prompt.split("\n").at(-1)!);
    return new Promise(resolve => {
      finish = (changes, raw) => resolve({
        ...route, text: raw ?? JSON.stringify({ source, quote: "A19 须质检放行。" }),
        usage: { input: 20, output: 10 }, turn: "turn", session: "session", ...changes,
      });
    });
  });
  return { stopped: () => stopped, finish: async (...args: Parameters<typeof finish>) => {
    finish(...args); await setImmediate();
  } };
}

beforeEach(async () => {
  executor.mockReset();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  home = mkdtempSync(join(tmpdir(), "keelbay-runtime-"));
  vi.stubEnv("KEELBAY_HOME", home);
  rt = createRuntime({ native: () => [] });
  await seedDemoRoom(rt);
  rt.persist();
  const { message } = await rt.bus.send({ conversationId: roomId, senderId: "user",
    target: { kind: "room", id: roomId }, text: original, idempotencyKey: "message" });
  const row = (await call("search", { roomId, query: "A19" })).matches.find((r: any) => r.messageId === message.id);
  const selection = { source: roomId, refs: [row.ref], recipient: "s_builder", allowLearning: true, objective: "Review" };
  const { preview } = await call("context_preview", selection);
  grantId = (await call("context_grant", { selection, preview, idempotencyKey: "consent" })).id;
});
afterEach(() => {
  close(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("requires consent to the exact input, keeps Luna out of review and yields to foreground work", async () => {
  await expect(queue()).rejects.toThrow("model_not_authorized");
  await expect(configure({ models: { ...config.models, bindings: {
    review: { provider: "codex", model: "gpt-5.3-codex", effort: "high" } } } })).rejects.toThrow();
  await configure();
  await expect(call("learning_verify_preview", request(), "s_builder")).rejects.toThrow("purpose_denied");
  const { preview } = await call("learning_verify_preview", request());
  await configure();
  await expect(call("learning_verify", { ...request(), preview })).rejects.toThrow("model_preview_changed");
  const run = delayed();
  const a = await queue();
  expect((await queue()).id).toBe(a.id);
  await rt.modules.tick();
  expect(executor).not.toHaveBeenCalled();
  await tick();
  await tick();
  expect(executor).toHaveBeenCalledTimes(1);
  expect((await overview()).jobs[0].model.charge).toBe("reserved");
  await run.finish();
  expect((await overview()).versions).toEqual([]);
  expect((await call("learning_verification", { jobId: a.id }))).toMatchObject({
    start: Buffer.byteLength("冷链 📦\n"), end: Buffer.byteLength(original), quote: "A19 须质检放行。",
  });
  await call("context_revoke", { grantId });
  await expect(call("learning_verification", { jobId: a.id })).rejects.toThrow();
  expect(JSON.stringify(await overview())).not.toContain("须质检放行");
});

it.each(["revoke", "cancel", "disable", "restart", "lease"])("rejects late external callbacks after %s", async reason => {
  await configure();
  const run = delayed();
  const a = await queue();
  await tick();
  if (reason === "cancel") await call("learning_stop", { jobId: a.id });
  if (reason === "disable") await configure({ enabled: [] });
  if (reason === "revoke") await call("context_revoke", { grantId });
  if (reason === "lease") now += 5001;
  if (reason === "restart") { close(); rt = createRuntime({ native: () => [], hydrate: true }); }
  await tick();
  expect(run.stopped()).toBe(true);
  await run.finish();
  expect((await overview()).jobs[0]).toMatchObject({ state: "cancelled", model: { charge: "unknown" } });
  await expect(call("learning_verification", { jobId: a.id })).rejects.toThrow();
  if (reason === "cancel" || reason === "restart") {
    // Same UTC day: unknown charge conservatively holds dailyCalls (1/1).
    await queue("same-day");
    await tick();
    expect((await overview()).unresolved).toBe(1);
    expect(executor).toHaveBeenCalledTimes(1);
    // Next UTC day: unresolved alert stays visible, but yesterday's unknown never locks out tomorrow's dailyCalls.
    now += 86400000;
    const nextRun = delayed();
    await queue("next-day");
    await tick();
    expect((await overview()).unresolved).toBe(1);
    expect(executor).toHaveBeenCalledTimes(2);
    await nextRun.finish();
  }
});

it.each(["wrong model", "wrong effort", "fake quote", "wrong source"])("fences %s and never stores a draft", async reason => {
  await configure();
  const run = delayed();
  const a = await queue();
  await tick();
  if (reason === "wrong model") await run.finish({ model: "gpt-5.3-codex" });
  if (reason === "wrong effort") await run.finish({ effort: "medium" });
  if (reason === "fake quote") await run.finish({}, JSON.stringify({ source: "0".repeat(64), quote: "无需质检" }));
  if (reason === "wrong source") await run.finish({}, JSON.stringify({ source: "0".repeat(64), quote: original }));
  const job = (await overview()).jobs[0];
  expect(job).toMatchObject({ state: "failed", reason: "model_result_rejected" });
  expect(job.model.charge).toBe(reason === "wrong model" || reason === "wrong effort" ? "unknown" : "recorded");
  await expect(call("learning_verification", { jobId: a.id })).rejects.toThrow();
  expect((await overview()).versions).toEqual([]);
});

it("blocks over-budget calls before creating an external host", async () => {
  await configure({ models: { ...config.models, dailyCalls: 0 } });
  await queue(); await tick();
  expect(executor).not.toHaveBeenCalled();
  expect(await overview()).toMatchObject({ spent: 0, externalCalls: 0 });
});

it("rejects missing, ambiguous, normalized and split-codepoint evidence", () => {
  const source = "a".repeat(64);
  for (const quote of ["absent", "same", "x y", "\ud83d"])
    expect(() => verifyQuote("same same x  y 📦", source, JSON.stringify({ source, quote }))).toThrow();
});

it.each(["on", "shadow"])("only enqueues newly authorized user originals in %s, never adopts", async mode => {
  const message = (await call("search", { roomId, query: "A19" })).matches[0];
  const selection = { source: roomId, refs: [message.ref], recipient: "s_builder", allowLearning: true,
    objective: "Remember a durable requirement", backfill: true };
  await expect(call("context_preview", selection)).rejects.toThrow("memory_model_disabled");
  await configure({ backfill: mode, models: { ...config.models, bindings: { memory_backfill: route } } });
  await tick();
  expect((await overview()).jobs).toEqual([]);
  executor.mockImplementationOnce(async ({ prompt, authorize }) => {
    authorize("account");
    const { source } = JSON.parse(prompt.split("\n").at(-1)!).originals[0];
    return { ...route, turn: "turn", session: "new", usage: { input: 5, output: 12 },
      text: JSON.stringify({ entries: [{ kind: "decision", topic: "A19", source, quote: "A19 须质检放行。" }] }) };
  });
  const preview = await call("context_preview", selection);
  expect(preview.backfill).toMatchObject({ mode, route });
  const input = { selection, preview: preview.preview, idempotencyKey: "batch" };
  const grant = await call("context_grant", input);
  await call("context_grant", input);
  await tick();
  expect(executor).toHaveBeenCalledTimes(1);
  const { jobs, versions } = await overview();
  expect(jobs).toHaveLength(1);
  expect(jobs[0].state).toBe("finished");
  expect(versions).toHaveLength(mode === "shadow" ? 0 : 1);
  expect(versions.some((v: any) => v.active)).toBe(false);
  const findings = () => call("memory_findings", { jobId: jobs[0].id });
  expect(await findings()).toMatchObject({ mode, findings: { entries: [{ quote: "A19 须质检放行。" }] } });
  await call("context_revoke", { grantId: grant.id });
  await expect(findings()).rejects.toThrow();
});

it("seals an isolated initial answer before comparing, with single use, review and revocation fences", async () => {
  const neon = { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" } as const;
  await configure({ enabled: ["team"], models: { ...config.models, bindings: { blind_draft: neon } } });
  executor.mockImplementationOnce(async ({ prompt, authorize }) => {
    authorize("account");
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toEqual({ task: original });
    return { ...neon, session: "fresh", text: "暂缓放行。", usage: { input: 100, output: 8 } };
  });
  const { preview } = await call("blind_preview", request());
  const job = await call("blind_seal", { ...request(), preview });
  const plan = { roomId, objective: original, autoDispatch: true, idempotencyKey: "plan", steps: [
    { id: "a", title: "核验", assignee: "s_reviewer", produces: ["answer"], effect: "local" },
    { id: "b", title: "比较", assignee: "s_builder", produces: ["review"], effect: "local",
      inputs: [{ stepId: "a", item: "answer" }], reviewMode: "blind", blindDraftId: job.id },
  ] };
  await expect(call("plan_set", plan)).rejects.toThrow("blind_isolation_unproven");
  await tick();
  await expect(call("plan_set", { ...plan, objective: "other" })).rejects.toThrow("blind_isolation_unproven");
  const { workId } = await call("plan_set", plan);
  await expect(call("plan_set", { ...plan, idempotencyKey: "other" })).rejects.toThrow("blind_isolation_unproven");
  close(); rt = createRuntime({ native: () => [], hydrate: true });
  const view = (actor: string) => call("work_get", { workId }, actor);
  const author = (await view("s_reviewer")).steps[0];
  expect(author.sealedFirstAnswer).toBeUndefined();
  await call("work_submit", { ...author.submission.arguments, items: [{ name: "answer", text: "放行" }] }, "s_reviewer");
  const check = (await view("s_builder")).steps[0];
  expect(check.sealedFirstAnswer.text).toBe("暂缓放行。");
  const result = { ...check.submission.arguments, changeRequests: [], items: [{ name: "review", text: "复查" }] };
  await expect(call("work_submit", { ...result, blindDigest: undefined }, "s_builder")).rejects.toThrow("blind_draft_required");
  await call("work_submit", result, "s_builder");
  const record = await call("work_evidence", { workId });
  expect(record.attempts[1].consumption.blindDigest).toBe(check.sealedFirstAnswer.digest);
  await call("context_revoke", { grantId });
  await tick();
  await expect(call("blind_evidence", { jobId: job.id })).rejects.toThrow();
  expect(rt.store.records("work.blind").size).toBe(0);
  expect((await view("user")).steps.every((s: any) => s.status === "permission_changed")).toBe(true);
});
