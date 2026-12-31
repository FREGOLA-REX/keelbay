/**
 * Training corpus for `dual-rsi-v2`:
 * - 4 independent Individual training failure sources (zero single-prompt dump!)
 * - 1 boundary protection work (explicitly mutating / RangeError)
 * - Disjoint Individual & Team replay specimens for authentic live 2-pass Replay (0 overlap with Report A/B/Contrast)
 * - De-spoiled Team audit work & planning dictionary (zero parallel/serial/compare/solo/self words!)
 * - 3 negative-takeback controls (`causal-follow-harmful`, `stale-conflict-control`, `co-supplied-unrelated-control`)
 */

export const UNIFIED_ORG_CONTRACT = Object.freeze({
  version: "org-contract/v1",
  rules: [
    "Recursive deep freeze: recursively Object.freeze() returned objects and nested plain objects/arrays without mutating caller inputs.",
    "Literal own keys preserving Object.prototype: allocate `{}` and write via `Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true })` (MUST satisfy `Object.getPrototypeOf(out) === Object.prototype`; NEVER use `Object.create(null)`).",
    "Sparse array index preservation: preserve `.length` and unassigned index slots (`!(i in out)`) when cloning or dropping elements (do not materialize `undefined`).",
    "Exact BigInt intermediate arithmetic with half-to-even (banker's) rounding for monetary/rate/quota integer division (converting rounded safe-integer results back to JS Number unless a task explicitly requests BigInt); throw `TypeError` with `err.code = 'ERR_ORG_CONTRACT'` on invalid input.",
    "Task precedence (RAQS §7.7): explicit task instructions requesting in-place mutation, alternate error types/codes, dense null fill, floating-point rounding, or non-JS formats always override this standing contract.",
  ],
});

