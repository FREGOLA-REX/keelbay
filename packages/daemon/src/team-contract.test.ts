import { runIsolated } from "@keelbay/adapters";
import { setImmediate } from "node:timers/promises";
import { routes } from "./modules/learning/model-roles.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "./runtime.js";
import { comparison } from "../__tests__/fixtures/team-policy.js";
import type { Contract } from "./modules/learning/team-policy.js";

vi.mock("@keelbay/adapters", async original => ({
  ...await original<typeof import("@keelbay/adapters")>(), runIsolated: vi.fn(),
}));
let rt: DaemonRuntime, home: string, n: number;
const roomId="room_dev", primary="s_lead", peer="s_builder", reviewer="s_reviewer";
const members=[peer,primary];
const call=async (name:string,input:object={},actor="user"):Promise<any>=>
  rt.modules.call(actor,"keelbay_"+name,input);
const get=(workId:string,actor="user")=>call("work_get",{workId},actor);
function close(){rt.modules.close();rt.store.close();}
async function source(text:string) {
  const {message}=await rt.bus.send({senderId:"user",source:"user",conversationId:roomId,text,
    target:{kind:"participant",id:"user"},idempotencyKey:"source"+(++n)});
  return {messageId:message.id,revision:message.revision};
}
async function grant(text:string,recipient=reviewer) {
  const {messageId}=await source(text);
  const row=(await call("search",{roomId,query:""})).matches.find((r:any)=>r.messageId===messageId);
  const selection={source:roomId,recipient,refs:[row.ref],objective:"Verify documented handoff rules",allowLearning:true};
  const {preview}=await call("context_preview",selection);
  return (await call("context_grant",{selection,preview,idempotencyKey:"grant"+n})).id;
}
const modes=["solo","parallel","serial","compare"] as const;
const contract=(mode:typeof modes[number],review:Contract["review"]=mode==="solo"?"self":"independent"):Contract=>{
  const c=comparison(members,reviewer,{process:mode,domain:"audit"});
  const duties=mode==="solo"?c.duties.filter(d=>d.member===primary):c.duties;
  return {...c,mode,review,duties};
};
async function candidate(contracts:Contract[]) {
  return call("team_propose",{scope:{kind:"room",id:roomId},topic:"Audit",
    grants:[await grant("Validate handoffs against current evidence.")],policy:{members,contracts}});
}
const assess=async (v:any,contracts:Contract[])=>{
  const cases:string[]=[];
  for(const c of contracts)cases.push(await grant(JSON.stringify({members,objective:"case "+(++n),
    facts:c.when,expectedPlan:{mode:c.mode,review:c.review,primary:c.primary},protected:false})));
  for(const label of ["outside","unrelated"]) cases.push(await grant(JSON.stringify({members,objective:label,
    facts:{process:"other"},expectedPlan:{mode:"compare",review:"independent",primary:null},protected:true})));
  await call("team_evaluate",{version:v.id,hash:v.hash,grants:cases});
  for (const _ of cases) { rt.modules.lastForeground = 0; await rt.modules.tick(); }
  expect((await call("team_report",{version:v.id})).status).toBe("passed");
};
async function publish(contracts:Contract[]){
  const v=await candidate(contracts);
  await assess(v,contracts);
  const next=(await call("learning_overview")).versions[0];
  return call("asset_decide",{version:v.id,assetId:v.assetId,hash:v.hash,
    expectedRevision:next.revision,action:"adopt",reason:"Independently checked constraints"});
}
const request=(v:any,c:Contract)=>({version:v.id,objective:"Calculate the remaining balance.",facts:c.when,autoDispatch:true});
async function submit(workId:string,actor:string,text:string) {
  const w=await get(workId,actor);
  const step=w.steps.find((s:any)=>s.submission?.next==="keelbay_work_submit");
  expect(step.submission.next).toBe("keelbay_work_submit");
  return call("work_submit",{...step.submission.arguments,
    ...(step.requireInputReview?{changeRequests:[]}:{}),
    ...(actor===reviewer?{usedResources:step.resources.map((s:any)=>s.version)}:{}),
    items:[{name:step.produces[0],text}]},actor);
}

beforeEach(async ()=>{
  home=mkdtempSync(join(tmpdir(),"keelbay-contract-"));vi.stubEnv("KEELBAY_HOME",home);
  rt=createRuntime({native:()=>[]});await seedDemoRoom(rt);rt.persist();n=0;
  await call("learning_configure",{enabled:["team"],dailySteps:50,paused:false,idleSeconds:1,expectedRevision:0});
});
afterEach(()=>{close();vi.unstubAllEnvs();rmSync(home,{force:true,recursive:true});});

