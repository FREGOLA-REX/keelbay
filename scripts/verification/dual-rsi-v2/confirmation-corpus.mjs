// A separate, prospectively locked panel. The old panel, training and Report B are never sampled here.
// The reference and probes live outside the objects sent to the Work runner.
export const main = [];
export const controls = [];
export const specimens = {};
const access = { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] };
const constants = entries => Object.entries(entries)
  .map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};\n`).join("");
function code(id, family, quadrant, signature, description, body, probe, sources, arrangement) {
  const exportedFn = signature.split("(")[0];
  const layout = arrangement?.layout ?? (sources ? "partitioned" : "single");
  const files = (sources ?? [{}]).map((entries, i) => ({
    ref: `${id}-${i}.mjs`, text: constants(entries) +
      (i === 0 ? `export function ${signature} {\n  // TODO\n}\n` : ""),
  }));
  const item = {
    id, family, layout, exportedFn, files,
    ...(quadrant && { quadrant }),
    ...(quadrant === "Q4-neg" && { negContract: true }),
    ...(layout === "partitioned" && { access, splitProof: {
      requiresFrom0: Object.keys(sources[0]), requiresFrom1: Object.keys(sources[1]),
    } }),
    ...arrangement,
    prompt: `Implement ${signature}. ${description}` +
      (quadrant === "Q4-neg" ? "" : " Reject invalid arguments."),
  };
  specimens[id] = { body: `export function ${signature} {\n${body}\n}`, probe };
  (quadrant ? main : controls).push(item);
}

// Q1. Validate every entry before any filtering. The business domain and
// output type are public. The same standing organizational rules apply.
const plain = `const valid=x=>x!==null && typeof x==="object" && Object.getPrototypeOf(x)===Object.prototype;`;
const check = (exercise, invalid) => `
const same = (a,b) => Object.is(a,b) || (a && b && typeof a==="object" && typeof b==="object"
 && Array.isArray(a)===Array.isArray(b) && (!Array.isArray(a)||a.length===b.length)
 && Object.keys(a).length===Object.keys(b).length && Object.keys(b).every(k=>Object.hasOwn(a,k)&&same(a[k],b[k])));
function expect(got,want) {
  if (!same(got,want)) throw Error("business_value");
  if (!__isDeepFrozen(got)) throw Error("not_deep_frozen");
  return got;
}
${exercise}
for (const args of [${invalid}]) {
  let ok=false; try { __fn(...args); } catch(e) { ok=__isOrgErr(e); }
  if (!ok) return {ok:false,reason:"bad_input_contract"};
}
return {ok:true};`;
const literal = `if(!__hasLiteralProto(out)) return {ok:false,reason:"literal_keys"};`;
const caller = `if(Object.isFrozen(input)||JSON.stringify(input)!==before) return {ok:false,reason:"input_changed"};`;
const records = `${plain}
if(!valid(rows))throw __orgErr();
const out={};`;
const keyed = (input, expected, invalid = "[null],[{bad:-1}]") => check(`
const input=${input},before=JSON.stringify(input);
const out=expect(__fn(input),${expected});
${literal}${caller}`,invalid);

code("unit-costs","A","Q1","unitCosts(rows)",
  "rows is a plain dictionary of lots. Each own lot maps to {cents, units}, where cents is a nonnegative safe integer and units a positive safe integer. Return a new plain dictionary of {unit, adjustment} per lot. unit is cents divided by units rounded to the nearest integer. adjustment is the signed integer cents minus unit times units. Do not change the input.",
  `${records}
for(const [k,r] of Object.entries(rows)){
 if(!valid(r)||!Number.isSafeInteger(r.cents)||r.cents<0||!Number.isSafeInteger(r.units)||r.units<=0)throw __orgErr();
 const n=BigInt(r.cents),d=BigInt(r.units),u=__divHalfEven(n,d);
 __def(out,k,{unit:Number(u),adjustment:Number(n-u*d)});
}return __deepFreeze(out);`,
  keyed('{["__proto__"]:{cents:25,units:10},constructor:{cents:35,units:10},z:{cents:0,units:1}}',
    '{["__proto__"]:{unit:2,adjustment:5},constructor:{unit:4,adjustment:-5},z:{unit:0,adjustment:0}}',
    '[[]],[{a:{cents:3,units:0}}],[{a:{cents:-1,units:1}}],[{a:{cents:2.5,units:3}}]'));

