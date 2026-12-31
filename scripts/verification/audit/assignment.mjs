import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {storeArtifact} from "../../../packages/daemon/src/artifacts.ts";
export const roomId="room_dev",assignee="s_builder";
export const instructions=[
  "Complete this Work assignment using the Keelbay MCP tools. Read the actual attachments via keelbay_work_open, format text.",
  "After reading every page, refresh work_get and copy submission.arguments. Submit two named text items in order, result and basis, via keelbay_work_submit.",
  "Check the submission receipt. No other actions are authorized.",
].join("\n");

export async function publish(rt,files,room=roomId) {
  const uploads=files.map(f=>storeArtifact(rt,{content:Buffer.from(f.text),name:f.ref,mime:f.ref.endsWith(".csv")?"text/csv":"text/plain",conversationId:room}));
  const {message}=await rt.bus.send({senderId:"user",source:"user",conversationId:room,target:{kind:"participant",id:"user"},
    text:"Approved original files for this audit",artifactIds:uploads.map(a=>a.id),idempotencyKey:randomUUID()});
  const inputs=uploads.map(a=>({messageId:message.id,revision:message.revision,artifactId:a.id}));
  return inputs;
}
export async function start(rt,call,p,row,versions=[]) {
  const inputs=await publish(rt,p.files);
  const request={roomId,assignee,effect:"local",requiredItems:["result","basis"],objective:p.task,inputs};
  const preview=await call("work_preview",request);
  assert.deepEqual(preview.resources.map(r=>r.version),versions);
  row.disclosure=preview;
  const {workId,attemptId}=await call("work_start",{...request,preview:preview.preview,idempotencyKey:randomUUID()});
  Object.assign(row,{workId,attemptId});
}

export async function checkTransport(call,p,{workId,attemptId},versions=[]) {
  const step=(await call("work_get",{workId},assignee)).steps[0];
  for(const original of step.attempt.inputs){
    let body="",offset=0;
    do{
      const page=await call("work_open",{workId,attemptId,ref:original.ref,format:"text",offset},assignee);
      body+=page.text;
      offset=page.nextOffset;
    }while(offset!=null);
    assert.equal(body,p.files.find(f=>f.ref===original.file.name).text);
  }
  assert.deepEqual((step.resources??[]).map(r=>r.version),versions);
  const submit=(await call("work_get",{workId},assignee)).steps[0].submission;
  await call("work_submit",{...submit.arguments,...(versions.length?{usedResources:versions}:{}),items:[{name:"result",text:p.expected},
    {name:"basis",text:"Protocol validation "+p.eligible.join(",")}]},assignee);
}

export async function finish(call,p,row,control=false) {
  const {workId,attemptId}=row;
  const inputs=p.files;
  row.evidence=await call("work_evidence",{workId});
  const current=await call("work_get",{workId});
  const delivery=current.steps[0].attempt;
  row.items=delivery.items;
  row.consumption=delivery.consumption;
  row.covered=row.evidence.attempts[0].inputCoverage.length===inputs.length &&
    row.evidence.attempts[0].inputCoverage.every(v=>v.coverage==="complete");
  row.exact=delivery.items?.find(i=>i.name==="result")?.text===p.expected;
  row.check=!!(row.covered && row.exact && (control||row.receipt) && delivery.items?.find(i=>i.name==="basis")?.text);
  if(row.check){
    // Acceptance is scoped to the deterministic result and receipts only.
    // Quality of the explanation is audited separately.
    row.accepted=await call("work_accept",{workId,expectedRevision:current.revision,attemptIds:[attemptId],
      note:"Exact ledger result and original coverage verified.",idempotencyKey:randomUUID()});
  }
}
