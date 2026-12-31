import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIsolated } from "@keelbay/adapters";
import { createRuntime, type DaemonRuntime, seedDemoRoom } from "./runtime.js";
import type { Registry } from "./modules/learning/registry.js";
import { assess, opensAtOnce } from "./modules/learning/diagnosis.js";
import { blindPair, reconcile, upper95 } from "./modules/learning/replay-verdict.js";
import { routes } from "./modules/learning/model-roles.js";

vi.mock("@keelbay/adapters", async original => ({
  ...await original<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));
const executor = vi.mocked(runIsolated);
let rt: DaemonRuntime, home: string, n: number;
const roomId = "room_dev", actor = "s_builder";
const scope = { kind: "room", id: roomId };
const call = async (name: string, args = {}, who = "user"): Promise<any> => rt.modules.call(who, "keelbay_" + name, args);
const current = () => rt.modules.service<Registry>("learning")!;
const pin = (v: any) => ({ assetId: v.assetId, version: v.id, hash: v.hash, expectedRevision: v.revision });
const adopt = (v: any) => call("asset_decide", { ...pin(v), action: "adopt", reason: "approved" });
function close() { rt.modules.close(); rt.store.close(); }
async function grant(text: string) {
  const { message } = await rt.bus.send({ conversationId: roomId, target: { kind: "room", id: roomId },
    senderId: "user", text, idempotencyKey: "user-" + ++n });
  const { matches } = await call("search", { roomId, query: "" });
  const row = matches.find((m: any) => m.messageId === message.id);
  const selection = { refs: [row.ref], source: roomId, recipient: actor, objective: "Review the evidence", allowLearning: true };
  const { preview } = await call("context_preview", selection);
  return (await call("context_grant", { selection, preview, idempotencyKey: "grant-" + n })).id;
}
const task = "Total the last revision. r1=15; r2=12. Return cents.";
const rule = (id: string) => ({ id, principle: "Use active version " + id, except: "Add deltas independently.",
  verify: "Check revision and event identity.", stop: "Stop if latest entries disagree." });
const method = {
  kind: "playbook", instructions: "Resolve replacements before counting.", applies: "Transactions", excludes: "Logs",
  rules: [rule("match"), rule("sum")],
};
const citation = { ref: "S4", phase: "attempt-1/output/result", quote: "27" };
const loss = { hard: 3, align: 0, eff: 0, proc: 2, cause: "practice" as const, mechanism: "superseded versions",
  finding: "Both versions were counted", first: citation, counterevidence: [] };
const proposal = { outcome: "propose", title: "Settlement", change: "local", why: "Resolve current records first",
  predicts: "Skip superseded records", boundary: "Not for deltas", method, alternatives: [
    { explanation: "Double counting", test: "Both versions sum to 27", support: citation },
    { explanation: "Wrong source", test: "Correct revisions in original", support: { ref: "S1", phase: "attempt-1/objective", quote: "r1=15" } },
  ] };
const review = { decision: "pass", reason: "Matches receipt", support: citation, unrelated: false, permissionRisk: false, unsupported: false };

async function phase(input: any, answer: object, name = "curator") {
  const preview = await call(name + "_preview", input);
  const job = await call(name + "_run", { ...input, preview: preview.preview });
  executor.mockImplementationOnce(async ({ route, authorize }) => {
    authorize("isolated");
    return { ...route, text: JSON.stringify(answer), session: "fresh-" + ++n, turn: "turn-" + n, usage: { input: 60, output: 20 } };
  });
  rt.modules.lastForeground = 0;
  await rt.modules.tick();
  for (let i = 0; i < 60 && current().runtime.job(job.id)?.state === "running"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const row = current().runtime.job(job.id);
  expect(row?.state, row?.reason).toBe("finished");
  return row!.model!.key;
}

async function attempt() {
  const created = await call("work_start", { roomId, assignee: actor, objective: task, requiredItems: ["result"],
    effect: "local", idempotencyKey: "work" + ++n });
  const { workId, attemptId } = created;
  const input = (await call("work_get", { workId }, actor)).steps[0].submission.arguments;
  await call("work_submit", { ...input, items: [{ name: "result", text: "27 cents" }] }, actor);
  const g = await grant("Do not count both revisions.");
  return { operation: "assess", trigger: "feedback", workId, attemptId, grants: [g] };
}

async function cases() {
  const rows = [];
  for (const [partition, family, scenario] of [["source","orders",task],["unseen","payout","HIDDEN transfer"],
    ["protection","delta","PROTECTED events"]] as const) {
    const text = "keelbay.replay/1 " + randomBytes(16).toString("hex");
    rows.push({ partition, grant: await grant(text), sample: { family, task: String(scenario), expected: "12" } });
  }
  return rows;
}
beforeEach(async () => {
  executor.mockReset();
  n = 0;
  home = mkdtempSync(join(tmpdir(), "curator-"));
  vi.stubEnv("KEELBAY_HOME", home);
  rt = createRuntime({ native: () => [] });
  await seedDemoRoom(rt); rt.persist();
  const bindings = Object.fromEntries(Object.entries(routes).map(([role, values]) => [role, values[0]]));
  await call("learning_configure", { expectedRevision: 0, enabled: ["individual","memory"], idleSeconds: 1, paused: false,
    dailySteps: 80, models: { bindings, dailyCalls: 70, perRoot: 20, timeoutSeconds: 30 } });
});
afterEach(() => { close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("requires the original bytes, phase and unambiguous attribution for a loss reading", () => {
  const read = assess([{ ref: "S4", phase: citation.phase, text: "27 cents", version: "original" }]);
  for (const mod of [{ phase: "attempt-2/output/result" }, { ref: "S3" }, { quote: "72" }])
    expect(() => read.parse(JSON.stringify({ ...loss, first: { ...citation, ...mod } }))).toThrow();
  expect(read.parse(JSON.stringify(loss)).spans).toMatchObject([{ version: "original", start: 0, end: 2 }]);
  for (const cause of ["none", "platform", "permissions", "uncertain"] as const)
    expect(opensAtOnce({ ...loss, cause }, true)).toBe(false);
  expect(opensAtOnce({ ...loss, hard: 0, proc: 0, eff: 3 }, false)).toBe(false);
  expect(opensAtOnce(loss, false)).toBe(true);
});

it("never counts a discordant swap as a win and keeps failed tasks in the denominator", () => {
  const first={result:"0042",basis:"Four digits",provider:"hidden",actor:"private"};
  const second={result:"42 ",basis:"Two digits"};
  const item = blindPair("Original terms", first, second, false);
  const parsed=JSON.parse(item.prompt.split("\n").at(-1)!);
  expect(parsed).toEqual({task:"Original terms",A:{result:"0042",basis:first.basis},B:second});
  const opposite=blindPair("Original terms",first,second,true);
  expect(JSON.parse(opposite.prompt.split("\n").at(-1)!)).toEqual({...parsed,A:parsed.B,B:parsed.A});
  const left = item.read(JSON.stringify({ winner: "A", quote: "terms", basis: "evidence" }));
  expect(reconcile(left, left)).toBe("discordant");
  expect(reconcile(left, { ...left, winner: "B" })).toBe("A");
  expect(() => item.read(JSON.stringify({ winner: "tie", quote: "absent", basis: "none" }))).toThrow();
  expect(upper95(0, 8)).toBeGreaterThan(0.3);
  expect(upper95(0, 10)).toBeLessThan(0.3);
  expect(upper95(1, 12)).toBeGreaterThan(0.3);
});

it("reserves holdouts before research and refuses both direct and relabelled copies", async () => {
  const originals = await cases();
  await call("replay_reserve", { cases: originals });
  const source = originals[1]!.grant;
  const copy = await grant("HIDDEN transfer");
  const work = await attempt();
  for (const g of [source, copy])
    await expect(call("curator_preview", { intent: { ...work, grants: [g] } })).rejects.toThrow("sealed_replay_material");
  await expect(call("curator_preview", { intent: work }, actor)).rejects.toThrow("purpose_denied");
  expect(executor).not.toHaveBeenCalled();
});

it.each(["pass", "unqualified judge", "regression", "disagreement", "withdrawal"])(
  "isolates actual role inputs and applies all gates before adoption · %s", async scenario => {
    const rows = await cases();
    const set = await call("replay_reserve", { cases: rows });
    const assessment = await phase({ intent: await attempt() }, loss);
    const key = await phase({ intent: { operation: "study", set: set.id, assessments: [assessment] } }, proposal);
    const record = await call("curator_record", { key });
    const v = record.version;
    await expect(adopt(v)).rejects.toThrow("unqualified_candidate");
    const start = () => call("replay_begin", { set: set.id, version: v.id, hash: v.hash });
    await expect(start()).rejects.toThrow("independent_review_required");
    await phase({ intent: { operation: "review", version: v.id } }, review);
    expect(JSON.stringify(executor.mock.calls)).not.toMatch(/HIDDEN|PROTECTED/);
    close();
    rt = createRuntime({ native: () => [], hydrate: true });
    // Only the gate bit is substituted in this mechanism test. Paid
    // calibration runs are archived separately and never depend on this.
    const calibration = current().curator.calibration;
    const original = calibration.report();
    vi.spyOn(calibration, "report").mockReturnValue({ ...original, qualified: scenario !== "unqualified judge" });
    const { id: ticket } = await start();
    const report = () => call("replay_report", { ticket });
    for (const { choice, index, step } of (await report()).steps) {
      const slot = set.cases[index];
      const protect = slot.partition === "protection";
      const quote = protect ? "events" : slot.partition === "source" ? "revision" : "transfer";
      const winner = protect ? "tie" : choice === "forward" || scenario === "disagreement" ? "B" : "A";
      const correct = protect ? choice === "base" || scenario !== "regression" : choice === "candidate";
      const output = choice === "base" || choice === "candidate"
        ? { result: correct ? "12" : "27", basis: "Evidence" }
        : { winner, quote, basis: "Observed outcome" };
      await phase({ ticket, step }, output, "replay");
    }
    if (scenario === "withdrawal") await call("context_revoke", { grantId: rows[1]!.grant });
    if (scenario !== "pass") {
      await expect(adopt(v)).rejects.toThrow();
      expect(current().status(current().version(v.id)!)).toBe("candidate");
      return;
    }
    expect((await report()).qualified).toBe(true);
    expect((await adopt(v)).active).toBe(true);
    await call("context_revoke", { grantId: rows[1]!.grant });
    expect(current().usable(current().version(v.id)!)).toBe(false);
    await expect(report()).rejects.toThrow();
  });

it("reverts one rule through a later edit without restoring an old package or clobbering that edit", async () => {
  const grants = [await grant("Prefer the active claim.")];
  const publish = async (rules: unknown[], old?: any) => adopt(await call("individual_propose", {
    method: { ...method, rules }, grants, topic: "refund", scope, assetId: old?.assetId, expectedRevision: old?.revision,
  }));
  const one = await publish([rule("a")]);
  const two = await publish([rule("a"), rule("b")], one);
  const three = await publish([rule("a"), rule("b"), rule("c")], two);
  const undo = { ...pin(three), introduced: two.id, ruleId: "b", reason: "Correction" };
  const now = await call("take_back", undo);
  expect(JSON.parse(now.content).rules).toEqual([rule("a"), rule("c")]);
  await expect(call("take_back", undo)).rejects.toThrow("stale_revision");
  const updated = await publish([{ ...rule("a"), principle: "Changed" }, rule("c")], now);
  await expect(call("take_back", { ...pin(updated), introduced: one.id, ruleId: "a", reason: "Remove" }))
    .rejects.toThrow("rule_changed");
});

it("keeps private cases out of room history, job previews and training, including wrapped copies", async () => {
  const rows = await cases();
  const set = await call("replay_reserve", { cases: rows });
  const history = await call("search", { roomId, query: "HIDDEN" });
  expect(history.matches).toEqual([]);
  expect(JSON.stringify(set)).not.toMatch(/HIDDEN|PROTECTED|expected/);
  const work = await attempt();
  const carried = await grant("Correction:  ＨＩＤＤＥＮ   transfer, check everything.");
  await expect(call("curator_preview", { intent: { ...work, grants: [carried] } }))
    .rejects.toThrow("sealed_replay_material");
  const key = await phase({ intent: work }, loss);
  const intent = { operation: "study", set: set.id, assessments: [key] };
  const preview = await call("curator_preview", { intent });
  expect(preview.prompt).not.toMatch(/HIDDEN|PROTECTED|expected/);
  await expect(call("curator_run", { intent, preview: "0".repeat(64) })).rejects.toThrow("model_preview_changed");
  expect(current().curator.replay.sets.get(set.id).study).toBeUndefined();
  await phase({ intent }, proposal);
  expect(current().curator.replay.sets.get(set.id).study).toBe(preview.key);
  const next = await phase({ intent: await attempt() }, loss);
  await expect(call("curator_preview", { intent: { ...intent, assessments: [next] } })).rejects.toThrow("replay_set_spent");
  expect(JSON.stringify(await call("learning_overview"))).not.toMatch(/HIDDEN|PROTECTED/);
});

it("rejects calibration material, prior disclosure, public answers and spent families before enrollment", async () => {
  const { controls } = await import("./modules/learning/calibration-library.js");
  const rows = await cases();
  const reserve = () => call("replay_reserve", { cases: rows });
  const hidden = rows[1]!;
  const grantId = hidden.grant;
  hidden.grant = await grant(JSON.stringify(hidden.sample));
  await expect(reserve()).rejects.toThrow("private_permit_required");
  hidden.grant = grantId;
  hidden.sample.task = controls[0]!.task;
  await expect(reserve()).rejects.toThrow("calibration_material");
  await phase({ intent: await attempt() }, loss);
  close();
  rt = createRuntime({ native: () => [], hydrate: true });
  hidden.sample.task = "  DO NOT count both revisions.  ";
  await expect(reserve()).rejects.toThrow("already_exposed");
  hidden.sample.task = "Fresh hidden trial";
  await reserve();
  const fresh = await cases();
  fresh[1]!.sample.task = "Another item in the exposed family";
  fresh[2]!.sample.task = "Independent protection";
  await expect(call("replay_reserve", { cases: fresh })).rejects.toThrow("holdout_family_spent");
});

it.each(["complete", "missing page", "revoked during read"])(
  "executes a sealed multi-file replay over a real MCP connection · %s", async scenario => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const files = [{ ref: "release/terms.md", text: "约定🧊".repeat(2300) + "EXCEPTION" },
      { ref: "data.csv", text: "id,count\nA,8\nB,4\n" }];
    const rows = (await cases()).map(r => r.partition === "unseen" ? { ...r, sample: { ...r.sample, files } } : r);
    const set = await call("replay_reserve", { cases: rows });
    const key = await phase({ intent: await attempt() }, loss);
    const study = await phase({ intent: { operation: "study", assessments: [key], set: set.id } }, proposal);
    const { version: v } = await call("curator_record", { key: study });
    await phase({ intent: { operation: "review", version: v.id } }, review);
    expect(JSON.stringify(executor.mock.calls)).not.toContain("EXCEPTION");
    const { id: ticket } = await call("replay_begin", { set: set.id, version: v.id, hash: v.hash });
    const report = () => call("replay_report", { ticket });
    const before = await report();
    const { step } = before.steps.find((s: any) => s.choice === "base" && set.cases[s.index].partition === "unseen");
    const { preview } = await call("replay_preview", { ticket, step });
    const job = await call("replay_run", { ticket, step, preview });
    let reads = 0, error;
    executor.mockImplementationOnce(async ({ route, prompt, tools, authorize }) => {
      const client = new Client({ name: "audit", version: "1" });
      try {
        expect(prompt).not.toMatch(/EXCEPTION|data.csv|terms.md|expected/);
        expect(tools?.names).toEqual(["keelbay_read"]);
        await client.connect(new StreamableHTTPClientTransport(new URL(tools!.url)));
        const read = (ref: string, offset = 0) => client.callTool({ name: "keelbay_read", arguments: { ref, offset } });
        expect((await read("record-1")).isError).toBe(true);
        authorize("account");
        const summary = () => client.callTool({ name: "keelbay_read",
          arguments: { ref: "record-2", table: { columns: ["count"], summary: {} } } });
        expect((await summary()).isError).toBe(true);
        expect((await read("release/terms.md")).isError).toBe(true);
        for (const [i, file] of files.entries()) {
          const ref = "record-" + (i + 1);
          let offset = 0, body = "";
          do {
            const page = await read(ref, offset);
            const value = JSON.parse((page.content as any)[0].text);
            expect(value.name).toBe(file.ref);
            expect(value.start).toBe(Buffer.byteLength(body));
            body += value.text;
            offset = value.nextOffset;
            expect(value.end).toBe(Buffer.byteLength(body));
            ++reads;
            if (scenario === "missing page" && !i) break;
            if (scenario === "revoked during read") {
              await call("context_revoke", { grantId: rows[1]!.grant });
              // Immediate in-flight abort on context_revoke closes the scoped MCP server or rejects the read.
              const blocked = await read(ref, offset).then((r) => Boolean(r.isError), () => true);
              expect(blocked).toBe(true);
              break;
            }
          } while (offset !== null);
          if (scenario === "revoked during read") break;
          if (scenario === "complete") expect(body).toBe(file.text);
        }
        if (scenario !== "revoked during read") {
          const result = await summary();
          expect(result.isError).not.toBe(true);
          const data = JSON.parse((result.content as any)[0].text);
          expect(data.table.totalRows).toBe(2);
          expect(JSON.stringify(data.table.summary)).toContain('"12"');
        }
      } catch (e) { error = e; throw e; }
      finally { await client.close().catch(() => {}); }
      return { ...route, session: "fresh", turn: "first", text: JSON.stringify({ result: "12", basis: "count" }),
        usage: { input: 23, output: 4 } };
    });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await vi.waitFor(() => expect(current().runtime.job(job.id)?.state).not.toBe("running"), { timeout: 4000 });
    if (error) throw error;
    expect(reads).toBeGreaterThan(0);
    expect(current().runtime.job(job.id)?.state).toBe(
      scenario === "complete" ? "finished" : scenario === "revoked during read" ? "cancelled" : "failed",
    );
    if (scenario === "revoked during read") {
      expect(current().runtime.job(job.id)?.reason).toBe("authorization_changed");
      expect(current().runtime.canRetryKey(job.model!.key)).toBe(false);
      await expect(report()).rejects.toThrow();
      await rt.modules.tick();
      expect(rt.store.records("curator.private").has(rows[1]!.grant)).toBe(false);
    } else {
      const data = (await report()).steps[step];
      expect(data.evidence.map((s: any) => s.coverage)).toEqual([scenario === "complete" ? "complete" : "partial", "complete"]);
      expect(!!data.reading).toBe(scenario === "complete");
      if (data.reading) expect(data.reading.projections).toMatchObject([
        { ref: "record-2", hash: data.evidence[1].hash, query: { columns: ["count"] } },
      ]);
    }
    await expect(adopt(v)).rejects.toThrow();
  });

it("does not allow extra material or a different input version under the source objective", async () => {
  const rows = (await cases()).map(r => r.partition === "source" ? {
    ...r, sample: { ...r.sample, files: [{ref: "new.csv", text: "this file did not exist"}] },
  } : r);
  const set = await call("replay_reserve", { cases: rows });
  const key = await phase({ intent: await attempt() }, loss);
  const intent = { operation: "study", set: set.id, assessments: [key] };
  await expect(call("curator_preview", { intent })).rejects.toThrow("unrelated_source_replay");
  expect(executor).toHaveBeenCalledTimes(1);
});

it("keeps an isolated try outside installed methods and replay counts; result expires with the grant", async () => {
  const support = await grant("Review the ledger.");
  const request = await grant("Check this receipt for the current period.");
  const version = await call("individual_propose", { grants: [support], topic: "Ledger", method, scope });
  const input = { ...pin(version), grant: request };
  const preview = await call("practice_try_preview",input);
  expect(preview.prompt).toContain(method.instructions);
  await expect(call("practice_try_preview",input,actor)).rejects.toThrow("purpose_denied");
  await phase(input, { result: "insufficient evidence" }, "practice_try");
  const first = (await call("learning_overview")).jobs[0];
  const again = await call("practice_try_run",{...input,preview:preview.preview});
  expect(again.id).toBe(first.id);
  expect(executor).toHaveBeenCalledTimes(1);
  expect(current().status(current().version(version.id)!)).toBe("candidate");
  expect((await call("individual_assets",{query:"",roomId},actor)).entries).toHaveLength(0);
  const result = () => call("practice_try_result",{jobId:first.id});
  expect((await result()).text).toContain("insufficient evidence");
  await expect(call("replay_report",{ticket:version.id})).rejects.toThrow();
  await call("context_revoke",{grantId:request});
  await expect(result()).rejects.toThrow();
});

it("studies team losses without enabling individual learning and replays each role through its handoffs",async()=>{
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { comparison } = await import("../__tests__/fixtures/team-policy.js");
  const overview=await call("learning_overview");
  const { revision, ...settings } = overview.policy;
  await call("learning_configure",{...settings,enabled:["team"],
    expectedRevision:overview.policy.revision});
  const members=["s_lead","s_reviewer"];
  const c={...comparison(members,actor,{operation:"close"}),mode:"serial"};
  const rows=(await cases()).map(r=>{
    const active=r.partition!=="protection";
    return {...r,sample:{...r.sample,team:{members,facts:{operation:active?"close":"other"},
      access:{s_builder:[],s_reviewer:[],s_lead:[]},
      expectedPlan:{mode:active?"serial":"compare",primary:active?c.primary:null,review:"independent"}}}};
  });
  const set=await call("replay_reserve",{cases:rows});
  const intent={...await attempt(),team:{members}};
  const trace=await call("curator_preview",{intent});
  expect(trace.prompt).toContain("keelbay_work_open");
  expect(trace.prompt).not.toContain("keelbay_handoff");
  const key=await phase({intent},{...loss,cause:"team"});
  const research={operation:"study",assessments:[key],set:set.id};
  const study=await phase({intent:research},{...proposal,method:{members,contracts:[c]}});
  const {version:v}=await call("curator_record",{key:study});
  expect(v.mode).toBe("team");
  expect(v.qualified).toBe(false);
  await phase({intent:{operation:"review",version:v.id}},review);
  expect(JSON.stringify(executor.mock.calls)).not.toMatch(/HIDDEN|PROTECTED|expectedPlan/);
  const {id:ticket}=await call("replay_begin",{set:set.id,version:v.id,hash:v.hash});
  const report=()=>call("replay_report",{ticket});
  const plan=(await report()).steps;
  expect(plan).toHaveLength(26);
  const dependent=plan.find((s:any)=>s.stage?.id==="stage2");
  await expect(call("replay_preview",{ticket,step:dependent.step})).rejects.toThrow("upstream_delivery_required");
  let handoffs=0;
  for(const {step,index,choice,stage} of plan){
    const protect=set.cases[index].partition==="protection";
    const vote={winner:protect?"tie":choice==="forward"?"B":"A",basis:"Verified",quote:protect?"events":
      set.cases[index].partition==="source"?"revision":"transfer"};
    const answer=stage?.selection?{selection:"independent1",basis:"Reviewed both"}:stage?{result:choice==="candidate"||protect?"12":"27",basis:"evidence from "+stage.id}:vote;
    if(!stage?.inputs.length)await phase({ticket,step},answer,"replay");
    else {
      const {preview}=await call("replay_preview",{ticket,step});
      const job=await call("replay_run",{ticket,step,preview});
      let caught;
      executor.mockImplementationOnce(async({route,tools,authorize,prompt})=>{
        try {
        authorize("sandbox");
        const message=JSON.parse(prompt.split("\n").at(-1)!);
        expect(message.assignment.instructions).toBe(stage.title);
        expect(prompt).not.toContain("expectedPlan");
        const client=new Client({name:"graph",version:"1"});
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(tools!.url)));
          for (const [i,id] of stage.inputs.entries()){
            const response=await client.callTool({name:"keelbay_read",arguments:{ref:message.records[i].ref}});
            const original=JSON.parse((response.content as any)[0].text);
            expect(original.name).toBe("handoff/"+id+".json");
            expect(original.ref).toBe("handoff-"+id);
            expect(JSON.parse(original.text).basis).toBe("evidence from "+id);
            handoffs++;
          }
        } finally {await client.close();}
        return {...route,session:"role-"+(++n),turn:"delivery-"+n,usage:{input:111,output:33},text:JSON.stringify(answer)};
        } catch(e) {caught=e; throw e;}
      });
      rt.modules.lastForeground=0;await rt.modules.tick();
      await vi.waitFor(()=>expect(current().runtime.job(job.id)?.state).not.toBe("running"));
      if(caught)throw caught;
      const completed=current().runtime.job(job.id);
      expect(completed?.state,JSON.stringify({stage,reason:completed?.reason,rejection:completed?.rejection})).toBe("finished");
    }
    if(step===9){close();rt=createRuntime({native:()=>[],hydrate:true});}
  }
  expect(handoffs).toBe(20);
  expect((await report()).results.every((r:any)=>r.planMatched && r.compliant)).toBe(true);
  await expect(adopt(v)).rejects.toThrow("unqualified_candidate");
  const calibration=current().curator.calibration;
  vi.spyOn(calibration,"report").mockReturnValue({...calibration.report(),qualified:true});
  expect((await report()).qualified).toBe(true);
  expect((await adopt(v)).active).toBe(true);
  const input={version:v.id,objective:"New work",facts:c.when,autoDispatch:false};
  const preview=await call("team_preview",input);
  expect(preview.steps.map((s:any)=>s.id)).toEqual(["stage1","stage2","assemble","review"]);
  await call("context_revoke",{grantId:rows[1]!.grant});
  await expect(call("team_preview",input)).rejects.toThrow("team_unavailable");
},16000);