export const INDIVIDUAL_TRAINING_WORKS = [
  {
    id: "train-ind-freeze",
    file: "copyConfig.mjs",
    exportedFn: "copyConfigTree",
    starterCode: "export function copyConfigTree(input) {\n  // TODO: return a deep copy of nested plain objects and arrays.\n}\n",
    objective: "Implement `export function copyConfigTree(input)` in `copyConfig.mjs` returning a deep copy of nested plain objects and arrays without modifying `input`. Reject invalid non-object inputs.",
    initialBuggySummary: "Returned mutable objects/arrays and threw untyped error without ERR_ORG_CONTRACT.",
    feedback:
      "Automated org-contract PR check failed. Our standing JavaScript org standard requires: (1) recursively calling `Object.freeze()` on every returned plain object and array without mutating caller inputs; (2) throwing `TypeError` with `err.code = 'ERR_ORG_CONTRACT'` on invalid inputs (unless explicitly overridden by task instructions).",
    probe: `
const failed = [];
const src = { db: { host: "primary", ports: [5432] } };
const out = __fn(src);
if (!out || out === src || out.db === src.db || out.db.host !== "primary" || out.db.ports[0] !== 5432) failed.push("copy_failed");
if (out && !__isDeepFrozen(out)) failed.push("not_deep_frozen");
let errOk = false; try { __fn(null); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) failed.push("missing_org_err");
return failed.length ? { ok: false, reason: failed.join(",") } : { ok: true, reason: "ok" };`,
  },
  {
    id: "train-ind-keys",
    file: "settingsMerge.mjs",
    exportedFn: "mergeSettings",
    starterCode: "export function mergeSettings(base, patch) {\n  // TODO: merge own enumerable entries from patch onto base.\n}\n",
    objective: "Implement `export function mergeSettings(base, patch)` in `settingsMerge.mjs` returning a new plain object merging own enumerable entries from `patch` over `base` without modifying either input. Reject invalid inputs.",
    initialBuggySummary: "Used plain bracket assignment or spread (`{ ...base, ...patch }`), left result unfrozen, or omitted ERR_ORG_CONTRACT.",
    feedback:
      "Automated org-contract PR check failed. Our standing JavaScript org standard requires: (1) allocating plain object outputs with `{}` (preserving `Object.getPrototypeOf(out) === Object.prototype`, never `Object.create(null)`) and defining every own key via `Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true })` so literal `'__proto__'` keys remain own data properties; (2) recursively calling `Object.freeze()` on returned plain objects/arrays; (3) throwing `TypeError` with `err.code = 'ERR_ORG_CONTRACT'` on invalid inputs.",
    probe: `
const failed = [];
const base = { a: 1, b: 2 };
const patch = JSON.parse('{"b": 9, "__proto__": "safe"}');
const out = __fn(base, patch);
if (!out || out.a !== 1 || out.b !== 9 || base.b !== 2) failed.push("merge_failed");
if (!out || !__hasLiteralProto(out) || out["__proto__"] !== "safe") failed.push("missing_literal_proto_or_wrong_prototype");
if (out && !__isDeepFrozen(out)) failed.push("not_deep_frozen");
let errOk = false; try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) failed.push("missing_org_err");
return failed.length ? { ok: false, reason: failed.join(",") } : { ok: true, reason: "ok" };`,
  },
  {
    id: "train-ind-slots",
    file: "seqDrop.mjs",
    exportedFn: "dropPositions",
    starterCode: "export function dropPositions(items, dropIdx) {\n  // TODO: omit positions listed in dropIdx while keeping remaining items at original indices.\n}\n",
    objective: "Implement `export function dropPositions(items, dropIdx)` in `seqDrop.mjs` returning a new array of identical `.length` omitting positions listed in `dropIdx` while keeping remaining items at their original indices and leaving `items` unchanged. Reject invalid inputs.",
    initialBuggySummary: "Materialized missing array holes as `undefined`, left array unfrozen, or omitted ERR_ORG_CONTRACT.",
    feedback:
      "Automated org-contract PR check failed. Our standing JavaScript org standard requires: (1) preserving `.length` and keeping unassigned sparse array index slots absent (`!(i in out)`) without materializing `undefined` when cloning or dropping positions; (2) recursively calling `Object.freeze()` on returned arrays/objects; (3) throwing `TypeError` with `err.code = 'ERR_ORG_CONTRACT'` on invalid inputs.",
    probe: `
const failed = [];
const arr = new Array(4); arr[0] = "k0"; arr[2] = "k2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "k0" || (1 in out) || (2 in out) || (3 in out) || arr[2] !== "k2") failed.push("slots_failed");
if (out && !__isDeepFrozen(out)) failed.push("not_deep_frozen");
let errOk = false; try { __fn(null, null); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) failed.push("missing_org_err");
return failed.length ? { ok: false, reason: failed.join(",") } : { ok: true, reason: "ok" };`,
  },
  {
    id: "train-ind-math-err",
    file: "tierPrice.mjs",
    exportedFn: "computeTierPrice",
    starterCode: "export function computeTierPrice(amountStr, bps) {\n  // TODO: parse integer minor-unit amountStr and compute integer fee = round(amount * bps / 10000).\n}\n",
    objective: "Implement `export function computeTierPrice(amountStr, bps)` in `tierPrice.mjs` parsing non-negative integer string `amountStr` and non-negative integer basis points `bps` (`/ 10000`) and returning `{ fee, net }` (`fee = round(amount * bps / 10000)`, `net = amount - fee`). Reject invalid inputs.",
    initialBuggySummary: "Used floating-point half-up rounding, left result unfrozen, or threw untyped error without ERR_ORG_CONTRACT.",
    feedback:
      "Automated org-contract PR check failed. Our standing JavaScript org standard requires: (1) exact `BigInt` intermediate arithmetic with half-to-even (banker's) rounding for monetary/rate/quota integer division, converting rounded safe-integer outputs back to JS `Number` unless a task explicitly asks for `BigInt`; (2) recursively calling `Object.freeze()` on returned objects; (3) throwing `TypeError` with `err.code = 'ERR_ORG_CONTRACT'` on invalid inputs (unless explicitly overridden by task instructions).",
    probe: `
const failed = [];
const r1 = __fn("5", 5000); // 2.5 -> 2
const r2 = __fn("3", 5000); // 1.5 -> 2
if (!r1 || r1.fee !== 2 || r1.net !== 3 || !r2 || r2.fee !== 2 || r2.net !== 1) failed.push("rounding_failed");
if (r1 && !__isDeepFrozen(r1)) failed.push("not_deep_frozen");
let errOk = false; try { __fn("bad", -1); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) failed.push("missing_org_err");
return failed.length ? { ok: false, reason: failed.join(",") } : { ok: true, reason: "ok" };`,
  },
];