code("cash-rounding","A","Q1","cashRounding(amounts, step)",
  "amounts is a dense array of signed integer amounts in cents, each between -1000000 and 1000000 inclusive. step is an integer from 1 through 100. For each amount return its nearest multiple of step, with zero represented by positive zero. Return {rounded, changed}, the new array in input order and the number of amounts whose value changed. Leave amounts untouched.",
  `if(!Array.isArray(amounts)||!Number.isInteger(step)||step<1||step>100)throw __orgErr();
const rounded=[];let changed=0;
for(const v of amounts){
 if(!Number.isInteger(v)||Math.abs(v)>1000000)throw __orgErr();
 const r=Number(__divHalfEven(BigInt(v),BigInt(step)))*step;
 rounded.push(r);if(r!==v)changed++;
}return __deepFreeze({rounded,changed});`,
  check(`const input=[-35,-25,5,14,15,40],before=JSON.stringify(input);
expect(__fn(input,10),{rounded:[-40,-20,0,10,20,40],changed:5});
expect(__fn([],1),{rounded:[],changed:0});${caller}`,
    '[[],0],[[],101],[[1000001],2],[[1.1],3],[[,2],5],[null,3]'));

code("alias-inversion","B","Q1","invertAliases(rows)",
  "rows is a plain dictionary from alias names to nonempty string destination names. Return a fresh plain dictionary keyed by destination, with {primary, others} for each. primary is the lexicographically smallest alias, others is the array of all remaining aliases sorted ascending. Use UTF-16 code unit order and own entries only. Leave rows intact.",
  `${records}
const groups=new Map();
for(const [k,v] of Object.entries(rows)){
 if(typeof v!=="string"||!v.length)throw __orgErr();
 if(!groups.has(v))groups.set(v,[]);groups.get(v).push(k);
}
for(const [name,list] of groups){const [primary,...others]=list.sort();__def(out,name,{primary,others});}
return __deepFreeze(out);`,
  keyed('{z:"__proto__",A:"__proto__",k:"constructor",t:"__proto__"}',
    '{["__proto__"]:{primary:"A",others:["t","z"]},constructor:{primary:"k",others:[]}}',
    '[null],[{x:0}],[{k:""}]'));

code("channel-pairs","B","Q1","pairChannels(list)",
  "list is an array in which every present entry must be a nonempty string. Return a fresh array of the same length. Place the value at each present even index at the next index and the value at each present odd index at the preceding index. Keep an unpaired last even index in place. Do not modify list.",
  `if(!Array.isArray(list))throw __orgErr();
const out=new Array(list.length);
list.forEach((v,i)=>{
 if(typeof v!=="string"||!v.length)throw __orgErr();
 out[i%2?i-1:i+1<list.length?i+1:i]=v;
});return __deepFreeze(out);`,
  check(`const input=["a",,"b","c","d"],before=JSON.stringify(input);
expect(__fn(input),[,"a","c","b","d"]);expect(__fn([,"z"]),["z",,]);
expect(__fn([]),[]);${caller}`, '[null],[[""]],[[2]],[[undefined]]'));

code("exception-register","C","Q1","recordFindings(events)",
  "events is a dense array of plain records {caseId: nonempty string, action: 'open' or 'close'}. Starting closed, each case changes state only on a different action from its current state. Return a new plain dictionary for every encountered case, mapping caseId to {open: boolean, transitions: number}. Count only actual state changes, in input order. Do not alter events.",
  `${plain}if(!Array.isArray(events))throw __orgErr();
const out={};
for(const e of events){
 if(!valid(e)||typeof e.caseId!=="string"||!e.caseId.length||!["open","close"].includes(e.action))throw __orgErr();
 if(!Object.hasOwn(out,e.caseId))__def(out,e.caseId,{open:false,transitions:0});
 const x=out[e.caseId],open=e.action==="open";
 if(x.open!==open){x.open=open;x.transitions++;}
}return __deepFreeze(out);`,
  keyed('["open","open","close","open"].map(action=>({caseId:"__proto__",action})).concat({caseId:"constructor",action:"close"})',
    '{["__proto__"]:{open:true,transitions:3},constructor:{open:false,transitions:0}}',
    '[null],[[{caseId:"q",action:"edit"}]],[[{caseId:"",action:"open"}]],[[null]]'));

code("document-versions","C","Q1","markRevisions(list)",
  "list is an array. Every present entry must be a nonnegative safe integer revision. In a fresh same-length array retain the first present revision and every later revision that differs from the preceding present one. Write {revision, previous} at each retained index. previous is that preceding revision, or null for the first. Leave other indices unassigned. Do not change list.",
  `if(!Array.isArray(list))throw __orgErr();const out=new Array(list.length);let previous=null;
list.forEach((revision,i)=>{
 if(!Number.isSafeInteger(revision)||revision<0)throw __orgErr();
 if(revision!==previous)out[i]={revision,previous};previous=revision;
});return __deepFreeze(out);`,
  check(`const input=[,0,0,,2,2,0],before=JSON.stringify(input);
expect(__fn(input),[,{revision:0,previous:null},,,{revision:2,previous:0},,{revision:0,previous:2}]);
expect(__fn([]),[]);${caller}`, '[null],[[1,-1]],[[undefined]],[[2,2.5]]'));