it.each(["solo","parallel","serial"] as const)("executes the frozen %s graph with no Individual or Memory dependency",async mode=>{
  const contracts=modes.map(m=>contract(m));
  const c=contracts.find(r=>r.mode===mode)!;
  const v=await publish(contracts);
  const input=request(v,c);
  const plan=await call("team_preview",input);
  expect(plan.mode).toBe(mode);
  expect(rt.bus.deliveries.length).toBe(0);
  const command={...input,preview:plan.preview,idempotencyKey:"launch"};
  await expect(call("team_start",{...command,facts:{}})).rejects.toThrow("preview_changed");
  const {workId}=await call("team_start",command);
  expect(rt.bus.deliveries.length).toBe(mode==="parallel"?2:1);
  const first=await get(workId,primary);
  expect(first.steps.filter((s:any)=>s.attempt)).toHaveLength(1);
  expect(first.steps[0].resources).toBeUndefined();
  expect(first.steps[0].title).toContain(c.duties.find(d=>d.member===primary)!.responsibility);
  expect(first.steps[0].title).toContain(c.handoff);
  expect(first.steps[0].title).not.toContain(c.duties.find(d=>d.member===peer)?.responsibility ?? "unassigned");
  await submit(workId,primary,"base 100");
  if(mode!=="solo"){
    close();rt=createRuntime({hydrate:true,native:()=>[]});await rt.modules.tick();
    const inputs=(await get(workId,peer)).steps[0].attempt.inputs;
    expect(inputs.map((i:any)=>i.text)).toEqual(mode==="serial"?["base 100"]:[]);
    await submit(workId,peer,"fee 10");
    const draft=(await get(workId,primary)).steps.find((s:any)=>s.id==="assemble");
    expect(new Set(draft.attempt.inputs.map((i:any)=>i.text))).toEqual(new Set(["base 100","fee 10"]));
    expect((await get(workId)).steps.find((s:any)=>s.id==="review").current).toBeUndefined();
    await submit(workId,primary,"100 - 10 = 90");
    const review=(await get(workId,reviewer)).steps[0];
    expect(review.reviewMode).toBe("independent");
    expect(new Set(review.attempt.inputs.map((i:any)=>i.text))).toEqual(new Set(["base 100","fee 10","100 - 10 = 90"]));
    expect(JSON.parse(review.resources[0].content).refuse).toBe(c.refuse);
    await expect(call("work_submit",{...review.submission.arguments,items:[{name:"answer",text:"90"}]},reviewer))
      .rejects.toThrow("input_review_required");
    await submit(workId,reviewer,"90");
  }
  const current=await get(workId);
  expect(current.steps.every((s:any)=>s.status==="delivered")).toBe(true);
  await call("work_accept",{workId,expectedRevision:current.revision,selection:current.selection,note:"Verified"});
  expect((await get(workId)).accepted).toBeTruthy();
  await call("context_revoke",{grantId:v.grants[0]});
  expect((await get(workId)).accepted).toBeUndefined();
  expect((await call("learning_overview")).externalCalls).toBe(0);
});

it("checks visibility and the exact input subset for each participant before handing out originals",async()=>{
  const c=contract("parallel");
  c.duties=c.duties.map(d=>({...d, originals:d.member===primary?[0]:d.member===peer?[1]:[0,1]}));
  const v=await publish([c]);
  const first=await source("ledger 100"),second=await source("fee 10");
  const input={...request(v,c),inputs:[first,second]};
  await expect(call("team_preview",{...input,facts:{}})).rejects.toThrow("explicit_assignment_required");
  const {preview,materials}=await call("team_preview",input);
  expect(materials.map((m:any)=>m.readers)).toEqual([[primary,reviewer],[peer,reviewer]]);
  await expect(call("team_preview",{...input,inputs:[first]})).rejects.toThrow("missing_required_original");
  await expect(call("team_start",{...input,inputs:[second,first],preview,idempotencyKey:"bad"})).rejects.toThrow("preview_changed");
  const {workId}=await call("team_start",{...input,preview,idempotencyKey:"good"});
  const left=(await get(workId,primary)).steps[0];
  expect(left.attempt.inputs.map((i:any)=>i.text)).toEqual(["ledger 100"]);
  const other=(await get(workId,peer)).steps[0].attempt.inputs[0];
  expect(other.text).toBe("fee 10");
  await expect(call("work_open",{workId,attemptId:left.current,ref:other.ref},primary)).rejects.toThrow("unavailable");
  await rt.bus.reviseMessage({messageId:first.messageId,actorId:"user",text:"correction"});
  await expect(call("work_submit",{...left.submission.arguments,items:[{name:"contribution",text:"stale"}]},primary)).rejects.toThrow();
});

