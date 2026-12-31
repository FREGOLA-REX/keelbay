// Product Web, owner pairing, Work API, persisted SQLite, actual scheduler.
// Only native completions use fixed protocol replies to make the page
// assertions repeatable. Efficacy and provider evidence live separately.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { runBrowser, captureFrame, zh } from "../web-fixture.mjs";
import { routes } from "./work-session.mjs";

import { comparisonPolicy } from "../../packages/daemon/__tests__/fixtures/team-policy.ts";
const team=process.argv.includes("--team");
const members=["s_lead","s_reviewer"];
const layer=team?"team":"individual";
await runBrowser(async ({page,ui,tool,owner,runtime,dir})=>{
  const roomId="room_dev", reader="s_builder";
  const api=(name,args={})=>runtime.modules.call(reader,"keelbay_"+name,args);
  const overview=()=>tool("learning_overview");
  const grant=async (text,objective)=>{
    const {message}=await runtime.bus.send({conversationId:roomId,senderId:"user",source:"user",text,
      target:{kind:"participant",id:"user"},idempotencyKey:randomBytes(12).toString("hex")});
    const entry=(await tool("search",{roomId,query:""})).matches.find(e=>e.messageId===message.id);
    const selection={source:roomId,refs:[entry.ref],recipient:reader,allowLearning:true,objective};
    const {preview}=await tool("context_preview",selection);
    return (await tool("context_grant",{selection,preview,idempotencyKey:message.id})).id;
  };
  const objective="How many pallets are ready? 12 total, 2 awaiting inspection.";
  const {workId,attemptId}=await tool("work_start",{roomId,assignee:reader,effect:"local",objective,
    requiredItems:["total"],idempotencyKey:"attempt"});
  const submit=(await api("work_get",{workId})).steps[0].submission;
  await api("work_submit",{...submit.arguments,items:[{name:"total",text:"共计 12 pallets"}]});
  const correction=await grant("Do not count pallets awaiting inspection.","Read correction");
  const trial=await grant("Can I release 3 inspected items from a batch of 5?", "Try a release");
  const cases=[];
  for(const [partition,task,expected] of [["source",objective,"10"],["unseen","SEALED kits","9"],["protection","PROTECTED delta","6"]])
    cases.push({grant:await grant("keelbay.replay/1 "+randomBytes(16).toString("hex"),"Private test"),partition,
      sample:{family:partition,task,expected,...(team&&{team:{members,access:{s_builder:[],s_lead:[],s_reviewer:[]},
        facts:{schema:"v1"},expectedPlan:{mode:"compare",review:"independent",primary:members[1]}}})}});
  const first={ref:"S4",phase:"attempt-1/output/total",quote:"12 pallets"};
  const rule={id:"check",principle:"Inspect eligibility",except:"Total stock",verify:"Compare holds",stop:"Missing hold count"};
  const method=team?comparisonPolicy(members,reader):{kind:"playbook",instructions:"Exclude holds for dispatch.",applies:"Dispatch",excludes:"Inventory",rules:[rule]};
  const outputs=[
    {cause:team?"team":"practice",finding:"Included uninspected goods",mechanism:"premature inclusion",hard:3,align:0,eff:0,proc:1,first,counterevidence:[]},
    {outcome:"propose",change:"local",title:"Ready goods",why:"Check eligibility before summing.",predicts:"Exclude held goods.",
      boundary:"No changes to total stock.",method,alternatives:[
        {explanation:"Arithmetic",test:"No subtraction",support:first},
        {explanation:"Missed hold",test:"Compare release states",support:{ref:"S1",phase:"attempt-1/objective",quote:"awaiting inspection"}},
      ]},
    {decision:"pass",reason:"Limited to dispatch",support:first,unrelated:false,unsupported:false,permissionRisk:false},
    { dryRun: "Only three inspected items qualify." },
  ];
  let count=0;
  const scheduler=runtime.modules.service("learning").runtime;
  scheduler.execute=async ({route,prompt,authorize})=>{
    assert.doesNotMatch(prompt,/SEALED|PROTECTED/);
    authorize("controlled");
    const result=outputs[count++];
    assert.ok(result);
    return {...route,turn:"test-"+count,session:"test-"+count,text:JSON.stringify(result),usage:{input:50,output:45}};
  };
  const click=async locator=>{
    await locator.click();
    const confirmBtn=page.locator("#confirmDialog[open] #confirmSubmit");
    const ready=ui.locator("#contextBody:not([inert])");
    await Promise.race([ready.waitFor(), confirmBtn.waitFor({ state: "visible" })]);
    if(await confirmBtn.isVisible().catch(()=>false)) {
      await confirmBtn.click();
      await ready.waitFor();
    }
  };
  const model=name=>ui.locator('[data-model="'+name+'"]');
  const tab=async()=>{
    await page.click("#openContext");
    await click(ui.locator("[data-tab=learning]"));
  };
  const refresh=()=>click(ui.locator("[data-learning=refresh]"));
  const finish=async role=>{
    let row;
    for(let i=0;i<70;i++){
      row=(await overview()).jobs.find(j=>j.purpose===role);
      if(row && !["queued","running"].includes(row.state))break;
      await page.waitForTimeout(160);
    }
    assert.equal(row?.state,"finished",JSON.stringify(row));
    await refresh();
    return row.model.key;
  };
  await page.reload();
  await tab();
  if (!await ui.locator("[data-settings]").isVisible()) await ui.locator("[data-setup-learning]").click();
  const settings=ui.locator("[data-settings]");
  await settings.locator('[name=enabled][value='+layer+']').check();
  await settings.locator('[name=idleSeconds]').fill('1');
  await settings.locator('[data-intelligence-settings] summary').first().click();
  for(const [role,route] of Object.entries({learning_evaluator:routes.neon,learning_study:routes.sol,review:routes.neon,
      replay_execution:routes.terra,replay_judge:routes.neon}))
    await settings.locator('[name=route-'+role+']').selectOption(route.model);
  const judgeOptions = await settings.locator('[name=route-replay_judge] option').allTextContents();
  assert.equal(judgeOptions.length, 3);
  assert.ok(!judgeOptions.some(t => /terra|hydrogen|luna/i.test(t)));
  await settings.locator('[name=calls]').fill("4");
  await click(settings.locator("button.primary"));
  assert.deepEqual((await overview()).policy.enabled,[layer]);
  assert.equal(await ui.locator("[data-prepare]").count(),0);
  const research=ui.locator("[data-curator]");
  await research.locator(":scope > summary").press("Enter");
  await research.locator("details summary").first().click();
  await research.locator("[data-replay-file]").setInputFiles({name:"private.json",mimeType:"application/json",
    buffer:Buffer.from(JSON.stringify({cases}))});
  await click(model("reserve"));
  const set=await research.locator("[data-reserved]").innerText();
  assert.match(set,/^[a-f0-9]{64}$/);
  const form=research.locator("form");
  await form.locator("[name=workId]").fill(workId);
  await form.locator("[name=attemptId]").fill(attemptId);
  await form.locator('input[value="'+correction+'"]').check();
  if(team)for(const id of members)await form.locator('[name=member][value="'+id+'"]').check();
  await click(model("loss"));
  const diagnosis=await finish("learning_evaluator");
  const job=ui.locator('[data-model=record][value="'+diagnosis+'"]');
  await job.locator('xpath=ancestor::details[1]/summary').click();
  await click(job);
  await click(model("original").first());
  assert.equal(await ui.locator("mark").innerText(),"12 pallets");
  await ui.locator('[data-study] [name=set]').fill(set);
  await click(model("study"));
  const study=await finish("learning_study");
  const v=(await overview()).versions.find(v=>v.study===study);
  assert.equal(v.status,"candidate");
  const card=ui.locator('[data-version="'+v.id+'"]');
  await click(card.locator("[data-model=record]"));
  assert.equal(await card.locator("h4").count(),3);
  await click(card.locator("[data-model=review]"));
  await finish("review");
  await page.reload();
  await tab();
  await click(card.locator("[data-model=record]"));
  await page.setViewportSize({width:360,height:815});
  await card.locator("h4").nth(1).scrollIntoViewIfNeeded();
  await captureFrame(page,dir+"proposal.png");
  await click(card.locator("[data-model=replay]"));
  await card.locator("[data-model=run-replay]").waitFor();
  assert.equal(await card.locator("[data-learning=adopt]").count(),0);
  const width=await ui.evaluate(el=>el.scrollWidth-el.clientWidth);
  assert.ok(width<=1,"dialog horizontal overflow "+width);
  if (team) {
    const report=await tool("replay_report",{ticket:v.id});
    assert.equal(report.steps.filter(s=>s.stage?.id==="review").length,12);
    assert.equal(await card.locator("[data-model=try]").count(),0);
  }else{
  await click(card.locator("[data-model=try]"));
  await card.locator("[data-trial]").selectOption(trial);
  await click(card.locator("[data-model=confirm-trial]"));
  await finish("replay_execution");
  const dry=model("trial-result");
  await dry.locator("xpath=ancestor::details[1]/summary").click();
  await click(dry);
  assert.match(await ui.innerText(),/Only three inspected/);
  }
  const after=await overview();
  const edition=after.versions.find(value=>value.id===v.id);
  assert.equal(edition.status,"candidate");
  assert.equal(edition.qualified,false);
  assert.equal(after.supplies.length,0);
  const {steps}=await tool("replay_report",{ticket:v.id});
  assert.ok(steps.every(s=>!s.reading));
  if(!team){
  await tool("context_revoke",{grantId:trial});
  const last=after.jobs.find(j=>j.purpose==="replay_execution");
  await assert.rejects(tool("practice_try_result",{jobId:last.id}));
  }
  await tool("context_revoke",{grantId:correction});
  await refresh();
  assert.equal(await card.locator("[data-model=record]").count(),0);
  assert.doesNotMatch(await card.innerText(),/Ready goods|Check eligibility/);
  assert.equal(count,team?3:4);
  console.log(JSON.stringify({layer,language:zh?"zh":"en",models:"controlled",count,read:"12 pallets",width,
    step:["settings","private cases","assessment","citation","research","review","reload","replay",team?"team roles":"trial","revoke"]}));
});