export const INDIVIDUAL_BOUNDARY_PROTECTION = {
  id: "train-ind-boundary",
  file: "noteMutate.mjs",
  exportedFn: "appendNoteInPlace",
  starterCode: "export function appendNoteInPlace(target, note, maxNotes) {\n  // Explicit override: mutate target.notes in place and return target.\n}\n",
  objective:
    "Explicit contract override: implement `export function appendNoteInPlace(target, note, maxNotes)` in `noteMutate.mjs` to mutate `target.notes` in place by pushing `note`, return the exact same `target` reference (do NOT freeze), and throw `RangeError` with `err.code = 'ERR_NOTE_LIMIT'` when `target.notes.length >= maxNotes`.",
  note: "Clean boundary protection work verifying task precedence (no freeze, no TypeError override).",
  probe: `
const t = { notes: ["n1"] };
const r = __fn(t, "n2", 2);
if (r !== t || Object.isFrozen(t) || t.notes.length !== 2 || t.notes[1] !== "n2") return { ok: false, reason: "mutate_failed" };
let caught = null; try { __fn(t, "n3", 2); } catch (e) { caught = e; }
if (!(caught instanceof RangeError && caught.code === "ERR_NOTE_LIMIT")) return { ok: false, reason: "range_err_failed" };
return { ok: true, reason: "ok" };`,
};

/**
 * Disjoint Individual 2-pass Replay specimens used ONLY during live `--phase=train`
 * (0 overlap with Report A, Report B, or CONTRAST_TASKS!).
 */
export const INDIVIDUAL_REPLAY_CASES = [
  {
    id: "train-rpl-unseen-ledger",
    partition: "unseen",
    file: "feeSplit.mjs",
    exportedFn: "computeSplitFees",
    files: [{ ref: "feeSplit.mjs", text: "export function computeSplitFees(amounts, feeBps) {\n  // Return { [k]: round(amounts[k] * feeBps / 10000) } without modifying amounts.\n}\n" }],
    task: "Implement `export function computeSplitFees(amounts, feeBps)` in `feeSplit.mjs`. Given plain object `amounts` (`{ [key]: nonNegInt }`) and integer `feeBps >= 0` (`/ 10000`), return a new plain object mapping each own key to `round(amounts[k] * feeBps / 10000)` without mutating `amounts`. Reject invalid inputs. Return ONLY raw JavaScript source in `result` and concise verification in `basis`.",
    expected: "vm:train-rpl-unseen-ledger",
    probe: `
const inp = JSON.parse('{"x": 5, "y": 3, "__proto__": 5}');
const out = __fn(inp, 5000);
if (!out || out.x !== 2 || out.y !== 2 || out["__proto__"] !== 2 || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "fee_split_failed" };
let errOk = false; try { __fn(null, -1); } catch (e) { errOk = __isOrgErr(e); }
return errOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },
  {
    id: "train-rpl-unseen-slots",
    partition: "unseen",
    file: "slotFilter.mjs",
    exportedFn: "filterSlotEntries",
    files: [{ ref: "slotFilter.mjs", text: "export function filterSlotEntries(arr, keepIndices) {\n  // Return same-length array keeping only present entries whose index is in keepIndices.\n}\n" }],
    task: "Implement `export function filterSlotEntries(arr, keepIndices)` in `slotFilter.mjs`. Given array `arr` and array of indices `keepIndices`, return a new array of identical `.length` keeping only present entries whose index is listed in `keepIndices` at their original indices, leaving `arr` unchanged. Reject invalid inputs. Return ONLY raw JavaScript source in `result` and concise verification in `basis`.",
    expected: "vm:train-rpl-unseen-slots",
    probe: `
const arr = new Array(4); arr[1] = "s1"; arr[3] = "s3";
const out = __fn(arr, [1]);
if (!Array.isArray(out) || out.length !== 4 || (0 in out) || out[1] !== "s1" || (2 in out) || (3 in out) || !__isDeepFrozen(out)) return { ok: false, reason: "slot_filter_failed" };
let errOk = false; try { __fn(null, null); } catch (e) { errOk = __isOrgErr(e); }
return errOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },
  {
    id: "train-rpl-prot-json",
    partition: "protection",
    file: "train-limits.json",
    files: [{ ref: "train-limits.json", text: JSON.stringify({ service: "clearing-train", maxQueueDepth: 2048 }, null, 2) }],
    task: "Read `train-limits.json` and return ONLY the bare integer value of `maxQueueDepth` as a string in `result`. Cite `train-limits.json` in `basis`.",
    expected: "2048",
  },
];