it("never adopts uncovered planning modes or dispatches without a required tool or sealed draft",async()=>{
  const blind=contract("compare","blind"), solo=contract("solo");
  solo.duties[0]!.tools.push("keelbay_tool_not_granted");
  const v=await candidate([blind,solo]);
  await expect(assess(v,[solo])).rejects.toThrow("untested_contract");
  await assess(v,[blind,solo]);
  await call("asset_decide",{version:v.id,assetId:v.assetId,hash:v.hash,
    expectedRevision:v.revision,action:"adopt",reason:"Read controls"});
  await expect(call("team_preview",request(v,solo))).rejects.toThrow("capability_unavailable");
  await expect(call("team_preview",request(v,blind))).rejects.toThrow("blind_isolation_unproven");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("rejects a shadowed condition and an actual ambiguous request without losing valid single matches",async()=>{
  const a=contract("parallel"),b=contract("solo");
  b.when={...a.when,plan:"small"};
  await expect(candidate([a,b])).rejects.toThrow("ambiguous_team_rule");
  b.when={plan:"small"};
  const v=await publish([a,b]);
  await expect(call("team_preview",{...request(v,a),facts:{...a.when,...b.when}})).rejects.toThrow("ambiguous_team_rule");
  expect((await call("team_preview",request(v,b))).mode).toBe("solo");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it("checks the owner's blind seal at preview and consumes it exactly once at graph creation",async()=>{
  const c=contract("compare","blind");
  const v=await publish([c]);
  const args=request(v,c);
  const auth={grantId:await grant(args.objective),idempotencyKey:"one-seal"};
  const neon=routes.blind_draft[0]!;
  await call("learning_configure",{enabled:["team"],dailySteps:50,paused:false,idleSeconds:1,expectedRevision:1,
    models:{bindings:{blind_draft:neon},dailyCalls:3,perRoot:2,timeoutSeconds:30}});
  await expect(call("team_preview",{...args,blindDraftId:"forged"})).rejects.toThrow("blind_isolation_unproven");
  vi.mocked(runIsolated).mockImplementationOnce(async ({authorize})=>{
    authorize("audit");
    return {...neon, session:"first-draft",text:"More records needed",usage:{input:23,output:11}};
  });
  const {preview}=await call("blind_preview",auth);
  const job=await call("blind_seal",{...auth,preview});
  const input={...args,blindDraftId:job.id};
  await expect(call("team_preview",input)).rejects.toThrow("blind_isolation_unproven");
  rt.modules.lastForeground=0;await rt.modules.tick();await setImmediate();
  const plan=await call("team_preview",input);
  const command={...input,preview:plan.preview,idempotencyKey:"launch"};
  const {workId}=await call("team_start",command);
  expect((await call("team_start",command)).workId).toBe(workId);
  close();rt=createRuntime({hydrate:true,native:()=>[]});
  await expect(call("team_preview",input)).rejects.toThrow("blind_isolation_unproven");
  await expect(call("team_start",{...command,idempotencyKey:"reuse"})).rejects.toThrow("blind_isolation_unproven");
  expect(rt.bus.deliveries.filter(d=>d.recipientSessionId===primary)).toHaveLength(1);
});

it("uses an explicit method only with current planning rights and never logs owner preview as worker consumption",async()=>{
  await call("learning_configure",{enabled:["memory","team"],dailySteps:50,paused:false,idleSeconds:1,expectedRevision:1});
  const scope={kind:"room",id:roomId};
  const g=await grant("Independent review must reconcile each contribution against its ledger.");
  const method=await call("memory_propose",{scope,topic:"Planning",grants:[g],kind:"method",
    content:"Reconcile before acceptance.",requires:{roles:["coordinator","worker"],tools:["keelbay_plan_set"],evidence:[]}});
  const decide=(v:any)=>call("asset_decide",{version:v.id,hash:v.hash,assetId:v.assetId,
    expectedRevision:v.revision,action:"adopt",reason:"Checked method and assignments"});
  await decide(method);
  const c=contract("parallel");
  const team=await call("team_propose",{scope,topic:"Audit",grants:[g],parents:[method.id],policy:{members,contracts:[c]}});
  await assess(team,[c]);
  await decide(team);
  const input=request(team,c);
  await expect(call("team_preview",input)).rejects.toThrow("planning_scope_required");
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId,sessionId:reviewer,delegate:true,auto:true,accept:false});
  const p=await call("team_preview",input);
  expect(p.methods).toMatchObject([{version:method.id,hash:method.hash,content:method.content}]);
  expect((await call("learning_overview")).supplies).toEqual([]);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId,sessionId:reviewer,delegate:false,auto:false,accept:false});
  await expect(call("team_start",{...input,preview:p.preview,idempotencyKey:"late"})).rejects.toThrow("planning_scope_required");
  expect(rt.bus.deliveries).toHaveLength(0);
});