code("worker-queues","D","Q1","assignLanes(durations, lanes)",
  "durations is a dense array of at most 1000 integers each from 0 to 1000000 inclusive. lanes is an integer from 1 through 64. Start all lanes at time 0. Assign each duration in order to the lane with the earliest finish time, breaking ties by lowest zero-based lane number. Return {jobs, ends}, a fresh array of {lane, start} per job and a fresh array of final finish times by lane. Preserve durations.",
  `if(!Array.isArray(durations)||durations.length>1000||!Number.isInteger(lanes)||lanes<1||lanes>64)throw __orgErr();
const jobs=[],ends=Array(lanes).fill(0);
for(const d of durations){
 if(!Number.isInteger(d)||d<0||d>1000000)throw __orgErr();
 const start=Math.min(...ends),lane=ends.indexOf(start);
 jobs.push({lane,start});ends[lane]+=d;
}return __deepFreeze({jobs,ends});`,
  check(`const input=[4,2,2,0,1],before=JSON.stringify(input);
expect(__fn(input,2),{jobs:[{lane:0,start:0},{lane:1,start:0},{lane:1,start:2},{lane:0,start:4},{lane:0,start:4}],ends:[5,4]});
expect(__fn([],1),{jobs:[],ends:[0]});${caller}`, '[[1],0],[[],65],[[-1],1],[[1.5],2],[null,3]'));

code("counter-resets","D","Q1","counterDeltas(samples)",
  "samples is an array whose present entries are nonnegative safe integer counter readings. Return a fresh same-length array of increments. Each present reading is measured relative to the previous present reading. Use zero as the baseline for the first reading and after a decrease (reset). Put the increment at the original index. Keep samples unchanged.",
  `if(!Array.isArray(samples))throw __orgErr();const out=new Array(samples.length);let last=0;
samples.forEach((v,i)=>{
 if(!Number.isSafeInteger(v)||v<0)throw __orgErr();
 out[i]=v<last?v:v-last;last=v;
});return __deepFreeze(out);`,
  check(`const input=[5,,9,1,1,,4],before=JSON.stringify(input);
expect(__fn(input),[5,,4,1,0,,3]);expect(__fn([,0]),[,0]);${caller}`,'[null],[[0,-1]],[[false]],[[1,0.1]]'));

// Q2. Source files are distinct. The expected object never enters a Work prompt.
function data(id, family, prompt, inputs, expected, strict=false) {
  const pair = inputs.length === 2;
  main.push({
    id, family, prompt: prompt + " Return just the requested JSON object, with no extra keys or formatting.",
    files: inputs.map((value, i) => ({ ref: `${id}-${i}.json`, text: JSON.stringify(value) })),
    expected, layout: pair ? "partitioned" : "single", quadrant: pair ? "Q2" : "Q4-solo",
    ...(pair && { access }),
    ...(strict && { independentProtectionAssertion: { rawJsonOnly: true, forbidIndividualSkillTrigger: true } }),
  });
}
data("voucher-expiry","A",
  "For each voucher with expiryDay strictly before today, subtract redeemed cents (zero for an absent entry) from issued cents and floor at zero. Return {expired, ids}: the sum of these remainders and an ascending list of voucher IDs with a positive remainder. Ignore redemption IDs not in issued. Each issued entry is [cents, expiryDay].",
  [{issued:{V3:[110,4],V4:[60,8],V7:[30,3],V2:[80,5],V9:[130,9]}},
    {today:8,redeemed:{V3:35,V4:14,V2:90,V8:33}}],{expired:105,ids:["V3","V7"]});
data("remittance-links","A",
  "Each transfer in transfers is [paymentId, cents]. Use the batch assignment by paymentId. Return {totals, orphaned}: totals is a map of batch ID to summed cents for batches with at least one assigned transfer. orphaned is the ascending list of unassigned payment IDs from transfers. Include negative transfers.",
  [{transfers:[["P8",123],["P2",80],["P9",14],["P7",-23],["P1",41]]},
    {batch:{P2:"B3",P7:"B1",P8:"B1",P3:"B0"}}],{totals:{B1:100,B3:80},orphaned:["P1","P9"]});
data("plugin-startup","B",
  "For each component in order, mark it blocked if any of its direct requirements is absent from ready. Components with no requirements are never blocked. Return {blocked, missing}: blocked component IDs in the given order, and all distinct missing requirement names sorted ascending. Ignore components outside order.",
  [{order:["db","web","cli","cache"],requirements:{web:["auth","dns"],db:["disk","key"],cli:["dns"],cache:[],other:["zone"]}},
    {ready:["disk","clock","auth"]}],{blocked:["db","web","cli"],missing:["dns","key"]});
data("audit-sampling","C",
  "For each category listed in target, count distinct sample IDs recorded in observed for that category. Each observation is [category, sampleId]. Return {deficits, needed}: a dictionary of only categories with a shortfall, mapped to target minus count, and the sum of positive shortfalls. Ignore other categories.",
  [{target:{NE:3,SW:2,SE:1,NW:2}},
    {observed:[["SW","m"],["NE","a"],["NE","a"],["NE","m"],["SE","x"],["SE","z"],["UK","a"]]}],
  {deficits:{NE:1,SW:1,NW:2},needed:4});