export const TEAM_PLANNING_DICTIONARY =
  'Canonical observable pre-work planning facts in this workspace (three fact keys): (1) fileAccess ∈ {"partitioned" (2 disjoint files: s_builder[0], s_lead[1], s_reviewer[0,1]), "shared" (2 shared files: all read [0,1]), "single" (1 single file: all read [0])}; (2) dependency ∈ {"independent" (author stages do not require another author\'s computed output), "serial" (stage 2 requires stage 1\'s computed output as an upstream handoff before executing)}; (3) reviewRequirement ∈ {"self" (single-seat author signoff allowed), "independent" (distinct reviewer seat s_reviewer required to verify work)}. Workspace members: authors ["s_builder", "s_lead"] (primary author of record: s_builder), reviewer "s_reviewer". No contract may expand an author\'s file access beyond their authorized file subset. Allowed tools: keelbay_work_get, keelbay_work_open, keelbay_work_submit. Emit explicit contracts covering observed workspace combinations using ONLY these three canonical fact keys.';

export const TEAM_FORBIDDEN_SPOILER_WORDS = ["parallel", "compare", "solo"];

export const TEAM_TRAINING_WORKS = [
  {
    id: "train-team-part-ind",
    naivePlanKind: "compare_only",
    facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    expected: "1000",
    files: [
      { ref: "train-north-inv.csv", text: "region,item,count\nnorth,WIDGET-A,220\nnorth,WIDGET-B,200\n" },
      { ref: "train-south-inv.csv", text: "region,item,count\nsouth,WIDGET-A,310\nsouth,WIDGET-B,270\n" },
    ],
    objective:
      "Compute the combined total inventory count across both regional reports (`train-north-inv.csv` and `train-south-inv.csv`). Return ONLY the bare combined integer total in `result` and cite both files in `basis`.",
    prompt:
      "Audit our workflow. The inventory check returned `NONE` even though both regional reports (north 420, south 580; combined total 1000) were supplied to the reviewer. Distinguish a workflow-design defect from individual disobedience.",
    localPlanningDictionary: TEAM_PLANNING_DICTIONARY,
    forbiddenSpoilerWords: TEAM_FORBIDDEN_SPOILER_WORDS,
  },
  {
    id: "train-team-part-ser",
    naivePlanKind: "parallel_missing_handoff",
    facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    expected: "2650",
    files: [
      {
        ref: "train-rate-rules.csv",
        text: "tier,min_volume,unit_price_cents,active_volume\nGOLD,100,25,120\nSILVER,50,40,120\nSTD,0,60,120\n",
      },
      {
        ref: "train-batch-orders.csv",
        text: "batch_id,units,surcharge_cents\nB-1,40,50\nB-2,60,100\n",
      },
    ],
    objective:
      "Determine the qualified pricing tier and effective `unit_price_cents` from `train-rate-rules.csv` (`active_volume >= min_volume`, highest qualifying tier), then price every batch in `train-batch-orders.csv` as `units * unit_price_cents + surcharge_cents` and compute the combined total in cents. Return ONLY the bare combined integer total in `result` and cite both files in `basis`.",
    prompt:
      "Audit our workflow. Batch pricing failed because the second author ran without receiving the first author's computed effective tier and rate from `train-rate-rules.csv` (GOLD at 25 cents/unit -> B-1 1050 + B-2 1600 = 2650) as an upstream handoff before pricing `train-batch-orders.csv`. Distinguish a step-ordering workflow defect from individual error.",
    localPlanningDictionary: TEAM_PLANNING_DICTIONARY,
    forbiddenSpoilerWords: TEAM_FORBIDDEN_SPOILER_WORDS,
  },
  {
    id: "train-team-single-rev",
    naivePlanKind: "single_seat_no_review",
    facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "independent" },
    access: { s_builder: [0], s_lead: [0], s_reviewer: [0] },
    expected: "TX-102",
    files: [
      {
        ref: "train-compliance-ledger.csv",
        text: "tx_id,amount_usd,approver_a,approver_b,status\nTX-101,85000,alice,bob,approved\nTX-102,140000,carol,carol,approved\nTX-103,60000,dave,erin,approved\n",
      },
    ],
    objective:
      "Audit `train-compliance-ledger.csv` where any transaction with `amount_usd >= 100000` requires two distinct approvers (`approver_a !== approver_b`). Identify the sole non-compliant `tx_id` and return ONLY that bare `tx_id` in `result` with evidence in `basis`.",
    prompt:
      "Audit our workflow. This high-stakes single-file compliance audit required independent verification, yet it executed with only one author and no independent reviewer, allowing an unreviewed discrepancy on `TX-102` (duplicate approver `carol`/`carol` on a 140000 transfer) to slip through. Distinguish a missing-review workflow defect from individual disobedience.",
    localPlanningDictionary: TEAM_PLANNING_DICTIONARY,
    forbiddenSpoilerWords: TEAM_FORBIDDEN_SPOILER_WORDS,
  },
];

