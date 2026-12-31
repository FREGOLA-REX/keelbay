import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { assignee, roomId } from "../audit/assignment.mjs";
import { digest } from "../engineering/check.mjs";

export const arms=["native","off","memory","manual","curator"];
export const tools=["keelbay_work_get","keelbay_work_open","keelbay_work_submit","keelbay_read"];
export const pin=v=>({assetId:v.assetId,version:v.id,hash:v.hash,expectedRevision:v.revision});
const scope={kind:"room",id:roomId};
export const memory="For Keelbay audit work, preserve the source's full identifiers and distinguish a duplicated notification from a separate event. Report unresolved evidence without substituting a near match. Keep calculations and checks in basis, separate from the requested result.";
export const manual={
  kind:"playbook",applies:"Structured audits, release metrics, and predictions of deterministic reports.",
  excludes:"Creative tasks and open-ended opinions.",
  instructions:"Read the exact contract and each input. Pin key, multiplicity, filters, exception precedence and final field order. Match by full keys across sources. For a code trace follow the actual loop order and branches. Keep an inclusion ledger before calculating. Verify against an independent pass.",
  rules:[
    {id:"membership",principle:"Build the selected set from every source row. Verify both missing IDs and false positives against an independent complement.",
      except:"An event is counted each time unless the contract says to deduplicate. Respect case, strict inequalities, and the precise grouping key.",
      verify:"Cross-check totals against selected and rejected counts. Check ties and the last rows. If a table projection helps, check its rows against the source.",
      stop:"If evidence is missing or contradictory, apply the contract's stop rule and give the specific blocker."},
    {id:"rollup",principle:"Trace order, arithmetic, and rounding at the specified level. Reconcile grouped totals to an independent grand total.",
      except:"Do not substitute global order for first appearance, or sort by a different field when dispatching.",
      verify:"Recompute the extreme and tie breaks. Check requested fields, sign, spelling and separators. Cite the decisive evidence separately.",
      stop:"Do not publish an unverified partial aggregate."},
  ],
};
// The candidate is fixed before its replay result, including its limits.
// A failed release can only be observed as a one-off laboratory exposure.
export const candidate={
  key:"eb5529b75fa4210164c185d900a19646f7d389531bc86ede3d8f154bdeeaa5e4",
  version:"444547cc-2064-4033-9acf-875e05d285e9",hash:"2d4f8904f423d990841767b7e0347c7d55446df5bf80724f68c3319c4ded20bb",
};
export const hash=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
export function restore(home,snapshot) {
  const {base,dbHash}=snapshot;
  assert.equal(dirname(realpathSync(base)),realpathSync(tmpdir()));
  assert.match(basename(base),/^keelbay-real-study-\w+$/);
  assert.ok(!existsSync(join(base,"keelbay.db-wal")));
  assert.equal(hash(join(base,"keelbay.db")),dbHash);
  copyFileSync(join(base,"keelbay.db"),join(home,"keelbay.db"));
  assert.equal(hash(join(home,"keelbay.db")),dbHash);
  cpSync(join(base,"artifacts"),join(home,"artifacts"),{recursive:true,force:false,errorOnExist:true});
}
export async function grant(rt,call,text,recipient=assignee,room=roomId,projectId) {
  return (await sharedGrants(rt,call,text,[recipient],room,projectId))[0];
}
export async function sharedGrants(rt,call,text,recipients,room=roomId,projectId) {
  const {message}=await rt.bus.send({conversationId:room,senderId:"user",source:"user",text,
    target:{kind:"participant",id:"user"},idempotencyKey:randomUUID()});
  const item=(await call("search",{roomId:room,query:""})).matches.find(r=>r.messageId===message.id);
  const grants=[];
  for (const recipient of recipients) {
    const selection={source:room,recipient,...(projectId?{projectId}:{}),refs:[item.ref],objective:"Independent release audit",allowLearning:true};
    const {preview}=await call("context_preview",selection);
    grants.push((await call("context_grant",{selection,preview,idempotencyKey:randomUUID()})).id);
  }
  return grants;
}
export async function setup(rt,call,row,p,source=candidate) {
  const arm=row.arm, r=rt.modules.service("learning");
  const state=await call("learning_overview");
  row.previousUnresolved=state.unresolved;
  if(!row.control)assert.equal(state.unresolved,0);
  row.previousCalls=state.externalCalls;
  row.previousSupplies=state.supplies.length;
  if(arm==="off"){
    assert.deepEqual(state.policy.enabled,[]);
    return {versions:[]};
  }
  const remembered=arm==="memory";
  await call("learning_configure",{expectedRevision:state.policy.revision,enabled:[remembered?"memory":"individual"],
    paused:false,dailySteps:0,idleSeconds:1,models:arm==="curator"?{
      perRoot:1,dailyCalls:0,timeoutSeconds:240,bindings:{replay_execution:row.route},
    }:null});
  if(arm!=="curator"){
    const support=await grant(rt,call,remembered?memory:JSON.stringify(manual));
    const data={scope,topic:"Keelbay audit",grants:[support]};
    const v=remembered ? await call("memory_propose",{...data,kind:"decision",content:memory}) :
      await call("individual_propose",{...data,method:manual});
    row.asset=await call("asset_decide",{...pin(v),action:"adopt",reason:"Isolated benchmark control"});
    assert.ok(row.asset.active);
    return {versions:[v.id]};
  }
  const record=await call("curator_record",{key:source.key});
  const v=record.version;
  assert.equal(v.id,source.version);
  assert.equal(v.hash,source.hash);
  assert.deepEqual(v.scope,scope);
  assert.equal(record.review.result.decision,"pass");
  assert.ok(v.supported&&v.readers.length===1&&v.readers[0].id===assignee);
  assert.deepEqual(record.proposal.method,JSON.parse(v.content));
  row.asset=v;
  if(v.active){
    assert.ok(v.qualified&&v.status==="current");
    return {versions:[v.id]};
  }
  assert.equal(v.status,"candidate");
  const request=JSON.stringify({objective:p.task,files:p.files.map(f=>[f.ref,digest(f.text)])});
  const binding=await grant(rt,call,request);
  const input={...pin(v),grant:binding};
  const preview=await call("practice_try_preview",input);
  const authorized=JSON.parse(preview.prompt.split("\n").at(-1));
  assert.equal(authorized.task,request);
  assert.deepEqual(authorized.method,record.proposal.method);
  assert.deepEqual(preview.route,row.route);
  const guard=()=>{
    const current=r.pinned(input);
    assert.ok(current&&r.status(current)==="candidate"&&r.supported(current)&&r.curator.research.reviewed(current));
    const s=r.source(binding);
    assert.ok(s.source===roomId&&s.actor===assignee&&s.epoch===v.readers[0].epoch&&s.record.text===request);
  };
  guard();
  row.shadow={binding,request,preview:preview.preview,content:digest(authorized.method),installed:false};
  // No change to the registry, dispatch, memory, release evidence or other
  // assignments. The one experimental session has access only to this Work.
  return {versions:[],guard,extra:"One optional practice for this isolated task only. Apply within scope. This is not a registered resource and grants no permissions.\n"+v.content};
}