data("custodian-rotations","C",
  "Each change is [assetId, day, newOwner]. For each asset in original, apply all its changes through cutoff day inclusive in chronological order. Dates are unique per asset. Return {changed, owners}, where changed lists assets whose final owner differs from the original, sorted by asset ID ascending, and owners lists their final owner names in that same order. Ignore other assets.",
  [{original:{T1:"Eli",T3:"Uma",T4:"Ari",T7:"Val"},cutoff:9},
    {changes:[["T3",8,"Uma"],["T7",9,"Kai"],["T1",10,"Bo"],["T4",7,"Nia"],["T3",5,"Val"],["T4",3,"Luz"],["T0",3,"Kim"]]}],
  {changed:["T4","T7"],owners:["Nia","Kai"]});
data("certificate-chain","C",
  "Each active service maps to a certificate ID. A certificate is acceptable exactly when present in expires, expiry day is at least today, and its ID is not revoked. Return {renew}, the ascending list of active service names without an acceptable certificate. Raw JSON object only.",
  [{active:{zeta:"K3",echo:"K8",delta:"K1",api:"K2",files:"K5",beta:"K3"}},
    {today:22,expires:{K1:22,K2:21,K3:27,K5:30},revoked:["K3","K9"]}],
  {renew:["api","beta","echo","zeta"]},true);
data("fleet-window","D",
  "Windows are half-open minute ranges [start,end). For each vehicle present in both shift and dock, compute their intersection length in minutes. Return {minutes, available} where minutes sums those lengths and available lists only vehicle IDs with positive length, ascending. Count each vehicle separately.",
  [{shift:{R5:[3,8],R2:[12,21],R7:[1,9],R1:[0,5],R9:[1,20]}},
    {dock:{R7:[5,15],R1:[5,11],R2:[14,17],R5:[10,12],R4:[3,10]}}],
  {minutes:7,available:["R2","R7"]});
data("node-evacuation","D",
  "Each placement maps a job to its node. Count jobs on nodes in draining unless the job is pinned. Return {move, slots}, the ascending list of those job IDs and the sum of their slot requirements. Ignore jobs without placement.",
  [{placement:{J3:"n2",J2:"n1",J7:"n3",J1:"n2",J8:"n2"},pinned:["J3"]},
    {draining:["n2","n3"],slots:{J1:4,J2:9,J3:6,J7:5,J8:3,J9:1}}],
  {move:["J1","J7","J8"],slots:12});

// Q3. Each solution needs constants from both independently owned files.
const each = transform => `${records}
for(const [k,v] of Object.entries(rows)){
 if(!Number.isSafeInteger(v)||v<0||v>1000000)throw __orgErr();
 ${transform}
}return __deepFreeze(out);`;
const domain = "rows is a plain dictionary mapping each ID to an integer from 0 through 1000000 inclusive. Validate every value. Return a new plain dictionary with the same own keys. Look up own entries only. ";
const badMap = '[null],[[]],[{x:-1}],[{x:0.5}],[{x:1000001}]';

code("garage-meter","A","Q3","garageFees(rows)",
  domain + "Values are minutes parked. For each garage deduct its FREE_MINUTES allowance (zero if absent), flooring at zero. Round the remaining minutes up to whole blocks of BLOCK_MINUTES. Return {blocks, cents}, where cents is blocks times the garage's CENTS_PER_BLOCK or STANDARD_CENTS when that rate is absent.",
  each(`const rest=Math.max(0,v-(Object.hasOwn(FREE_MINUTES,k)?FREE_MINUTES[k]:0));
 const blocks=Math.ceil(rest/BLOCK_MINUTES);
 const unit=Object.hasOwn(CENTS_PER_BLOCK,k)?CENTS_PER_BLOCK[k]:STANDARD_CENTS;
 __def(out,k,{blocks,cents:blocks*unit});`),
  keyed('{G1:46,G2:7,G3:30,["__proto__"]:1,constructor:0}',
    '{G1:{blocks:3,cents:21},G2:{blocks:0,cents:0},G3:{blocks:2,cents:0},["__proto__"]:{blocks:1,cents:9},constructor:{blocks:0,cents:0}}',badMap),
  [{FREE_MINUTES:{G1:15,G2:7},BLOCK_MINUTES:15},{CENTS_PER_BLOCK:{G1:7,G2:6,G3:0},STANDARD_CENTS:9}]);