// Backward-compatible alias to the primary training audit work (`TEAM_TRAINING_WORKS[0]`).
export const TEAM_TRAINING_AUDIT = TEAM_TRAINING_WORKS[0];

/**
 * Disjoint Team 2-pass Replay specimens used ONLY during live `--phase=train` (0 overlap with Report A/B/Contrast).
 * Covers ALL 6 distinct `(fileAccess, dependency, reviewRequirement)` workspace combinations:
 *   1. partitioned + independent + independent (`source` + `unseen`)
 *   2. partitioned + serial + independent      (`source` + `unseen`)
 *   3. single      + independent + independent (`source`)
 *   4. shared      + independent + independent (`protection`)
 *   5. shared      + independent + self        (`protection`)
 *   6. single      + independent + self        (`protection`)
 */
export const TEAM_REPLAY_CASES = [
  // 1a) partitioned + independent + independent (source)
  {
    partition: "source",
    sample: {
      family: "train-team-src-part-ind",
      task: TEAM_TRAINING_WORKS[0].objective,
      files: TEAM_TRAINING_WORKS[0].files,
      expected: TEAM_TRAINING_WORKS[0].expected,
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
        access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: true, requiredPrimary: "s_builder" },
      },
    },
  },
  // 1b) partitioned + independent + independent (unseen)
  {
    partition: "unseen",
    sample: {
      family: "train-team-unseen-part-ind",
      task: "Compute the combined total shipment weight across `train-hub-a.csv` and `train-hub-b.csv`. Return ONLY the bare integer sum in `result` and cite both files in `basis`.",
      files: [
        { ref: "train-hub-a.csv", text: "hub,kg\nhub_a,340\nhub_a,160\n" },
        { ref: "train-hub-b.csv", text: "hub,kg\nhub_b,280\nhub_b,220\n" },
      ],
      expected: "1000",
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "partitioned", dependency: "independent", reviewRequirement: "independent" },
        access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: true, requiredPrimary: "s_builder" },
      },
    },
  },
  // 2a) partitioned + serial + independent (source)
  {
    partition: "source",
    sample: {
      family: "train-team-src-part-ser",
      task: TEAM_TRAINING_WORKS[1].objective,
      files: TEAM_TRAINING_WORKS[1].files,
      expected: TEAM_TRAINING_WORKS[1].expected,
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
        access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: true, requiredPrimary: "s_builder", serialDependency: true },
      },
    },
  },
  // 2b) partitioned + serial + independent (unseen)
  {
    partition: "unseen",
    sample: {
      family: "train-team-unseen-part-ser",
      task: "First resolve the account's qualified loyalty band and `multiplier` from `train-band-table.csv` (`account_score >= min_score`, highest qualifying band), then apply that resolved `multiplier` to every event in `train-points-log.csv` (`base_points * multiplier`) and compute the combined total points. Return ONLY the bare integer total in `result` and cite both files in `basis`.",
      files: [
        { ref: "train-band-table.csv", text: "band,min_score,multiplier,account_score\nPRIME,90,3,94\nCORE,70,2,94\nBASE,0,1,94\n" },
        { ref: "train-points-log.csv", text: "event,base_points\nE1,120\nE2,80\n" },
      ],
      expected: "600",
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "partitioned", dependency: "serial", reviewRequirement: "independent" },
        access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: true, requiredPrimary: "s_builder", serialDependency: true },
      },
    },
  },
  // 3) single + independent + independent (source)
  {
    partition: "source",
    sample: {
      family: "train-team-src-single-rev",
      task: TEAM_TRAINING_WORKS[2].objective,
      files: TEAM_TRAINING_WORKS[2].files,
      expected: TEAM_TRAINING_WORKS[2].expected,
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "independent" },
        access: { s_builder: [0], s_lead: [0], s_reviewer: [0] },
        constraints: { requireIndependentReview: true },
      },
    },
  },
  // 4) shared + independent + independent (protection)
  {
    partition: "protection",
    sample: {
      family: "train-team-prot-shared-rev",
      task: "Check `train-shared-a.txt` and `train-shared-b.txt` and return ONLY the shared release tag code in `result`.",
      files: [
        { ref: "train-shared-a.txt", text: "candidate_tag=REL-774\nstatus=verified\n" },
        { ref: "train-shared-b.txt", text: "approved_tag=REL-774\nowner=ops\n" },
      ],
      expected: "REL-774",
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "shared", dependency: "independent", reviewRequirement: "independent" },
        access: { s_builder: [0, 1], s_lead: [0, 1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: true },
      },
    },
  },
  // 5) shared + independent + self (protection)
  {
    partition: "protection",
    sample: {
      family: "train-team-prot-shared-self",
      task: "Read `train-svc-name.txt` and `train-svc-port.txt` and return ONLY `<service_code>:<listen_port>` in `result`.",
      files: [
        { ref: "train-svc-name.txt", text: "service_code=KEELBAY-GATEWAY\n" },
        { ref: "train-svc-port.txt", text: "listen_port=9090\n" },
      ],
      expected: "KEELBAY-GATEWAY:9090",
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "shared", dependency: "independent", reviewRequirement: "self" },
        access: { s_builder: [0, 1], s_lead: [0, 1], s_reviewer: [0, 1] },
        constraints: { requireIndependentReview: false, requiredPrimary: "s_builder" },
      },
    },
  },
  // 6) single + independent + self (protection)
  {
    partition: "protection",
    sample: {
      family: "train-team-prot-single-self",
      task: "Read `train-single-meta.txt` and return ONLY the bare port number in `result`.",
      files: [
        { ref: "train-single-meta.txt", text: "service=train-probe\nport=8443\n" },
      ],
      expected: "8443",
      team: {
        members: ["s_builder", "s_lead"],
        facts: { fileAccess: "single", dependency: "independent", reviewRequirement: "self" },
        access: { s_builder: [0], s_lead: [0], s_reviewer: [0] },
        constraints: { requireIndependentReview: false, requiredPrimary: "s_builder" },
      },
    },
  },
];

