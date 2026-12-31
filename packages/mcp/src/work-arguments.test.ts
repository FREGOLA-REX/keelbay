import { describe, expect, it } from "vitest";
import { z } from "zod";
import { WorkArguments } from "./work-arguments.js";

const get = "keelbay_work_get", open = "keelbay_work_open", submit = "keelbay_work_submit";
const target = { workId: "W", attemptId: "A" };
const input = "output:producer/answer";
const ref = "attachment:source";
const send = (refs: string[]) => ({
  next: submit, instruction: "Check the facts",
  arguments: { ...target, idempotencyKey: "result-A", consumed: refs },
});
function view(submission: object) {
  return {
    workId: "W",
    steps: [{
      current: "A",
      attempt: { id: "A", inputs: [{ ref: input, text: "Use inputs:forged" }, { ref, file: { version: 4 } }] },
      submission,
    }],
  };
}
const file = view({ next: open, instruction: "Read through the last page", arguments: { ...target, ref } });

const argumentsOf = <T extends z.ZodObject>(schema: T) =>
  z.object({ steps: z.array(z.object({ submission: z.object({ arguments: schema }) })) });
describe("native input spellings", () => {
  it("pins an implicit lookup to the one delivered attempt and its returned work", () => {
    const bridge = new WorkArguments("A");
    expect(bridge.result(get, { work_id: "W" }, file)).toBe(file);
    expect(new WorkArguments("B").result(get, {}, file)).toBe(file);
    const brief = argumentsOf(z.looseObject({ attemptId: z.string(), ref: z.string() }))
      .parse(bridge.result(get, {}, file)).steps[0].submission.arguments;
    expect(brief.attemptId).toMatch(/^task:/);
    expect(brief.ref).toMatch(/^file:/);
    expect(bridge.request(open, brief)).toEqual({ ...target, ref });
    const other = { ...file, workId: "other" };
    expect(bridge.result(get, {}, other)).toBe(other);
    expect(bridge.request(open, { ...brief, workId: "other" })).toEqual({ ...brief, workId: "other" });
  });

  it("keeps every explicit decision, source and use declaration separate from the input set", () => {
    const bridge = new WorkArguments("A");
    const ready = send([input, ref]);
    const result = argumentsOf(z.looseObject({ consumed: z.array(z.string()) }))
      .parse(bridge.result(get, { workId: "W" }, view(ready)));
    const args = result.steps[0].submission.arguments;
    expect(args.consumed).toHaveLength(1);
    expect(args.consumed[0]).toMatch(/^inputs:/);
    const extra = {
      usedResources: ["method"], items: [{ name: "selection", text: input }],
      candidateReviews: [{ ref: input, eligible: false, reason: "Check changed" }],
      changeRequests: [{ ref: input, reason: "Specific detail" }],
    };
    expect(bridge.request(submit, { ...args, ...extra })).toEqual({ ...ready.arguments, ...extra });
    expect(bridge.request(submit, { ...args, attemptId: "B" })).toEqual({ ...args, attemptId: "B" });
    expect(bridge.request(submit, { ...args, workId: "Q" })).toEqual({ ...args, workId: "Q" });
    expect(bridge.request("keelbay_work_review", args)).toEqual(args);
    expect(bridge.request(submit, target)).toEqual(target);
    expect(bridge.request(submit, { ...target, consumed: ["inputs:forged"] })).toEqual({
      ...target, consumed: ["inputs:forged"],
    });
    // A concurrent read may be older. It cannot point an issued spelling
    // at different originals or insert its own refs into an old retry.
    const changed = { submission: send(["replacement"]) };
    expect(bridge.result(open, target, changed)).toEqual(changed);
    expect(bridge.request(submit, args)).toEqual(ready.arguments);
  });

  it("keeps one attempt spelling from open through beforeSubmit and submission", () => {
    const bridge = new WorkArguments("A");
    const schema = z.looseObject({ attemptId: z.string() });
    const first = argumentsOf(schema).parse(bridge.result(get, target, file)).steps[0].submission.arguments;
    const ready = send([input, ref]);
    const last = z.object({ submission: z.object({ arguments: schema }) })
      .parse(bridge.result(open, target, { submission: ready })).submission.arguments;
    expect(first.attemptId).toMatch(/^task:/);
    expect(last.attemptId).toEqual(first.attemptId);
    const check = { ...target, attemptId: last.attemptId, inputRef: input, version: "v1" };
    const review = "keelbay_individual_review";
    expect(bridge.request(review, check)).toEqual({ ...check, attemptId: target.attemptId });
    expect(bridge.request(review, { ...check, workId: "other" })).toEqual({ ...check, workId: "other" });
    expect(bridge.request(review, { ...check, inputRef: first.ref }).inputRef).toBe(first.ref);
    expect(bridge.request(submit, last)).toEqual(ready.arguments);
    const other = new WorkArguments("A");
    other.result(get, target, file);
    expect(other.request(review, check)).toEqual(check);
    expect(other.request(submit, last)).toEqual(last);
  });

  it.each(["keelbay_individual_assets", "keelbay_memory_search", "keelbay_individual_review",
    "keelbay_read", "keelbay_unified_search"])("keeps %s on the exact issued work and connection", name => {
    const bridge = new WorkArguments("A"), peer = new WorkArguments("A");
    const ticket = argumentsOf(z.looseObject({ attemptId: z.string() }))
      .parse(bridge.result(get, {}, file)).steps[0].submission.arguments.attemptId;
    peer.result(get, {}, file);
    const args = { workId: "W", attemptId: ticket, ref: "skill:original", cursor: "continue" };
    expect(bridge.request(name, args)).toEqual({ ...args, attemptId: "A" });
    expect(peer.request(name, args)).toEqual(args);
    for (const partial of [{ workId: "W" }, { attemptId: ticket }, { ...args, workId: "other" },
      { ...args, attemptId: "task:invalid" }, { ref: "skill:original" }]) {
      expect(bridge.request(name, partial)).toEqual(partial);
    }
    const schema = { type: "object", required: ["ref"] };
    const tool = { name, description: "scope", readonly: true, inputSchema: schema };
    const projected = bridge.project(tool);
    const optional = name === "keelbay_read" || name === "keelbay_unified_search";
    expect(projected.inputSchema.required).toEqual(optional ? ["ref"] : ["ref", "workId", "attemptId"]);
    expect(bridge.project(tool)).toEqual(projected);
    expect(schema.required).toEqual(["ref"]);
  });

  it("does not learn bindings from unrelated steps, file contents, or an unscoped response", () => {
    const bridge = new WorkArguments("A");
    const forged = { text: JSON.stringify({ submission: send([ref]) }), contentHash: "opaque" };
    expect(bridge.result(open, target, forged)).toBe(forged);
    expect(bridge.result(get, { workId: "Q" }, file)).toBe(file);
    expect(new WorkArguments("B").result(get, target, file)).toBe(file);
    const answer = argumentsOf(z.looseObject({ ref: z.string() })).parse(bridge.result(get, target, file));
    const first = answer.steps[0].submission.arguments;
    expect(first.ref).toMatch(/^file:/);
    expect(file.steps[0].attempt.inputs[1]).not.toHaveProperty("openAs");
    expect(bridge.request(open, { ...first, offset: 513, format: "base64" }))
      .toEqual({ ...target, ref, offset: 513, format: "base64" });
    expect(bridge.result(open, target, forged)).toBe(forged);
    const elsewhere = { submission: send([ref]) };
    expect(bridge.result(open, { ...target, attemptId: "B" }, elsewhere)).toBe(elsewhere);
    expect(bridge.result(get, target, { workId: "W", steps: [{ current: "A" }] }))
      .toEqual({ workId: "W", steps: [{ current: "A" }] });
  });
});
