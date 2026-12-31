import { expect, it } from "vitest";
import { answer, stageMaterial, type Stage } from "./modules/learning/replay-graph.js";
import { readingList } from "./modules/learning/model-originals.js";

const sample = {task:"Combine amounts",family:"joins",expected:"21",files:[
  {ref:"west.csv",text:"private-west"}, {ref:"east.csv",text:"private-east"},
]};
const step = (id:string,indexes:number[],inputs:string[]=[]):Stage=>({
  actor:id,id,indexes,inputs,title:"work",mode:"parallel",output:"contribution",
});
it("keeps the original and handoff identifiers stable across asymmetric grants",()=>{
  const first=step("left",[0]),second=step("right",[1]);
  const assemble=step("assemble",[0],["left","right"]);
  const review=step("review",[1,0],["left","right","assemble"]);
  const load=(id:string)=>({
    stage:[first,second,assemble].find(s=>s.id===id)!,
    answer:{result:"11",basis:"local total"},
  });
  const local=stageMaterial(sample,second,load);
  const draft=stageMaterial(sample,assemble,load);
  const last=stageMaterial(sample,review,load);
  expect(readingList(local.files!)[0]).toEqual(readingList(last.files!)[0]);
  expect(readingList(draft.files!)[1]).toEqual(readingList(last.files!)[2]);
  expect(draft.assignment.handoffs.map(h=>h.commonOriginals)).toEqual([["source-0"],[]]);
  expect(last.assignment.handoffs.map(h=>h.commonOriginals)).toEqual([["source-0"],["source-1"],["source-0"]]);
  expect(JSON.stringify(draft)).not.toMatch(/private-east|east.csv|source-1/);
  expect(JSON.stringify(local)).not.toMatch(/private-west|west.csv|source-0/);
  expect(()=>stageMaterial(sample,assemble,()=>undefined)).toThrow("upstream_delivery_required");
});
it("requires exact delivery strings and resolves a selection to the original value only",()=>{
  const upstream=step("candidate",[0,1]);
  const review={...step("review",[0,1],["candidate"]),selection:{members:["candidate"]}};
  const result="9007199254740993";
  const prepared=stageMaterial(sample,review,()=>({stage:upstream,answer:{result,basis:"verified"}}));
  expect(answer.safeParse({result:Number(result),basis:"verified"}).success).toBe(false);
  expect(prepared.select("candidate","independent check").result).toEqual(result);
  expect(()=>prepared.select(result,"independent check")).toThrow("unknown_selection");
  expect(prepared.select("none","missing").result).toBe("none");
});