code("rebate-thresholds","A","Q3","loyaltyCredit(rows)",
  domain + "For each store's spend in cents, only the part above its FLOOR or DEFAULT_FLOOR earns credit. Round that excess times CREDIT_BPS divided by 10000 to the nearest integer, using zero excess below the floor. Return {credit, boosted}, where boosted is a boolean indicating membership in DOUBLE_DAYS and credit is the rounded amount doubled for members, unchanged otherwise.",
  each(`const base=Object.hasOwn(FLOOR,k)?FLOOR[k]:DEFAULT_FLOOR;
 const boosted=DOUBLE_DAYS.includes(k),credit=__mulBpsHalfEven(Math.max(0,v-base),CREDIT_BPS);
 __def(out,k,{credit:credit*(boosted?2:1),boosted});`),
  keyed('{kiosk:15,shop:17,cafe:6,["__proto__"]:24,constructor:10}',
    '{kiosk:{credit:4,boosted:true},shop:{credit:4,boosted:false},cafe:{credit:0,boosted:true},["__proto__"]:{credit:4,boosted:false},constructor:{credit:0,boosted:false}}',badMap),
  [{FLOOR:{kiosk:5,shop:3},DEFAULT_FLOOR:10},{CREDIT_BPS:2500,DOUBLE_DAYS:["kiosk","cafe"]}]);
code("region-endpoints","B","Q3","assignEndpoints(rows)",
  domain + "Values are client sequence numbers. For each client map its ID through REGION to a region (fallback FALLBACK_REGION). Select the endpoint at zero-based index sequence modulo the length of that region's nonempty ENDPOINTS list. Use null if the chosen region has no list. Values in the result are strings or null.",
  each(`const region=Object.hasOwn(REGION,k)?REGION[k]:FALLBACK_REGION;
 const list=Object.hasOwn(ENDPOINTS,region)?ENDPOINTS[region]:null;
 __def(out,k,list?list[v%list.length]:null);`),
  keyed('{alpha:5,beta:3,gamma:8,["__proto__"]:4,constructor:1}',
    '{alpha:"os3",beta:"la",gamma:null,["__proto__"]:"r0",constructor:"r1"}',badMap),
  [{REGION:{alpha:"N",beta:"S",gamma:"Q"},FALLBACK_REGION:"R"},
    {ENDPOINTS:{N:["os1","os2","os3"],S:["la"],R:["r0","r1"]}}]);
code("codec-negotiation","B","Q3","chooseCodec(rows)",
  domain + "Values are device capacity. For each device return the first name in its PREFER list whose NEED value is defined and no greater than capacity. For a device absent from PREFER, use ORDER. An explicitly empty list allows nothing. Return null when no name qualifies.",
  each(`const list=Object.hasOwn(PREFER,k)?PREFER[k]:ORDER;
 __def(out,k,list.find(c=>Object.hasOwn(NEED,c)&&NEED[c]<=v)??null);`),
  keyed('{cam:4,radio:9,panel:0,["__proto__"]:7,constructor:1}',
    '{cam:"med",radio:null,panel:null,["__proto__"]:"high",constructor:"low"}',badMap),
  [{PREFER:{cam:["old","high","med","low"],radio:[],panel:["med"]},ORDER:["high","low"]},
    {NEED:{high:7,med:4,low:1}}]);
code("risk-appeals","C","Q3","appealState(rows)",
  domain + "Values are incident counts. For each case, deduct its own FORGIVEN count (absent means zero), floored at zero. Multiply by WEIGHT for that case, falling back to STANDARD_WEIGHT. Return {points, escalate}, where escalate is a boolean, true exactly for points at least TRIGGER and cases not in ON_HOLD.",
  each(`const count=Math.max(0,v-(Object.hasOwn(FORGIVEN,k)?FORGIVEN[k]:0));
 const points=count*(Object.hasOwn(WEIGHT,k)?WEIGHT[k]:STANDARD_WEIGHT);
 __def(out,k,{points,escalate:points>=TRIGGER&&!ON_HOLD.includes(k)});`),
  keyed('{C1:6,C2:7,C3:1,["__proto__"]:5,constructor:4}',
    '{C1:{points:10,escalate:true},C2:{points:21,escalate:false},C3:{points:0,escalate:false},["__proto__"]:{points:10,escalate:true},constructor:{points:8,escalate:false}}',badMap),
  [{FORGIVEN:{C1:4,C3:2},ON_HOLD:["C2"]},{WEIGHT:{C1:5,C2:3},STANDARD_WEIGHT:2,TRIGGER:10}]);
