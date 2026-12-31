import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIsolated } from "@keelbay/adapters";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "../runtime.js";
// @ts-expect-error JS verification harness
import { assignedSession, routes } from "../../../../scripts/verification/work-session.mjs";
// @ts-expect-error JS verification harness
import { buildLiveSeatPrompt, resolveFinalSubmittedText } from "../../../../scripts/verification/dual-rsi-v2/work-turn.mjs";

vi.mock("@keelbay/adapters", async original => ({
  ...await original<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));

describe("Isolated Work delivery", () => {
  let home: string, rt: DaemonRuntime;
  const close = () => { rt.modules.close(); rt.store.close(); };
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-worker-"));
    rt = createRuntime({ home });
    await seedDemoRoom(rt);
    rt.persist();
  });
  afterEach(() => {
    close();
    rmSync(home, { force: true, recursive: true });
    vi.mocked(runIsolated).mockReset();
  });
  const call = async (name: string, args: object, actor = "user"): Promise<any> =>
    rt.modules.call(actor, "keelbay_work_" + name, args);
  const start = () => call("start", {
    effect: "local", roomId: "room_dev", objective: "Verify the record", assignee: "@builder",
    requiredItems: ["result"], idempotencyKey: "verify",
  });
  const run = (id: string) => assignedSession(rt, "s_builder", id, routes.helium, "Verify", () => {}, 15);

  it.each(["clear", "gap", "correction"])("grades the actual downstream Work verdict on %s", async verdict => {
    const plan: any = await rt.modules.call("user", "keelbay_plan_set", {
      roomId: "room_dev", objective: "Verify the record", autoDispatch: true, idempotencyKey: "plan",
      steps: [
        { id: "draft", assignee: "@builder", title: "Inspect input", effect: "local", produces: ["draft"] },
        { id: "check", assignee: "@reviewer", title: "Review evidence", effect: "local", produces: ["answer"],
          inputs: [{ stepId: "draft", item: "draft" }], requireInputReview: true },
      ],
    });
    const { workId } = plan;
    const draft = (await call("get", { workId }, "s_builder")).steps[0];
    await call("submit", {
      ...draft.submission.arguments, items: [{ name: "draft", text: "draft" }],
    }, "s_builder");
    const { submission } = (await call("get", { workId }, "s_reviewer")).steps[0];
    expect(submission.requiredDecision.oneOf).toEqual(["attestations", "changeRequests", "reviewGap"]);
    const reason = "Verify the supporting record.";
    const decision = verdict === "gap" ? { reviewGap: reason } :
      { changeRequests: verdict === "clear" ? [] : [{ ref: submission.arguments.consumed[0], reason }] };
    await call("submit", {
      ...submission.arguments, items: [{ name: "answer", text: "same text" }], ...decision,
    }, "s_reviewer");
    const view = await call("get", { workId });
    expect(view.steps[1].attempt.items).toHaveLength(1);
    expect(view.steps[1].status).toBe(verdict === "clear" ? "delivered" : "awaiting_review");
    expect((await resolveFinalSubmittedText(rt, view, "check")).text).toBe(verdict === "clear" ? "same text" : "");
  });

  it.each(["ended", "failed", "unsent", "submitted", "late failure"])("records only the assigned turn's outcome on %s and restart", async state => {
    const { workId, attemptId } = await start();
    vi.mocked(runIsolated).mockImplementationOnce(async input => {
      if (state === "unsent") throw Error("not started");
      input.authorize("offline");
      if (state === "failed") throw Error("stopped");
      if (state === "submitted" || state === "late failure") await call("submit", {
        workId, attemptId, items: [{ name: "result", text: "verified" }], idempotencyKey: "submit",
      }, "s_builder");
      if (state === "late failure") throw Error("stopped");
      return { ...routes.helium, session: "offline", text: "reply without a delivery" };
    });
    const submitted = state === "submitted" || state === "late failure";
    if (state === "failed" || state === "unsent" || state === "late failure")
      await expect(run(attemptId)).rejects.toThrow(state === "unsent" ? "not started" : "stopped");
    else await run(attemptId);
    for (const restart of [false, true]) {
      if (restart) { close(); rt = createRuntime({ home, hydrate: true }); }
      const view = await call("get", { workId });
      const step = view.steps[0];
      expect(step.status).toBe(submitted ? "delivered" : state === "unsent" ? "assignment_sent" : "awaiting_submission");
      const final = await resolveFinalSubmittedText(rt, view, step.id);
      expect(final.text).toBe(submitted ? "verified" : "");
      if (state === "ended" || state === "failed") expect(step.attempt.turnEnded.outcome).toBe(state === "ended" ? "no_result" : "failed");
    }
  });
});

it("does not grade a blocked review, a stale step, or a different draft as the final delivery", async () => {
  const author = { id: "draft", status: "delivered", attempt: { items: [{ name: "answer", text: "draft" }] } };
  const review = { id: "review", status: "awaiting_review", attempt: {
    reviewGap: "missing original", items: [{ name: "answer", text: "looks correct" }],
  } };
  const read = async (steps: object[]) => (await resolveFinalSubmittedText({}, { steps }, "review")).text;
  expect(await read([author, review])).toBe("");
  expect(await read([author])).toBe("");
  expect(await read([{ ...review, status: "needs_recheck" }])).toBe("");
  expect(await read([{ id: "review", status: "delivered", attempt: { items: [{ name: "answer", text: "valid" }] } }])).toBe("valid");
});

it("respects the worker's authorized scope and Work's decision contract without forcing clearance", () => {
  const task = { exportedFn: "run", files: [{ text: "private sibling" }], expected: { secret: 42 } };
  const prompt = buildLiveSeatPrompt(task, { stepRole: "final" });
  expect(prompt).toContain("submission.requiredDecision");
  expect(prompt).toContain("reviewGap");
  expect(prompt).not.toContain("Read EVERY assigned input/file completely via keelbay_work_open");
  expect(prompt).not.toContain("private sibling");
  expect(prompt).not.toContain("secret");
  const selection = buildLiveSeatPrompt(task, { isTeamCompareReview: true });
  expect(selection).toContain("selection");
  expect(selection).not.toContain("exporting");
  expect(selection).toContain("none");
});

it("follows the exact comparison choice and keeps an explicit rejection distinct from missing review", async () => {
  const candidate = (id: string) => ({
    id, status: "delivered", attempt: { items: [{ name: "answer", ref: id, text: "source " + id }] },
  });
  const read = (choice: string) => resolveFinalSubmittedText({}, { steps: [candidate("a"), candidate("b"),
    { id: "review", status: "delivered", attempt: { items: [
      { name: "selection", text: choice }, { name: "rationale", text: "not a replacement answer" },
    ] } },
  ] }, "review");
  expect(await read("b")).toEqual({ text: "source b", choice: "b" });
  expect(await read("none")).toEqual({ text: "", choice: "none" });
  expect(await read("unknown")).toEqual({ text: "", choice: "unknown" });
});
