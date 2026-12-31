import { afterEach,beforeEach,it,vi,expect } from "vitest";
import { randomBytes,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRuntime,seedDemoRoom,type DaemonRuntime } from "./runtime.js";
import { runIsolated } from "@keelbay/adapters";
import type { Registry } from "./modules/learning/registry.js";
import { routes } from "./modules/learning/model-roles.js";

vi.mock("@keelbay/adapters",async original=>({
  ...await original<typeof import("@keelbay/adapters")>(),runIsolated:vi.fn(),
}));
const model=vi.mocked(runIsolated);
const roomId="room_dev",scope={kind:"room",id:roomId};
const readers=["s_builder","s_lead","s_reviewer"];
const key=()=>randomUUID();
const pin=(v:any)=>({assetId:v.assetId,version:v.id,hash:v.hash,expectedRevision:v.revision});
let rt:DaemonRuntime,home:string;
const call=async(name:string,args={},actor="user"):Promise<any>=>rt.modules.call(actor,"keelbay_"+name,args);
const reg=()=>rt.modules.service<Registry>("learning")!;
const decide=(v:any,action="adopt",extra={})=>call("asset_decide",{...pin(v),action,reason:"Verified",...extra});
const current=(v:any)=>reg().describe(reg().version(v.id)!);
const grant=async(text:string,targets=readers)=>{
  const {message}=await rt.bus.send({conversationId:roomId,target:{kind:"participant",id:"user"},source:"user",
    senderId:"user",text,idempotencyKey:key()});
  const row=(await call("search",{roomId,query:""})).matches.find((m:any)=>m.messageId===message.id);
  const grants=[];
  for(const recipient of targets){
    const selection={refs:[row.ref],recipient,source:roomId,allowLearning:true,objective:"Audit invoice procedure"};
    const {preview}=await call("context_preview",selection);
    grants.push((await call("context_grant",{selection,preview,idempotencyKey:key()})).id as string);
  }
  return grants;
};
const skill={
  kind:"skill",instructions:"Report monetary values in yuan.",applies:"invoice",excludes:"other",
  references:[{title:"Units",body:"Read the header."}],
  rules:[{id:"scale",principle:"Read amount",except:"Stop if unsigned",verify:"Check the version",stop:"Bad scale"}],
};
async function execute(intent:object,output:object,role="curator"){
  const args=role==="curator"?{intent}:intent;
  const preview=await call(role+"_preview",args);
  const job=await call(role+"_run",{...args,preview:preview.preview});
  model.mockImplementationOnce(async({route,prompt,tools,authorize})=>{
    authorize("account");
    if(tools?.url && prompt.includes("availableSkills")){
      const payload=JSON.parse(prompt.split("\n").at(-1)!);
      const isProtection=String(payload.task).startsWith("protection ");
      if(!isProtection && Array.isArray(payload.availableSkills) && payload.availableSkills[0]?.ref){
        const client=new Client({name:"test-replay",version:"1.0.0"});
        await client.connect(new StreamableHTTPClientTransport(new URL(tools.url)));
        try{
          let offset:number|null=0;
          while(offset!==null){
            const res=await client.callTool({name:"keelbay_read",arguments:{ref:payload.availableSkills[0].ref,offset}});
            const body=JSON.parse((res.content as any)[0].text);
            offset=body.nextOffset;
          }
        }finally{await client.close();}
      }
    }
    return {...route,session:key(),turn:key(),text:JSON.stringify(output),usage:{input:120,output:30}};
  });
  rt.modules.lastForeground=0;await rt.modules.tick();
  for(let i=0;i<80 && reg().runtime.job(job.id)?.state==="running";i++){await new Promise(r=>setTimeout(r,5));}
  const state=reg().runtime.job(job.id);
  expect(state?.state,state?.rejection??state?.reason).toBe("finished");
  return state!.model!.key;
}
const tasks=["invoice total for 1200 fen","invoice total for 12 yuan"];
const feedback=["Convert fen to yuan only when the document uses fen.","Keep yuan unchanged for an invoice already in yuan."];
async function signal(v:any,i:number){
  const actor=readers[i]!;
  const {workId,attemptId}=await call("work_start",{roomId,assignee:actor,effect:"local",objective:tasks[i],
    requiredItems:["result"],idempotencyKey:key()});
  const step=(await call("work_get",{workId},actor)).steps[0];
  expect(step.resources.map((r:any)=>r.version)).toContain(v.id);
  await call("work_submit",{...step.submission.arguments,usedResources:[v.id],
    items:[{name:"result",text:"PRIVATE-"+i+" amount 120"}]},actor);
  const grants=await grant(feedback[i]!);
  const intent={operation:"assess",workId,attemptId,trigger:"feedback",grants:[grants[i]]};
  const disclosure=await call("curator_preview",{intent});
  expect(JSON.parse(disclosure.prompt.split("\n").at(-1)).records)
    .toContainEqual(expect.objectContaining({phase:"declared-practice",version:v.hash,text:v.content}));
  const assessment=await execute(intent,{
    hard:3,align:0,proc:2,eff:0,cause:"practice",mechanism:"unit conversion",
    first:{ref:"S4",phase:"attempt-1/output/result",quote:"amount 120"},
    finding:"PRIVATE-"+i+" converted incorrectly",counterevidence:[],
  });
  return {baseline:pin(v),grants,assessment,due:new Date(Date.now()-60000).toISOString()};
}
async function reserve(label:string,actors=readers,one=false) {
  const cases=[];
  for(const [i,actor] of actors.entries()) {
    for(const partition of ["source","unseen","protection"]){
      const [permit]=await grant("keelbay.replay/1 "+randomBytes(16).toString("hex"),[actor]);
      const source=partition==="source";
      const j=one?0:i%2;
      cases.push({partition,grant:permit,sample:{task:source?tasks[j]:partition+" hidden "+actor+" "+label,
        family:source?"invoices"+j:partition+i+label,expected:"12"}});
    }
  }
  return call("replay_reserve",{cases});
}
async function baseline(topic="invoice"){
  const grants=await grant("Check the unit in the source invoice.");
  return decide(await call("individual_propose",{scope,grants,method:skill,topic}));
}
const proposal=(cites:any[])=>({outcome:"propose",title:"invoice",change:"package",why:"Resolve both conditional cases",
  predicts:"Uses declared scale",boundary:"No currency conversion",method:{...skill,instructions:feedback.join(" ")},
  alternatives:["Missed heading","Scaling twice"].map((explanation,i)=>({
    explanation,test:"Check currency",support:cites[i%cites.length],
  }))});
