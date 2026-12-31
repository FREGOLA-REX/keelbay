// Keep raw prompts and replies outside the repository. The scheduler
// authorizes, sends and commits results. The observer never supplies a vote.
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {copyFileSync,cpSync,existsSync,realpathSync,readFileSync,mkdtempSync} from "node:fs";
import {basename,dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {createRuntime} from "../../packages/daemon/src/runtime.ts";
import {hash} from "./matrix/conditions.mjs";
import {digest} from "./engineering/check.mjs";
import {routes} from "./work-session.mjs";

export function closedCopy(base,prefix,dbHash){
  base=realpathSync(base);
  assert.equal(dirname(base),realpathSync(tmpdir()));
  assert.match(basename(base),/^keelbay-(calibration|shared-input|shared-study)-\w+$/);
  assert.ok(!existsSync(join(base,"keelbay.db-wal")));
  const db=join(base,"keelbay.db");
  assert.equal(hash(db),dbHash);
  const home=process.env.KEELBAY_HOME=mkdtempSync(join(tmpdir(),prefix));
  copyFileSync(db,join(home,"keelbay.db"));
  assert.equal(hash(join(home,"keelbay.db")),dbHash);
  if(existsSync(join(base,"artifacts")))cpSync(join(base,"artifacts"),join(home,"artifacts"),{recursive:true});
  return home;
}
export function calibrated(log){
  const runs=readFileSync(log,"utf8").trim().split("\n").map(JSON.parse);
  const {report,home}=runs.at(-1);
  assert.ok(report.qualified&&report.independent&&report.complete>=10);
  assert.equal(report.manifest,readFileSync(join(home,"manifest"),"utf8"));
  const sessions=new Set();
  for(const row of runs.filter(r=>r.receipt)){
    assert.ok(!sessions.has(row.receipt.session)&&row.receipt.usage);
    sessions.add(row.receipt.session);
  }
  return {
    base: home,
    manifest: report.manifest,
    dbHash: hash(join(home, "keelbay.db")),
    report,
    crossFamilyVerified: report.scope === "cross_family" && report.crossFamilyVerified === true,
  };
}
export const bindings={learning_evaluator:routes.neon,learning_study:routes.sol,review:routes.neon,
  replay_execution:routes.terra,replay_judge:routes.neon};
export const geminiBindings={learning_evaluator:routes.neon,learning_study:routes.neon,review:routes.neon,
  replay_execution:routes.helium,replay_judge:routes.neon,adoption_reflection:routes.neon};
export function session({log,hydrate=true,observer,plugins}){
  const rt=createRuntime({native:()=>[],hydrate,plugins});
  const call=async(name,input={},actor="user")=>rt.modules.call(actor,"keelbay_"+name,input);
  const scheduler=rt.modules.service("learning").runtime;
  const execute=scheduler.execute;
  let action;
  scheduler.execute=async input=>{
    observer?.(input,action);
    log({action,route:input.route,prompt:input.prompt});
    const receipt=await execute(input);
    log({action,answer:receipt.text,hash:digest(receipt.text)});
    return receipt;
  };
  async function configure(budget,enabled=["individual"],models=bindings,perRoot=64){
    const current=await call("learning_overview");
    assert.equal(current.unresolved,0);
    await call("learning_configure",{expectedRevision:scheduler.policy.revision,enabled,paused:false,
      idleSeconds:1,replayRepeats:2,dailySteps:current.spent+budget,models:{bindings:models,
        dailyCalls:current.spent+budget,perRoot,timeoutSeconds:360}});
  }
  async function run(kind,input){
    action={kind,input};
    const preview=await call(kind+"_preview",input);
    const job=await call(kind+"_run",{...input,preview:preview.preview});
    const until=Date.now()+420000;
    let state;
    do{
      await sleep(200);await rt.modules.tick();
      state=scheduler.job(job.id);
    }while(["queued","running"].includes(state.state)&&Date.now()<until);
    log({action,job:state});
    assert.equal(state.state,"finished",state.rejection??state.reason);
    assert.equal(state.model.charge,"recorded");
    return state.model.key;
  }
  const phase=intent=>run("curator",{intent});
  async function study(intent){
    const key=await phase(intent);
    const draft=await call("curator_record",{key});
    log({draft});
    if(!draft.version)return;
    const version=draft.version;
    await phase({operation:"review",version:version.id});
    const {review}=await call("curator_record",{key});
    log({review});
    if(review.result.decision!=="pass")return;
    const {id:ticket}=await call("replay_begin",{version:version.id,hash:version.hash,set:intent.set,repeats:scheduler.policy.replayRepeats??2});
    const report=()=>call("replay_report",{ticket});
    const plan=await report();
    log({steps:plan.steps.length});
    for(const {step} of plan.steps){
      let attempts=0;
      const reqKey=rt.modules.service("learning").curator.replay.stepRequest(ticket,step).key;
      while(attempts<3){
        attempts++;
        try{
          await run("replay",{ticket,step});
          break;
        }catch(e){
          log({step,attempt:attempts,error:e.message});
          if(attempts>=3||!scheduler.canRetryKey(reqKey))break;
        }
      }
    }
    const final=await report();
    log({final});
    return {version,final};
  }
  return {rt,call,phase,study,configure,close(){rt.modules.close();rt.store.close();}};
}