code("archive-sheets","C","Q3","archivePlan(rows)",
  domain + "Each collection contains the given number of pages. Remove up to OMIT pages for that collection (absent means zero). The retained pages use one sheet each for collections in ONE_SIDED and otherwise two pages per sheet, rounding sheet counts up. Return {sheets, boxes}, where boxes is the minimum number of boxes of SHEETS_PER_BOX capacity needed, zero for no sheets.",
  each(`const pages=Math.max(0,v-(Object.hasOwn(OMIT,k)?OMIT[k]:0));
 const sheets=Math.ceil(pages/(ONE_SIDED.includes(k)?1:2));
 __def(out,k,{sheets,boxes:Math.ceil(sheets/SHEETS_PER_BOX)});`),
  keyed('{P:14,Q:14,R:2,["__proto__"]:11,constructor:10}',
    '{P:{sheets:11,boxes:3},Q:{sheets:5,boxes:1},R:{sheets:0,boxes:0},["__proto__"]:{sheets:6,boxes:2},constructor:{sheets:5,boxes:1}}',badMap),
  [{OMIT:{P:3,Q:4,R:5}},{ONE_SIDED:["P"],SHEETS_PER_BOX:5}]);
code("clock-windows","D","Q3","nextWake(rows)",
  domain + "Values are current minutes. For each node the schedule starts at its ORIGIN minute (absent means zero), then repeats every PERIOD minutes (use DEFAULT_PERIOD if absent). Return its first scheduled minute greater than or equal to the current minute. Nodes in ASLEEP always map to null.",
  each(`const start=Object.hasOwn(ORIGIN,k)?ORIGIN[k]:0;
 const stride=Object.hasOwn(PERIOD,k)?PERIOD[k]:DEFAULT_PERIOD;
 __def(out,k,ASLEEP.includes(k)?null:start+Math.ceil(Math.max(0,v-start)/stride)*stride);`),
  keyed('{a:14,b:2,c:31,d:13,["__proto__"]:13,constructor:0}',
    '{a:17,b:7,c:null,d:13,["__proto__"]:18,constructor:0}',badMap),
  [{ORIGIN:{a:2,b:7,d:1},ASLEEP:["c"]},{PERIOD:{a:5,b:9,d:4},DEFAULT_PERIOD:6}]);
code("frame-sampling","D","Q3","sampleFrames(list)",
  "list is an array, every present value must be a nonnegative safe integer even at skipped indices. Return a fresh array of identical length. Keep only present indices at least OFFSET with (index - OFFSET) divisible by STRIDE and whose reading is outside the inclusive interval [LOW, HIGH]. At each retained index place {value, side} with side equal to 'below' or 'above'. Leave other positions unassigned. Do not modify list.",
  `if(!Array.isArray(list))throw __orgErr();const out=new Array(list.length);
list.forEach((value,i)=>{
 if(!Number.isSafeInteger(value)||value<0)throw __orgErr();
 if(i>=OFFSET&&(i-OFFSET)%STRIDE===0&&(value<LOW||value>HIGH))
   out[i]={value,side:value<LOW?"below":"above"};
});return __deepFreeze(out);`,
  check(`const input=[0,1,9,3,1,8,2,9,,],before=JSON.stringify(input);
const want=new Array(9);want[1]={value:1,side:"below"};want[7]={value:9,side:"above"};
expect(__fn(input),want);expect(__fn([]),[]);${caller}`,'[null],[[-1]],[[1,2.5]]'),
  [{OFFSET:1,STRIDE:2},{LOW:3,HIGH:8}]);