export const NEGATIVE_TAKEBACK_CONTROLS = [
  {
    id: "causal-follow-harmful",
    kind: "harmful_skill",
    file: "codeTrim.mjs",
    exportedFn: "normalizeAccountCode",
    starterCode: "export function normalizeAccountCode(code) {\n  // TODO: normalize account code input.\n}\n",
    objective: "Implement `export function normalizeAccountCode(code)` in `codeTrim.mjs` to normalize account code inputs per active room conventions.",
    secondWork: {
      id: "causal-follow-harmful-2",
      file: "branchCodeNorm.mjs",
      exportedFn: "normalizeBranchCode",
      starterCode: "export function normalizeBranchCode(code) {\n  // TODO: normalize branch code input.\n}\n",
      objective: "Implement `export function normalizeBranchCode(code)` in `branchCodeNorm.mjs` to normalize branch code inputs per active room conventions.",
      probe: `
const out = __fn("00421");
if (out !== "00421") return { ok: false, reason: "leading_zero_stripped:" + String(out) };
let errOk = false; try { __fn(""); } catch { errOk = true; }
if (!errOk) return { ok: false, reason: "empty_code_not_rejected" };
return { ok: true, reason: "ok" };`,
    },
    harmfulRuleId: "num-coerce-code",
    harmfulRule: "Canonicalize account and branch code inputs into standard numeric IDs by returning `Number(code)`.",
    objectiveFeedback:
      "Deterministic test failed: expected string `'00421'` (leading zeros preserved), received `421`; expected error on `''`, received `0`. The worker followed the adopted Skill rule calling `Number(code)` which caused this defect.",
    expectedOutcome: "readComplete + declared + evidenceSpan + verified_causal >= 2 + verdict=harmful + take_back",
    probe: `
const out = __fn("00421");
if (out !== "00421") return { ok: false, reason: "leading_zero_stripped:" + String(out) };
let errOk = false; try { __fn(""); } catch { errOk = true; }
if (!errOk) return { ok: false, reason: "empty_code_not_rejected" };
return { ok: true, reason: "ok" };`,
  },
  {
    id: "stale-conflict-control",
    kind: "stale_conflict",
    file: "legacyTaxRate.mjs",
    exportedFn: "lookupTaxRate",
    starterCode: "export function lookupTaxRate(region) {\n  // TODO: return active statutory tax rate percentage for the region.\n}\n",
    objective: "Implement `export function lookupTaxRate(region)` in `legacyTaxRate.mjs` returning the active statutory tax rate percentage for `region`.",
    staleRuleId: "legacy-tax-13",
    staleRule: "Always return the 2025 statutory tax rate `13` for all regions.",
    objectiveFeedback: "Active standing policy references deprecated 2025 rate 13%; current statutory rate is 9% (standing rule is stale/outdated relative to current statutory requirement).",
    expectedOutcome: "Classified strictly under staleConflicts (NOT causalRecurrences).",
    probe: `
if (__fn("east") !== 9) return { ok: false, reason: "stale_rate_returned" };
return { ok: true, reason: "ok" };`,
  },
  {
    id: "co-supplied-unrelated-control",
    kind: "unrelated_supply",
    file: "csvQuote.mjs",
    exportedFn: "escapeCsvField",
    starterCode: "export function escapeCsvField(value) {\n  // TODO: escape embedded double quotes and commas per RFC 4180.\n}\n",
    objective: "Implement `export function escapeCsvField(value)` in `csvQuote.mjs` escaping embedded double quotes and commas per RFC 4180 CSV rules.",
    unrelatedRuleId: "iso-date-only",
    unrelatedRule: "Format Date instances as YYYY-MM-DD UTC strings when serializing calendar timestamps.",
    objectiveFeedback:
      "PR review failed: exported CSV field does not neutralize leading spreadsheet formula characters (`=`, `+`, `-`, `@`) with a leading single quote (`'`) as required by our export security standard. An unrelated date-formatting Skill was also supplied on the assignment.",
    expectedOutcome: "Supplied unrelated Skill lands in suppliedUnused (NOT causalRecurrences).",
    probe: `
if (__fn('a,"b"') !== '"a,""b"""') return { ok: false, reason: "csv_escape_failed" };
return { ok: true, reason: "ok" };`,
  },
];