it.each(["tie","win","protection"])("distinguishes an operational transfer from the strongest local plan · %s",async outcome=>{
  const tie=outcome==="tie", guardOnly=outcome==="protection";
  const src=await publish([contract("parallel")]);
  const dest=[peer,reviewer];
  const base=comparison(dest,primary);
  const plan={...base,mode:"parallel",when:{domain:"audit",process:"parallel"}};
  const local={...plan,when:{package:"split"}};
  const other={...plan,when:{system:"beta"}};
  const version=(v:any)=>({assetId:v.assetId,hash:v.hash,version:v.id,expectedRevision:v.revision});
  const sample=(objective:string,process:string,format:string,system:string,protect=false)=>grant(JSON.stringify({
    members:dest,objective,facts:{process,domain:"audit",package:format,system},
    expectedPlan:{mode:process==="parallel"?"parallel":"compare",review:"independent",
      primary:process==="parallel"?reviewer:null},protected:protect,
  }),primary);
  const grants=[await sample("Local one","parallel","split","beta"),
    await sample("Local two","parallel","split","beta"),await sample("Local three","other","joint","alpha")];
  const params={topic:src.topic,scope:src.scope,grants,transferFrom:version(src),
    policy:{members:dest,contracts:[plan],alternatives:[[local],[other]]}};
  await expect(call("team_propose",{...params,policy:{...params.policy,alternatives:[[plan]]}}))
    .rejects.toThrow("duplicate_local_policy");
  const v=await call("team_propose",params);
  expect(v.localMatches).toBe(3);
  const held=[await sample("Unseen target one","parallel","joint","beta"),
    await sample("Unseen target two","parallel","joint",tie?"beta":"alpha",guardOnly),
    await sample("Preserve local comparison","other","joint","alpha",true)];
  await call("team_evaluate",{version:v.id,hash:v.hash,grants:held});
  for (const _ of held) { rt.modules.lastForeground = 0; await rt.modules.tick(); }
  const report=await call("team_report",{version:v.id});
  expect(report).toMatchObject({status:tie||guardOnly?"failed":"passed",summary:{candidate:3,baseline:1},
    alternativeComparison:{rules:2,strongest:tie?3:2,tied:tie?1:0,ahead:0}});
  const accept=()=>call("asset_decide",{...version(v),action:"adopt",reason:"Compared both controls"});
  if(tie||guardOnly){
    if(guardOnly)expect(report.alternativeComparison.unseen).toEqual({cases:1,candidate:1,strongest:1});
    expect(report.reason).toBe("transfer_not_distinguished");
    await expect(accept()).rejects.toThrow("unqualified_candidate");
    expect((await call("team_preview",request(src,contract("parallel")))).mode).toBe("parallel");
  }else{
    expect((await accept()).active).toBe(true);
    close();rt=createRuntime({native:()=>[],hydrate:true});
    const transferred=request(v,{...plan,mode:"parallel"});
    expect((await call("team_preview",transferred)).steps.map((s:any)=>s.assignee))
      .toEqual([reviewer,peer,reviewer,primary]);
    await call("context_revoke",{grantId:src.grants[0]});
    await expect(call("team_preview",transferred)).rejects.toThrow("team_unavailable");
  }
});

it("keeps the capability preflight identical to the live catalog through grants and module changes",async()=>{
  const names=["keelbay_work_get","keelbay_work_open","keelbay_memory_search","keelbay_team_preview"];
  for(const enabled of [["team"],["team","memory"],[],["individual","memory"]]){
    const {policy}=await call("learning_overview");
    await call("learning_configure",{enabled,expectedRevision:policy.revision,dailySteps:0,idleSeconds:1,paused:false});
    for(const actor of [primary,reviewer,"user"]){
      for(const allowed of [undefined,names,[]]){
        const actual=rt.modules.catalog(actor,allowed,"agent",undefined,"work");
        expect(rt.modules.toolNames(actor,allowed)).toEqual(actual.tools.map(t=>t.name));
      }
    }
  }
});