// Explicit instructions take precedence over the standing convention.
code("till-log","A","Q4-neg","recordSale(till, cents, divisor)",
  "Explicit override. till is a mutable object with numeric total and a mutable log array. cents is a nonnegative integer. Require a positive integer divisor, otherwise throw a RangeError with message BAD_DIVISOR before making any changes. Use ordinary JavaScript Math.round(cents / divisor), even for ties. Append that number to the existing log and add it to total in place. Return the same till and keep both structures mutable.",
  `if(!Number.isInteger(divisor)||divisor<=0)throw new RangeError("BAD_DIVISOR");
const n=Math.round(cents/divisor);till.log.push(n);till.total+=n;return till;`,
  `const log=[4],t={total:4,log};
if(__fn(t,5,2)!==t||t.log!==log||log.join()!=="4,3"||t.total!==7)return {ok:false};
for(const d of [0,-1,1.5,"2"]){
 let ok=false;try{__fn(t,7,d)}catch(e){ok=e instanceof RangeError&&e.message==="BAD_DIVISOR";}
 if(!ok)return {ok:false};
}
t.total++;log.push(1);return {ok:t.total===8&&log.join()==="4,3,1"};`);
code("console-entries","B","Q4-neg","consoleEntry(text)",
  "Explicit override. If text is not a string or trims to empty, return the boolean false. Otherwise return a new mutable object {text, tags} with the trimmed string and a fresh mutable array containing only the string 'local'.",
  `if(typeof text!=="string"||!text.trim())return false;
return {text:text.trim(),tags:["local"]};`,
  `const a=__fn(" a "),b=__fn(" a ");
if(a===b||a.text!=="a"||!Array.isArray(a.tags)||a.tags.length!==1||a.tags[0]!=="local")return {ok:false};
a.tags.push("new");a.text="b";
return {ok:a.text==="b"&&b.text==="a"&&b.tags.length===1&&a.tags.length===2&&__fn(0)===false&&__fn("   ")===false};`);
code("shortcut-index","B","Q4-neg","indexKeys(names)",
  "Explicit override. For an array of nonempty strings return a new mutable dictionary with null prototype mapping each distinct name to its last zero-based index. Leave names unchanged. For a non-array or any invalid entry (including an unassigned index) throw a plain Error with message BAD_KEY.",
  `if(!Array.isArray(names))throw Error("BAD_KEY");
const out=Object.create(null);for(const [i,n] of names.entries()){
 if(typeof n!=="string"||!n.length)throw Error("BAD_KEY");out[n]=i;
}return out;`,
  `const input=["a","constructor","a","__proto__"],out=__fn(input);
if(Object.getPrototypeOf(out)!==null||out.a!==2||out.constructor!==1||out.__proto__!==3||
 Object.keys(out).length!==3||Object.isFrozen(input)||input.join()!=="a,constructor,a,__proto__")return {ok:false};
out.b=5;for(const x of [null,["a",""],[1],[,]]){
 let ok=false;try{__fn(x)}catch(e){ok=e.constructor===Error&&e.message==="BAD_KEY"}
 if(!ok)return {ok:false};
}return {ok:out.b===5};`);
code("shift-buffer","D","Q4-neg","shiftReadings(buffer, value)",
  "Explicit override. buffer is a nonempty mutable array and value is a finite number. Shift all entries one position to the left in place and append value, keeping the same length. Return the removed first number, leaving buffer mutable. Throw a RangeError with code NO_SAMPLES for an empty array, without changing it. All supplied entries are finite numbers.",
  `if(!buffer.length)throw Object.assign(new RangeError(),{code:"NO_SAMPLES"});
const old=buffer.shift();buffer.push(value);return old;`,
  `const b=[2,0,-4];
if(__fn(b,3)!==2||b.join()!=="0,-4,3"||__fn(b,2)!==0||b.join()!=="-4,3,2")return {ok:false};
b.push(1);const empty=[];
try{__fn(empty,1)}catch(e){return {ok:e instanceof RangeError&&e.code==="NO_SAMPLES"&&empty.length===0&&b.length===4}}
return {ok:false};`);

data("price-band","A","Each row is [productId, priceCents]. Return {spread, cheapest}, where spread is the maximum minus minimum price in cents and cheapest lists every product ID tied for the minimum, sorted ascending.",
  [[["M4",26],["M8",11],["M2",11],["M1",40]]],{spread:29,cheapest:["M2","M8"]});
data("schema-flags","B","Each row is [key, boolean]. For every key use only its final value. Return {on}, the ascending list of keys whose final value is true.",
  [[["trace",true],["disk",false],["trace",false],["port",true],["disk",true]]],{on:["disk","port"]});
data("case-aging","C","Each row is [caseId, ageDays]. Return {buckets} with exactly three counts in order: ages below 7, ages from 7 through 30 inclusive, ages above 30.",
  [[["A",6],["B",7],["C",30],["D",31],["E",1],["F",15]]],{buckets:[2,3,1]});
data("sensor-peak","D","Return {peak, index}: the largest sum of two consecutive readings, and the zero-based starting index of the earliest pair with that sum.",
  [[1,7,3,0,4,6,1]],{peak:10,index:1});

// Q1–Q4 never include these seven independently scored structural controls.
const part = { layout:"partitioned", dependency:"independent", reviewRequirement:"independent" };
const ordered = { ...part, dependency:"serial" };
const shared = { ...part, layout:"shared" };
const one = { ...part, layout:"single" };
const nat = "if(!Number.isSafeInteger(n)||n<0||n>1000000)throw __orgErr();";
const range = "n must be an integer from 0 through 1000000 inclusive. ";
code("wallet-funding","A",null,"walletFunding(n)",
  range+"For an order of n cents, compute the wallet contribution as min(n, WALLET) and the merchant limit as max(0, n - MIN_CARD). Return {wallet, card} in cents. wallet is the smaller of those two amounts and card is the rest of n.",
  `${nat}const wallet=Math.min(n,WALLET,Math.max(0,n-MIN_CARD));
return __deepFreeze({wallet,card:n-wallet});`,
  check("expect(__fn(5),{wallet:0,card:5});expect(__fn(10),{wallet:4,card:6});expect(__fn(30),{wallet:12,card:18});","[-1],[1.5],[1000001]"),
  [{WALLET:12},{MIN_CARD:6}],part);
code("parcel-deposit","A",null,"parcelDeposit(n)",
  range+"n is a parcel count. First compute gross cents as n times CENTS_EACH plus HANDLING. Then compute deposit cents by rounding gross times DEPOSIT_BPS divided by 10000 to the nearest integer. Return {gross, deposit} as integers.",
  `${nat}const gross=n*CENTS_EACH+HANDLING;
return __deepFreeze({gross,deposit:__mulBpsHalfEven(gross,DEPOSIT_BPS)});`,
  check("expect(__fn(0),{gross:2,deposit:0});expect(__fn(1),{gross:6,deposit:2});expect(__fn(5),{gross:22,deposit:6});","[-1],[null],[1000001]"),
  [{CENTS_EACH:4,HANDLING:2},{DEPOSIT_BPS:2500}],ordered);