function close(){rt.modules.close();rt.store.close();}
beforeEach(async()=>{
  model.mockReset();
  home=mkdtempSync(join(tmpdir(),"keelbay-shared-"));vi.stubEnv("KEELBAY_HOME",home);
  rt=createRuntime({native:()=>[]});await seedDemoRoom(rt);rt.persist();
  await call("learning_configure",{enabled:["individual"],expectedRevision:0,dailySteps:100,paused:false,idleSeconds:1,
    models:{bindings:Object.fromEntries(Object.entries(routes).map(([k,v])=>[k,v[0]])),dailyCalls:100,perRoot:14,timeoutSeconds:15}});
});
afterEach(()=>{close();vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

it.each(["low-frequency regression","qualified","withdrawn evidence","split"])(
  "consolidates only commonly authorized requests, with full per-reader checks · %s",async scenario=>{
    const base=await baseline();
    const a=await signal(base,0),b=await signal(base,1);
    await expect(call("curator_request",{...a,grants:a.grants.slice(0,2)})).rejects.toThrow("incomplete_share");
    const requestA=await call("curator_request",a);
    expect(await call("curator_request",a)).toEqual(requestA);
    const requestB=await call("curator_request",b);
    const requests=[requestA.key,requestB.key];
    close();rt=createRuntime({hydrate:true,native:()=>[]});
    const list=await call("curator_changes",pin(base));
    expect(list.requests.map((r:any)=>r.ready)).toEqual([true,true]);
    const incomplete=await reserve("absent",readers.slice(0,2));
    const consolidate={operation:"consolidate",baseline:base.id,requests,set:incomplete.id};
    await expect(call("curator_preview",{intent:consolidate})).rejects.toThrow("missing_reader_partition");
    const set=await reserve("main");
    const intent={...consolidate,set:set.id};
    const preview=await call("curator_preview",{intent});
    expect(preview.prompt).not.toMatch(/PRIVATE-|hidden|amount 120/);
    const {records}=JSON.parse(preview.prompt.split("\n").at(-1));
    expect(records.map((r:any)=>r.text).sort()).toEqual([...feedback].sort());
    const cites=records.map((r:any)=>({phase:r.phase,ref:r.ref,quote:r.text}));
    const study=await execute(intent,proposal(cites));
    const draft=await call("curator_record",{key:study});
    expect(draft.requests).toHaveLength(2);
    const v=draft.version;
    expect(v.readers.map((r:any)=>r.id).sort()).toEqual([...readers].sort());
    await expect(decide(v)).rejects.toThrow("unqualified_candidate");
    if(scenario==="split"){
      const smaller={...intent,requests:[requestA.key],splitFrom:v.id};
      await expect(call("curator_preview",{intent:smaller})).rejects.toThrow();
      const fresh=await reserve("split",readers,true);
      const next={...smaller,set:fresh.id};
      const isolated=await call("curator_preview",{intent:next});
      expect(isolated.prompt).toContain(feedback[0]);
      expect(isolated.prompt).not.toContain(feedback[1]);
      const picked=await execute(next,{...proposal([{ref:"S1",phase:"shared-feedback",quote:feedback[0]}]),
        method:{...skill,instructions:feedback[0]}});
      const split=await call("curator_record",{key:picked});
      expect(split.splitFrom).toBe(v.id);
      expect(split.version.id).not.toBe(v.id);
      expect(split.review).toBeUndefined();
      await expect(decide(split.version)).rejects.toThrow("unqualified_candidate");
      return;
    }
    await execute({operation:"review",version:v.id},{decision:"pass",reason:"Preserves exceptions",
      support:cites[0],unrelated:false,unsupported:false,permissionRisk:false});
    if(scenario==="withdrawn evidence"){
      await call("context_revoke",{grantId:b.grants[2]});
      expect(current(base).active).toBe(true);
      expect(current(v).supported).toBe(false);
      await expect(call("curator_record",{key:study})).rejects.toThrow();
      return;
    }
    const calibration=reg().curator.calibration;
    vi.spyOn(calibration,"report").mockReturnValue({...calibration.report(),qualified:true});
    const {id:ticket}=await call("replay_begin",{version:v.id,hash:v.hash,set:set.id});
    const report=()=>call("replay_report",{ticket});
    const plan=(await report()).steps;
    expect(plan.length).toBe(45);
    for(const {choice,index,step} of plan){
      const slot=set.cases[index];
      const protect=slot.partition==="protection";
      const fail=protect && scenario==="low-frequency regression" && slot.actor===readers[2];
      const delivery=choice==="candidate"?!fail:protect;
      const win=protect?"tie":choice==="forward"?"B":"A";
      const answer=choice==="forward"||choice==="reverse"?
        {winner:win,basis:"Exact scale check",quote:slot.partition==="source"?"invoice":"hidden"}:
        {result:delivery?"12":"120",basis:"Scaling applied"};
      await execute({ticket,step},answer,"replay");
    }
    expect((await report()).qualified).toBe(scenario==="qualified");
    if(scenario==="qualified"){
      expect((await decide(v)).active).toBe(true);
      expect(current(base).status).toBe("retired");
    }else{
      await expect(decide(v)).rejects.toThrow("unqualified_candidate");
      expect(current(base).active).toBe(true);
    }
  },20000);

it.each(["due","revoked","paused","budget"])("waits for the authorized cycle, then rechecks every shared request · %s",async scenario=>{
  const base=await baseline(),a=await signal(base,0);
  let now=Date.now();
  vi.spyOn(Date,"now").mockImplementation(()=>now);
  try{
    const due=new Date(now+240000).toISOString();
    const row=await call("curator_request",{...a,due});
    const set=await reserve("future",readers,true);
    if(scenario==="budget"){
      const {revision,...settings}=reg().runtime.policy;
      await call("learning_configure",{...settings,expectedRevision:revision,dailySteps:1});
    }
    const intent={operation:"consolidate",baseline:base.id,requests:[row.key],set:set.id};
    const {preview,projected,notBefore}=await call("curator_preview",{intent});
    expect(notBefore).toBe(Date.parse(due));
    expect(projected).toMatchObject({steps:90,total:92,repeats:2});
    expect(projected.coverage).toHaveLength(3);
    const job=await call("curator_run",{intent,preview});
    close();rt=createRuntime({hydrate:true,native:()=>[]});
    rt.modules.lastForeground=0;await rt.modules.tick();await setImmediate();
    expect(reg().runtime.job(job.id)?.state).toBe("queued");
    expect(model).toHaveBeenCalledTimes(1);
    if(scenario==="revoked")await call("context_revoke",{grantId:a.grants[2]});
    if(scenario==="paused"){
      const {revision,...settings}=reg().runtime.policy;
      await call("learning_configure",{...settings,expectedRevision:revision,paused:true});
    }
    model.mockImplementationOnce(async({route,authorize})=>{
      authorize("account");
      return {...route,session:key(),turn:key(),text:JSON.stringify({outcome:"abstain",why:"More observations needed."}),
        usage:{input:60,output:10}};
    });
    now+=241000;
    rt.modules.lastForeground=0;await rt.modules.tick();await setImmediate();
    expect(reg().runtime.job(job.id)?.state).toBe(scenario==="due"?"finished":scenario==="budget"?"queued":"cancelled");
    expect(model).toHaveBeenCalledTimes(scenario==="due"?2:1);
    expect(current(base).active).toBe(true);
  }finally{vi.restoreAllMocks();}
});

it("commits and reverses the complete approved version set, including after a failed partial change and restart",async()=>{
  const grants=await grant("These methods require joint release.");
  const propose=async(topic:string)=>call("individual_propose",{grants,scope,method:skill,topic});
  const a=await propose("charges"),b=await propose("reviews"),c=await propose("export");
  const together=[pin(b),pin(c)];
  await expect(decide(a,"adopt",{together:[pin(b),{...pin(c),hash:"wrong"}]})).rejects.toThrow("stale_revision");
  await expect(decide(a,"adopt",{together:[pin(b),pin(b)]})).rejects.toThrow("duplicate_asset");
  const conflicting=await call("individual_propose",{grants,scope,method:{...skill,instructions:"Conflicting"},topic:"reviews"});
  await expect(decide(a,"adopt",{together:[pin(b),pin(conflicting)]})).rejects.toThrow("conflicting_asset");
  for(const v of [a,b,c,conflicting])expect(current(v).status).toBe("candidate");
  await decide(a,"adopt",{together});
  for(const v of [a,b,c])expect(current(v)).toMatchObject({status:"current",active:true});
  close();rt=createRuntime({hydrate:true,native:()=>[]});
  await expect(decide(current(b),"withdraw")).rejects.toThrow("atomic_confirmation_required");
  await expect(decide(current(a),"undo",{together:[pin(current(c))]})).rejects.toThrow("atomic_confirmation_required");
  const joint=async(action:string)=>decide(current(c),action,{together:[pin(current(a)),pin(current(b))]});
  await joint("undo");
  for(const v of [a,b,c])expect(current(v).status).toBe("retired");
  await expect(decide(current(a),"rollback")).rejects.toThrow("atomic_confirmation_required");
  await joint("rollback");
  expect(current(b).active).toBe(true);
  await joint("withdraw");
  for(const v of [a,b,c])expect(current(v).status).toBe("withdrawn");
});
