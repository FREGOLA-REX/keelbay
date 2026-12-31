import { randomUUID, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { runBrowser, captureFrame, zh } from "../web-fixture.mjs";
import { routes } from "./work-session.mjs";

await runBrowser(async({page,ui,tool,runtime,dir})=>{
  const roomId="room_dev",readers=["s_builder","s_lead","s_reviewer"];
  const overview=()=>tool("learning_overview");
  const grant=async(text,targets=readers)=>{
    const {message}=await runtime.bus.send({conversationId:roomId,senderId:"user",source:"user",text,
      target:{kind:"participant",id:"user"},idempotencyKey:randomUUID()});
    const ref=(await tool("search",{roomId,query:""})).matches.find(e=>e.messageId===message.id).ref;
    const rows=[];
    for(const recipient of targets){
      const selection={source:roomId,refs:[ref],recipient,allowLearning:true,objective:"Invoice correction"};
      const {preview}=await tool("context_preview",selection);
      rows.push((await tool("context_grant",{selection,preview,idempotencyKey:randomUUID()})).id);
    }
    return rows;
  };
  await tool("learning_configure",{enabled:["individual"],idleSeconds:1,dailySteps:70,paused:false,expectedRevision:0,
    models:{dailyCalls:55,perRoot:12,timeoutSeconds:60,bindings:{learning_evaluator:routes.neon,
      learning_study:routes.sol,review:routes.neon,replay_execution:routes.terra,replay_judge:routes.neon}}});
  const skill={kind:"skill",instructions:"Confirm scale.",applies:"invoice",excludes:"other",
    references:[{title:"Receipt",body:"Check units"}],
    rules:[{id:"units",principle:"Read header",except:"Unsigned",verify:"Check sign-off",stop:"Missing units"}]};
  const candidate=await tool("individual_propose",{method:skill,grants:await grant("Reconcile signed invoice amounts."),
    topic:"invoice",scope:{kind:"room",id:roomId}});
  const pin=v=>({assetId:v.assetId,version:v.id,hash:v.hash,expectedRevision:v.revision});
  const base=await tool("asset_decide",{...pin(candidate),action:"adopt",reason:"Baseline"});
  const scheduler=runtime.modules.service("learning").runtime;
  const feedback=["Scale fen only.","Keep yuan unchanged."];
  const tasks=["invoice · 1200 fen","invoice · 12 yuan"];
  const events=[];
  scheduler.execute=async({route,prompt,authorize})=>{
    assert.doesNotMatch(prompt,/sealed-case/);
    authorize("controlled");
    const {records}=JSON.parse(prompt.split("\n").at(-1));
    const phase=route.model===routes.sol.model?"research":"assessment";
    const first={ref:"S4",phase:"attempt-1/output/result",quote:"120 yuan"};
    let answer={cause:"practice",hard:3,align:1,eff:0,proc:1,mechanism:"incorrect scale",
      first,counterevidence:[],finding:"Scale mismatch"};
    if(phase==="research"){
      assert.ok(records.every(r=>r.phase==="shared-feedback"));
      assert.doesNotMatch(prompt,/private-submission/);
      answer={outcome:"propose",title:"invoice",change:"package",
        method:{...skill,instructions:records.map(r=>r.text).join(" ")},
        why:"Protect original units",predicts:"One scale change at most",boundary:"Signed receipts only",
        alternatives:["Always converting","Never converting"].map((explanation,i)=>{
          const {phase,ref,text}=records[i%records.length];
          return {explanation,test:"Read invoice label",support:{phase,ref,quote:text}};
        })};
    }
    events.push({phase,prompt});
    return {...route,text:JSON.stringify(answer),turn:randomUUID(),session:randomUUID(),usage:{input:42,output:12}};
  };
  const keys=[],permits=[];
  for(let i=0;i<2;i++){
    const assignee=readers[i];
    const {workId,attemptId}=await tool("work_start",{roomId,assignee,requiredItems:["result"],objective:tasks[i],
      effect:"local",idempotencyKey:randomUUID()});
    const worker=(name,params)=>runtime.modules.call(assignee,"keelbay_"+name,params);
    const s=(await worker("work_get",{workId})).steps[0];
    await worker("work_submit",{...s.submission.arguments,usedResources:[base.id],items:[{name:"result",text:"private-submission 120 yuan"}]});
    const grants=await grant(feedback[i]);
    permits.push(grants);
    const intent={operation:"assess",trigger:"feedback",workId,attemptId,grants:[grants[i]]};
    const {preview,key}=await tool("curator_preview",{intent});
    const job=await tool("curator_run",{intent,preview});
    runtime.modules.lastForeground=0;await runtime.modules.tick();
    await page.waitForTimeout(60);
    assert.equal(scheduler.job(job.id).state,"finished");
    keys.push(key);
  }
  const reserve=async(split)=>{
    const cases=[];
    for(const [i,actor] of readers.entries()){
      for(const partition of ["source","unseen","protection"]){
        const permit=(await grant("keelbay.replay/1 "+randomBytes(16).toString("hex"),[actor]))[0];
        const source=partition==="source",index=split?0:i%2;
        const family=source?"invoice"+index:partition+i+split;
        cases.push({partition,grant:permit,sample:{task:source?tasks[index]:"sealed-case "+family,expected:"12",family}});
      }
    }
    return (await tool("replay_reserve",{cases})).id;
  };
  const sets=[await reserve(false),await reserve(true)];
  const click=async l=>{await l.click();const c=page.locator("#confirmDialog[open] #confirmSubmit"),b=ui.locator("#contextBody:not([inert])");await Promise.race([b.waitFor(),c.waitFor({state:"visible"})]);if(await c.isVisible().catch(()=>false)){await c.click();await b.waitFor();}};
  const refresh=()=>click(ui.locator("[data-learning=refresh]"));
  const open=async()=>{
    await page.reload();await page.click("#openContext");await click(ui.locator("[data-tab=learning]"));
  };
  await open();
  for(const [i,key] of keys.entries()){
    const job=ui.locator('[data-model=record][value="'+key+'"]');
    await job.locator('xpath=ancestor::details[1]/summary').click();
    await click(job);
    const form=ui.locator("[data-request]");
    await form.locator('xpath=parent::details/summary').press("Enter");
    await form.locator('[name=due]').fill("2020-01-01T12:00");
    for(const id of permits[i])await form.locator('input[value="'+id+'"]').check();
    await click(form.locator("[data-model=shared-request]"));
  }
  const card=id=>ui.locator('[data-version="'+id+'"]');
  await click(card(base.id).locator("[data-model=shared-queue]"));
  const form=ui.locator("[data-package]");
  assert.equal(await form.locator("[name=request]:checked").count(),2);
  for(const item of feedback)assert.ok((await form.innerText()).includes(item));
  await form.locator("[name=set]").fill(sets[0]);
  await click(form.locator("[data-model=consolidate]"));
  const waitFor=async n=>{
    for(let i=0;i<60;i++){
      const values=(await overview()).versions.filter(v=>v.study);
      if(values.length===n){await refresh();return values;}
      await page.waitForTimeout(150);
    }
    throw Error("Missing shared proposal");
  };
  const [v]=await waitFor(1);
  assert.equal(v.qualified,false);
  await open();
  await click(card(v.id).locator("[data-model=record]"));
  const part=card(v.id).locator("[data-package]");
  await part.locator("xpath=parent::details/summary").click();
  await page.setViewportSize({width:375,height:812});
  await part.locator("label").filter({hasText:feedback[1]}).locator("[name=request]").uncheck();
  await part.locator("[name=set]").fill(sets[1]);
  await captureFrame(page,dir+"split.png");
  await click(part.locator("[data-model=consolidate]"));
  const next=await waitFor(2);
  assert.ok(next.every(x=>x.status==="candidate"&&!x.qualified));
  assert.equal(events.length,4);
  assert.equal(events.at(-1).prompt.includes(feedback[1]),false);
  assert.equal((await overview()).versions.find(a=>a.id===base.id).active,true);
  await tool("context_revoke",{grantId:permits[0][2]});await refresh();
  assert.ok((await overview()).versions.filter(v=>v.study).every(v=>!v.supported && !v.content));
  assert.ok((await ui.evaluate(el=>el.scrollWidth-el.clientWidth))<=1);
  // A bundled decision must be restorable as one unit, across reload.
  const grants=await grant("Review each additional method before enabling.");
  const editions=[];
  for(const topic of ["balance","credit","posting"]){
    editions.push(await tool("individual_propose",{scope:{kind:"room",id:roomId},method:skill,grants,topic}));
  }
  await open();
  const primary=card(editions[0].id);
  await primary.locator("[data-bundle] summary").click();
  for(const v of editions.slice(1))await primary.locator('[data-together][value="'+v.id+'"]').check();
  await primary.locator("[name=reason]").fill("Adopt three methods together.");
  await click(primary.locator("[data-learning=adopt]"));
  const affected=async()=> (await overview()).versions.filter(v=>editions.some(e=>e.id===v.id));
  assert.ok((await affected()).every(v=>v.active&&v.atomic.length===2));
  await open();
  const reverse=card(editions[2].id);
  await reverse.locator("[name=reason]").fill("Restore original selection.");
  await click(reverse.locator("[data-learning=undo]"));
  assert.ok((await affected()).every(v=>!v.active&&v.status==="retired"));
  console.log(JSON.stringify({atomic:3,language:zh?"zh":"en",models:"controlled",readers:3,requests:2,split:1,revoked:2}));
});