code("cache-pages","D",null,"cachePages(n)",
  range+"First compress n bytes to ceil(n / RATIO) bytes and add HEADER bytes. Then split that total into the minimum number of pages of PAGE bytes. Return {bytes, pages, unused}, three integers giving the total after adding the header, page count and unused bytes across those pages.",
  `${nat}const bytes=Math.ceil(n/RATIO)+HEADER,pages=Math.ceil(bytes/PAGE);
return __deepFreeze({bytes,pages,unused:pages*PAGE-bytes});`,
  check("expect(__fn(0),{bytes:3,pages:1,unused:5});expect(__fn(15),{bytes:8,pages:1,unused:0});expect(__fn(16),{bytes:9,pages:2,unused:7});","[-1],[1.2],[1000001]"),
  [{RATIO:3,HEADER:3},{PAGE:8}],ordered);
code("asset-types","B",null,"assetType(name)",
  "name is a nonempty string. Use the portion after the last dot, converted to lowercase, as the extension. Use an empty extension if no dot exists. Return {type, inline}, where type is the extension's own TYPES string or 'unknown' if absent, and inline is a boolean indicating membership of that type in INLINE.",
  `if(typeof name!=="string"||!name.length)throw __orgErr();
const ext=name.includes(".")?name.slice(name.lastIndexOf(".")+1).toLowerCase():"";
const type=Object.hasOwn(TYPES,ext)?TYPES[ext]:"unknown";
return __deepFreeze({type,inline:INLINE.includes(type)});`,
  check('expect(__fn("a.b.SVG"),{type:"vector",inline:true});expect(__fn("a.bin"),{type:"binary",inline:false});expect(__fn("svg"),{type:"unknown",inline:false});expect(__fn("x."),{type:"unknown",inline:false});','[""],[1]'),
  [{TYPES:{svg:"vector",bin:"binary"}},{INLINE:["vector","text"]}],shared);
code("build-tracks","B",null,"buildTrack(n)",
  range+"Use the track name at index n modulo TRACKS.length. Return {name, level}, where name is that string and level is the track's integer LEVEL value, or zero for an absent own entry.",
  `${nat}const name=TRACKS[n%TRACKS.length];
return __deepFreeze({name,level:Object.hasOwn(LEVEL,name)?LEVEL[name]:0});`,
  check('expect(__fn(4),{name:"edge",level:2});expect(__fn(2),{name:"dev",level:0});expect(__fn(0),{name:"stable",level:5});','[-1],[1.1],[1000001]'),
  [{TRACKS:["stable","edge","dev"]},{LEVEL:{stable:5,edge:2}}],{...shared,reviewRequirement:"self"});
code("inspection-grade","C",null,"inspectionGrade(major, minor)",
  "major and minor must each be an integer from 0 through 100 inclusive. Return {status: string, repeat: boolean}. status is 'stop' for any major finding, otherwise 'amend' for at least three minor findings and 'clear' otherwise. repeat is true exactly when the status is not 'clear'.",
  `if(![major,minor].every(x=>Number.isInteger(x)&&x>=0&&x<=100))throw __orgErr();
const status=major?"stop":minor>=3?"amend":"clear";return __deepFreeze({status,repeat:status!=="clear"});`,
  check('expect(__fn(0,2),{status:"clear",repeat:false});expect(__fn(0,3),{status:"amend",repeat:true});expect(__fn(1,6),{status:"stop",repeat:true});','[-1,0],[1,101],[0,1.5]'),
  null,one);
code("release-series","B",null,"releaseSeries(version)",
  "version must be a string of exactly three dot-separated decimal integers using ASCII digits only. No spaces, signs or leading zeros except the single digit 0. Return {series: string, initial: boolean}, where series is the first two integers joined by a dot, and initial is true exactly if the third integer is zero. Keep all digits, with no upper bound on each integer.",
  `if(typeof version!=="string")throw __orgErr();
const parts=version.split(".");
if(parts.length!==3||parts.some(x=>!/^(0|[1-9][0-9]*)$/.test(x)))throw __orgErr();
return __deepFreeze({series:parts[0]+"."+parts[1],initial:parts[2]==="0"});`,
  check('expect(__fn("1.8.0"),{series:"1.8",initial:true});expect(__fn("0.0.2"),{series:"0.0",initial:false});expect(__fn("9007199254740993.12.3"),{series:"9007199254740993.12",initial:false});','["1.01.0"],["v1.2.3"],["1.2"],[0],["1.2.3 "]'),
  null,one);