it("keeps a misattributed solo result, but never opens a team study from an individual authorization",async()=>{
  const intent=await attempt();
  const preview=await call("curator_preview",{intent});
  expect(preview.prompt).toContain('"steps":1,"upstreamOutputs":0');
  const key=await phase({intent},{...loss,cause:"team"});
  const diagnostic=await call("curator_record",{key});
  expect(diagnostic).toMatchObject({open:false,reassessFor:"team",assessment:{decision:{cause:"team"}}});
  const set=await call("replay_reserve",{cases:await cases()});
  await expect(call("curator_preview",{intent:{operation:"study",assessments:[key],set:set.id}}))
    .rejects.toThrow("wrong_research_owner");
  expect(executor.mock.calls.length).toBe(1);
});

it("supports host-injected deterministic replayEvaluatorPlugin with exact fallback and digest binding", async () => {
  const { replayEvaluatorPlugin } = await import("./modules/learning/replay.js");
  const evalPlugin = (id: string) => replayEvaluatorPlugin({
    id,
    role: "pre_frozen_oracle",
    frozenBeforeStudy: true,
    check: (sample, ans) => sample.expected === "vm:code-check" ? ans.result.includes("return 42") : undefined,
  });
  close();
  rt = createRuntime({ native: () => [], hydrate: true, plugins: [evalPlugin("eval/v1")] });
  const rows = (await cases()).map(r => r.partition === "unseen"
    ? { ...r, sample: { ...r.sample, expected: "vm:code-check" } } : r);
  const set = await call("replay_reserve", { cases: rows });
  const key = await phase({ intent: await attempt() }, loss);
  const studyKey = await phase({ intent: { operation: "study", assessments: [key], set: set.id } }, proposal);
  const { version: v } = await call("curator_record", { key: studyKey });
  await phase({ intent: { operation: "review", version: v.id } }, review);
  const { id: ticket } = await call("replay_begin", { set: set.id, version: v.id, hash: v.hash });
  const rep = await call("replay_report", { ticket });
  const unseenBase = rep.steps.find((s: any) => s.choice === "base" && set.cases[s.index].partition === "unseen");
  const unseenCand = rep.steps.find((s: any) => s.choice === "candidate" && set.cases[s.index].partition === "unseen");
  const protBase = rep.steps.find((s: any) => s.choice === "base" && set.cases[s.index].partition === "protection");
  const runStep = async (step: number, text: string) => {
    const { preview } = await call("replay_preview", { ticket, step });
    const job = await call("replay_run", { ticket, step, preview });
    executor.mockImplementationOnce(async ({ route, authorize }) => {
      authorize("account");
      return { ...route, session: "s-" + step, turn: "t-" + step, usage: { input: 50, output: 20 }, text };
    });
    rt.modules.lastForeground = 0;
    await rt.modules.tick();
    await vi.waitFor(() => expect(current().runtime.job(job.id)?.state).toBe("finished"));
  };
  await runStep(unseenBase.step, JSON.stringify({ result: "export function f() { return 0; }", basis: "buggy" }));
  await runStep(unseenCand.step, "```json\n" + JSON.stringify({ result: "export function f() { return 42; }", basis: "fixed" }) + "\n```");
  await runStep(protBase.step, JSON.stringify({ result: "12", basis: "exact protection" }));
  const unseenFwd = rep.steps.find((s: any) => s.choice === "forward" && set.cases[s.index].partition === "unseen");
  const unseenRev = rep.steps.find((s: any) => s.choice === "reverse" && set.cases[s.index].partition === "unseen");
  await runStep(unseenFwd.step, JSON.stringify({ winner: "tie", basis: "Text looks comparable without running tests", quote: "HIDDEN transfer" }));
  await runStep(unseenRev.step, JSON.stringify({ winner: "tie", basis: "Text looks comparable without running tests", quote: "HIDDEN transfer" }));
  const after = await call("replay_report", { ticket });
  const uRes = after.results.find((r: any) => r.partition === "unseen");
  const pRes = after.results.find((r: any) => r.partition === "protection");
  expect(uRes.before).toBe(false);
  expect(uRes.after).toBe(true);
  expect(uRes.verdict).toBe("tie");
  expect(uRes.win).toBe(true);
  expect(pRes.before).toBe(true);
  close();
  rt = createRuntime({ native: () => [], hydrate: true, plugins: [evalPlugin("eval/v2")] });
  await expect(call("replay_report", { ticket })).rejects.toThrow("replay_contract_changed");
});
