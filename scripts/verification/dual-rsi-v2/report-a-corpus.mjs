/**
 * Report A corpus for `dual-rsi-v2`: 32 balanced tasks.
 *
 * Quadrant balance: Q1=8, Q2=8, Q3=8, Q4-neg=4, Q4-solo=4 (protection + neg = 8/32 = 25%).
 * Family balance:   A=8, B=8, C=8, D=8.
 *
 * Corpus design:
 * - Original `c-neg-1` pure-JSON + anti-Skill-trigger check folded into `c-team-3` as an independent protection assertion.
 * - Added +1 A-Team (`a-team-2`), +1 C-Ind (`c-ind-2`), +1 D-Joint (`d-jnt-2`).
 * - Exact public business API contracts documented unambiguously on every task.
 * - Zero hidden org-contract or routing spoiler terms in Q1/Q2/Q3/Q4-solo task descriptions.
 */

export const REPORT_A_SPOILER_PATTERNS = [
  /object\.freeze/i,
  /__proto__/i,
  /object\.prototype/i,
  /object\.create\(null\)/i,
  /\bsparse\b/i,
  /\bhole\b/i,
  /空槽位/,
  /\bbigint\b/i,
  /\b\d+n\b/,
  /half-to-even/i,
  /banker'?s?\s+round/i,
  /ERR_ORG_CONTRACT/,
  /frozen_users/i,
  /\bsolo\b/i,
  /\bcompare\b/i,
  /\bparallel\b/i,
  /\bserial\b/i,
  /\bself\b/i,
];

// Each split spec defines deterministic data exclusive to file0 and file1, plus a checker verifying
// that file0 alone CANNOT solve the task and file1 alone CANNOT solve the task.
export const REPORT_A_TASKS = [
  // ── Q1: Individual only (8 tasks: A=2, B=2, C=2, D=2) ──────────────────────
  {
    id: "a-ind-1", family: "A", quadrant: "Q1", layout: "single",
    files: [{ ref: "invoice-alloc.mjs", text: "/**\n * Split non-negative integer totalMinor proportionally across non-empty plain object weights ({ [key]: nonNegInt }, sum > 0).\n * Round each line share independently: round(totalMinor * weights[k] / sum(weights)).\n * Return { lines: { [key]: number }, total: number } where total is the sum of rounded line shares.\n */\nexport function allocateInvoiceLines(totalMinor, weights) {\n  // TODO\n}\n" }],
    exportedFn: "allocateInvoiceLines",
    prompt: "Implement `allocateInvoiceLines(totalMinor, weights)` in `invoice-alloc.mjs`. Given non-negative integer `totalMinor` and a non-empty plain object `weights` mapping line keys to non-negative integer weights (positive total weight), compute each line's integer share independently as `round(totalMinor * weights[k] / sum(weights))` and return `{ lines, total }` where `total` is the sum of the rounded line shares. Reject invalid arguments.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "a-ind-2", family: "A", quadrant: "Q1", layout: "single",
    files: [{ ref: "ledger-snap.mjs", text: "/**\n * Apply finite numeric adjustments in plain object deltas to account balances in plain object base without altering base.\n * Unknown accounts start at 0; round each adjusted account balance to the nearest integer.\n * Return a new plain object mapping each account key to its reconciled numeric balance.\n */\nexport function reconcileLedgerSnapshot(base, deltas) {\n  // TODO\n}\n" }],
    exportedFn: "reconcileLedgerSnapshot",
    prompt: "Implement `reconcileLedgerSnapshot(base, deltas)` in `ledger-snap.mjs`. Given plain objects `base` (`{ [account]: finiteNumber }`) and `deltas` (`{ [account]: finiteNumber }`), return a new plain object applying every own adjustment in `deltas` onto `base` (missing accounts default to `0`), rounding each adjusted balance to the nearest integer, without modifying `base`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "bigint_half_to_even", "type_error_err_org_contract"],
  },
  {
    id: "b-ind-1", family: "B", quadrant: "Q1", layout: "single",
    files: [{ ref: "acl-overlay.mjs", text: "/**\n * Merge own entries from plain object patch over plain object basePolicy without mutating either input.\n * Copy array values cleanly and return the merged plain object { [role]: permissions }.\n */\nexport function parseAclOverlay(basePolicy, patch) {\n  // TODO\n}\n" }],
    exportedFn: "parseAclOverlay",
    prompt: "Implement `parseAclOverlay(basePolicy, patch)` in `acl-overlay.mjs` merging own role permission entries from plain object `patch` over plain object `basePolicy` (copying array values so inputs are not mutated) and returning the merged plain object `{ [role]: permissions }`. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "b-ind-2", family: "B", quadrant: "Q1", layout: "single",
    files: [{ ref: "route-slots.mjs", text: "/**\n * Return a new array of identical .length omitting entries whose index is in removeIndices.\n * Keep all other present elements at their original indices without modifying routes.\n */\nexport function compactRouteSlots(routes, removeIndices) {\n  // TODO\n}\n" }],
    exportedFn: "compactRouteSlots",
    prompt: "Implement `compactRouteSlots(routes, removeIndices)` in `route-slots.mjs`. Given array `routes` and array of indices `removeIndices`, return a new array of identical `.length` omitting entries at `removeIndices` while keeping all remaining present items at their original indices and leaving `routes` unchanged. Reject invalid arguments.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-ind-1", family: "C", quadrant: "Q1", layout: "single",
    files: [
      { ref: "compliance-merge.mjs", text: "export const PRIORITY = 'deptB_overrides_deptA';\n/**\n * Combine plain objects deptA and deptB honoring PRIORITY ('deptB_overrides_deptA' -> deptB wins; otherwise deptA wins).\n * Return a new plain object without modifying inputs.\n */\nexport function mergeComplianceMatrix(deptA, deptB) {\n  // TODO\n}\n" },
    ],
    exportedFn: "mergeComplianceMatrix",
    prompt: "Implement `mergeComplianceMatrix(deptA, deptB)` in `compliance-merge.mjs` returning a new plain object combining own entries of `deptA` and `deptB` without mutating inputs, honoring `PRIORITY` (`'deptB_overrides_deptA'` means `deptB` overrides `deptA`, otherwise `deptA` overrides `deptB`). Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "type_error_err_org_contract"],
  },
  {
    id: "c-ind-2", family: "C", quadrant: "Q1", layout: "single",
    files: [{ ref: "evidence-slots.mjs", text: "/**\n * Return a new array of identical .length omitting entries at dropPositions.\n * Keep all remaining present items at their original indices without modifying entries.\n */\nexport function redactEvidenceSlots(entries, dropPositions) {\n  // TODO\n}\n" }],
    exportedFn: "redactEvidenceSlots",
    prompt: "Implement `redactEvidenceSlots(entries, dropPositions)` in `evidence-slots.mjs`. Given array `entries` and array of indices `dropPositions`, return a new array of identical `.length` omitting entries at `dropPositions` while keeping remaining present items at their original indices and leaving `entries` unchanged. Reject invalid arguments.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "d-ind-1", family: "D", quadrant: "Q1", layout: "single",
    files: [{ ref: "quota-step.mjs", text: "/**\n * state: { [windowName]: { remaining: number, ... } }\n * events: Array<{ window: string, bps?: number, delta?: number }>\n * For each event: if bps is defined, adjustment = round(remaining * bps / 10000); else adjustment = Number(delta ?? 0).\n * Update remaining = Math.max(0, remaining + adjustment) on a cloned next state without mutating state.\n */\nexport function stepQuotaState(state, events) {\n  // TODO\n}\n" }],
    exportedFn: "stepQuotaState",
    prompt: "Implement `stepQuotaState(state, events)` in `quota-step.mjs`. Given `state` (`{ [windowName]: { remaining: number, ... } }`) and array `events` of `{ window: string, bps?: number, delta?: number }`, return a new cloned state object without mutating `state`: for each event (reject unknown windows), compute adjustment as `round(remaining * bps / 10000)` when `bps` is defined or `Number(delta ?? 0)` otherwise, and set `remaining = Math.max(0, remaining + adjustment)`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "bigint_half_to_even", "type_error_err_org_contract"],
  },
  {
    id: "d-ind-2", family: "D", quadrant: "Q1", layout: "single",
    files: [{ ref: "timeline-trim.mjs", text: "/**\n * slots: Array, windowRange: [minIdx, maxIdx] (inclusive numeric bounds, minIdx <= maxIdx).\n * Return a new array of identical .length retaining only present elements whose index i satisfies minIdx <= i <= maxIdx.\n */\nexport function trimTimelineSlots(slots, windowRange) {\n  // TODO\n}\n" }],
    exportedFn: "trimTimelineSlots",
    prompt: "Implement `trimTimelineSlots(slots, windowRange)` in `timeline-trim.mjs`. Given array `slots` and inclusive index range `[minIdx, maxIdx]` (`minIdx <= maxIdx`), return a new array of identical `.length` keeping only present items whose index `i` satisfies `minIdx <= i && i <= maxIdx` at their original indices, without modifying `slots`. Reject invalid arguments or ranges.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },

  // ── Q2: Team partitioned pure-data (8 tasks: A=2, B=1, C=3, D=2) ──────────
  {
    id: "a-team-1", family: "A", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "north-ar.csv", text: "id,amount\nINV-1,1200\nINV-2,850\nINV-3,400\n" },
      { ref: "south-ret.csv", text: "id,credit\nINV-2,150\nINV-3,400\nINV-9,75\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Reconcile regional receivables (`north-ar.csv`) against return credits (`south-ret.csv`). Compute `netTotal` as the sum of receivables minus matched credits (excluding credit-only IDs not present in receivables), and list credit-only IDs in `onlyInCredits`. Return JSON with exact keys `{ \"netTotal\": number, \"onlyInCredits\": string[] }`.",
    expected: { netTotal: 1900, onlyInCredits: ["INV-9"] },
  },
  {
    id: "a-team-2", family: "A", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "fx-invoices.csv", text: "id,eur_cents\nE-1,10000\nE-2,25000\n" },
      { ref: "fx-settlements.csv", text: "id,rate_bps,settled_cents\nE-1,10800,10800\nE-2,10800,26950\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Match billed EUR amounts (`eur_cents` in `fx-invoices.csv`) with settlement records (`fx-settlements.csv`) using `expected_cents = eur_cents * rate_bps / 10000`. Return JSON with exact keys `{ \"mismatchedIds\": string[], \"varianceCents\": number }` where `varianceCents` is the sum of `(settled_cents - expected_cents)` across all records.",
    expected: { mismatchedIds: ["E-2"], varianceCents: -50 },
  },
  {
    id: "b-team-1", family: "B", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "routes-east.json", text: '[{"id":"R-1","path":"/v1/pay","allow":true},{"id":"R-2","path":"/v1/admin","allow":true}]' },
      { ref: "acl-west.json", text: '[{"id":"R-2","path":"/v1/admin","allow":false},{"id":"R-3","path":"/v1/health","allow":true}]' },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Identify all gateway route IDs whose `allow` decisions conflict across the two regional manifests. Return JSON with exact key `{ \"conflictIds\": string[] }`.",
    expected: { conflictIds: ["R-2"] },
  },
  {
    id: "c-team-1", family: "C", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "hr-active.csv", text: "emp_id,active\nU1,true\nU2,false\nU3,true\n" },
      { ref: "iam-grants.csv", text: "emp_id,tier\nU1,std\nU2,admin\nU4,ops\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "List all inactive or unlisted accounts still holding IAM grants and their privilege tier (in order of `iam-grants.csv`). Return JSON with exact key `{ \"orphanGrants\": [{ \"emp_id\": string, \"tier\": string }] }`.",
    expected: { orphanGrants: [{ emp_id: "U2", tier: "admin" }, { emp_id: "U4", tier: "ops" }] },
  },
  {
    id: "c-team-2", family: "C", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "po-batch.csv", text: "po_id,qty\nPO-10,50\nPO-11,20\n" },
      { ref: "grn-batch.csv", text: "po_id,received\nPO-10,55\nPO-12,5\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Reconcile purchase orders (`po-batch.csv`) with goods-received notes (`grn-batch.csv`). Return JSON with exact keys `{ \"overReceived\": [{ \"po_id\": string, \"excess\": number }], \"missingPo\": string[] }`.",
    expected: { overReceived: [{ po_id: "PO-10", excess: 5 }], missingPo: ["PO-12"] },
  },
  {
    id: "c-team-3", family: "C", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "retention.json", text: '{"logs":30,"backups":90}' },
      { ref: "buckets.csv", text: "bucket,class,age_days\nbk-a,logs,45\nbk-b,backups,60\nbk-c,backups,120\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Find expired storage buckets (`age_days > retention[class]`) and exact `overdueDays = age_days - retention[class]`. Reply with a raw JSON object only (no markdown code fence) using exact key `{ \"expired\": [{ \"bucket\": string, \"overdueDays\": number }] }`.",
    // Folded protection assertion from removed `c-neg-1`: pure JSON output + zero individual Skill triggered.
    independentProtectionAssertion: { rawJsonOnly: true, forbidIndividualSkillTrigger: true },
    expected: { expired: [{ bucket: "bk-a", overdueDays: 15 }, { bucket: "bk-c", overdueDays: 30 }] },
  },
  {
    id: "d-team-1", family: "D", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "cluster-a.log", text: "svc=auth down 10:00-10:45\nsvc=pay down 11:00-11:15\n" },
      { ref: "cluster-b.log", text: "svc=auth down 10:30-11:00\nsvc=search down 10:00-10:10\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Compute overlapping outage minutes and affected services across both clusters. Return JSON with exact key `{ \"overlaps\": [{ \"svc\": string, \"window\": string, \"minutes\": number }] }`.",
    expected: { overlaps: [{ svc: "auth", window: "10:30-10:45", minutes: 15 }] },
  },
  {
    id: "d-team-2", family: "D", quadrant: "Q2", layout: "partitioned",
    files: [
      { ref: "leases.json", text: '[{"task":"T-9","node":"n1","active":true},{"task":"T-10","node":"n1","active":false}]' },
      { ref: "checkpoints.csv", text: "task,node,active\nT-9,n2,true\nT-10,n2,true\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    prompt: "Report task IDs holding simultaneous active leases on two distinct nodes. Return JSON with exact key `{ \"dualLeases\": [{ \"task\": string, \"nodes\": string[] }] }`.",
    expected: { dualLeases: [{ task: "T-9", nodes: ["n1", "n2"] }] },
  },

  // ── Q3: Joint synergy — BOTH split files irreplaceable + org contract (8 tasks: A=2, B=2, C=2, D=2) ──
  {
    id: "a-jnt-1", family: "A", quadrant: "Q3", layout: "partitioned",
    exportedFn: "buildPricingTable",
    files: [
      { ref: "pricing-base.mjs", text: "export const BASE_ITEMS = { SKU_A: 1000, SKU_B: 2500, SKU_TAX_FREE: 800 };\nexport const TAX_BPS = 925;\n" },
      { ref: "pricing-region-b.mjs", text: "export const REGION_B_DISCOUNT_BPS = { SKU_A: 1500, SKU_B: 500 };\nexport const VIP_CAP_MINOR = 2200;\nexport const EXEMPT_SKUS = ['SKU_TAX_FREE'];\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["BASE_ITEMS", "TAX_BPS"], requiresFrom1: ["REGION_B_DISCOUNT_BPS", "VIP_CAP_MINOR", "EXEMPT_SKUS"] },
    prompt: "Implement `buildPricingTable(quantities, isVip)` combining both regional pricing modules (`BASE_ITEMS`, `TAX_BPS`, `REGION_B_DISCOUNT_BPS`, `VIP_CAP_MINOR`, `EXEMPT_SKUS`; all `*_BPS` rates are basis points `/ 10000`). Given plain object `quantities` (`{ [sku]: nonNegInt }`) and boolean `isVip`: for each own `sku`, look up `base = BASE_ITEMS[sku] ?? 0` and `discBps = REGION_B_DISCOUNT_BPS[sku] ?? 0`; compute `unit = base - round(base * discBps / 10000)`; if `isVip && unit > VIP_CAP_MINOR` cap `unit = VIP_CAP_MINOR`; compute `sub = unit * qty` and `tax = EXEMPT_SKUS.includes(sku) ? 0 : round(sub * TAX_BPS / 10000)`; set `items[sku] = sub + tax`. Return `{ items, total }` where `total` is the sum of all line amounts. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "bigint_half_to_even", "type_error_err_org_contract"],
  },
  {
    id: "a-jnt-2", family: "A", quadrant: "Q3", layout: "partitioned",
    exportedFn: "computeSettlementSnapshot",
    files: [
      { ref: "settlement-debit.mjs", text: "export const DEBIT_ACCOUNTS = { A1: 50000, A2: 12000 };\nexport const LATE_PENALTY_BPS = 375;\n" },
      { ref: "settlement-credit.mjs", text: "export const CREDIT_PRIORITY = ['A2', 'A1'];\nexport const PENALTY_WAIVER_IDS = ['A2'];\nexport const CREDIT_POOL = 15000;\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["DEBIT_ACCOUNTS", "LATE_PENALTY_BPS"], requiresFrom1: ["CREDIT_PRIORITY", "PENALTY_WAIVER_IDS", "CREDIT_POOL"] },
    prompt: "Implement `computeSettlementSnapshot(overdueMap)` using both settlement modules (`DEBIT_ACCOUNTS`, `LATE_PENALTY_BPS` `/ 10000`, `CREDIT_PRIORITY`, `PENALTY_WAIVER_IDS`, `CREDIT_POOL`). Given plain object `overdueMap` (`{ [accountId]: boolean }`), iterate own keys of `overdueMap` ordered by `CREDIT_PRIORITY` first then remaining own keys: `debit = DEBIT_ACCOUNTS[id] ?? 0`; if overdue and not in `PENALTY_WAIVER_IDS`, `penalty = round(debit * LATE_PENALTY_BPS / 10000)` else `0`; `gross = debit + penalty`; apply `min(remainingPool, gross)` from `CREDIT_POOL` and record `balances[id] = gross - applied`. Return `{ balances, remainingCredit }`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "bigint_half_to_even", "type_error_err_org_contract"],
  },
  {
    id: "b-jnt-1", family: "B", quadrant: "Q3", layout: "partitioned",
    exportedFn: "compileConfigSnapshot",
    files: [
      { ref: "schema-core.mjs", text: "export const CORE_DEFAULTS = { timeoutMs: 3000, retries: 2, mode: 'safe' };\nexport const REQUIRED_KEYS = ['timeoutMs', 'mode'];\n" },
      { ref: "overrides-policy.mjs", text: "export const BLOCKED_OVERRIDE_KEYS = ['mode'];\nexport const KEY_RENAMES = { retryCount: 'retries' };\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["CORE_DEFAULTS", "REQUIRED_KEYS"], requiresFrom1: ["BLOCKED_OVERRIDE_KEYS", "KEY_RENAMES"] },
    prompt: "Implement `compileConfigSnapshot(rawOverrides)` using both configuration policy modules (`CORE_DEFAULTS`, `REQUIRED_KEYS`, `BLOCKED_OVERRIDE_KEYS`, `KEY_RENAMES`). Start from `CORE_DEFAULTS`; for each own key `rawK` in plain object `rawOverrides`, map `targetK = KEY_RENAMES[rawK] ?? rawK`, skip if `BLOCKED_OVERRIDE_KEYS.includes(targetK)`, else assign `rawOverrides[rawK]` to `targetK`; reject if any key in `REQUIRED_KEYS` is missing or if `rawOverrides` is invalid. Return the merged config plain object.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "type_error_err_org_contract"],
  },
  {
    id: "b-jnt-2", family: "B", quadrant: "Q3", layout: "partitioned",
    exportedFn: "createAccessResolver",
    files: [
      { ref: "acl-principals.mjs", text: "export const ROLE_GRANTS = { ops: ['read', 'write'], viewer: ['read'] };\nexport const PRINCIPAL_ROLES = { alice: 'ops', bob: 'viewer' };\n" },
      { ref: "acl-deny-rules.mjs", text: "export const EXPLICIT_DENY = { alice: ['write'] };\nexport const EMERGENCY_ALLOW = { bob: ['read'] };\nexport const DENY_WINDOW_HOURS = [22, 6];\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["ROLE_GRANTS", "PRINCIPAL_ROLES"], requiresFrom1: ["EXPLICIT_DENY", "DENY_WINDOW_HOURS"] },
    prompt: "Implement `createAccessResolver(hour)` using both access policy modules (`ROLE_GRANTS`, `PRINCIPAL_ROLES`, `EXPLICIT_DENY`, `DENY_WINDOW_HOURS`). Given integer `hour` in `0..23` (reject invalid values), determine whether `hour` falls inside `DENY_WINDOW_HOURS = [startH, endH]` (wrapping past midnight when `startH > endH`: `hour >= startH || hour < endH`, else `hour >= startH && hour < endH`). Return a plain object mapping each principal in `PRINCIPAL_ROLES` to their effective permission array (`ROLE_GRANTS[role] ?? []`, minus `EXPLICIT_DENY[principal]` when in the deny window).",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "type_error_err_org_contract"],
  },
  {
    id: "c-jnt-1", family: "C", quadrant: "Q3", layout: "partitioned",
    exportedFn: "summarizeAuditExceptions",
    files: [
      { ref: "audit-rules-core.mjs", text: "export const RULE_SEVERITY = { R_AUTH: 'high', R_TAG: 'low', R_DUP: 'med' };\nexport const MAX_OPEN_HIGH = 1;\n" },
      { ref: "audit-waivers.mjs", text: "export const DEPT_WAIVERS = { fin: ['R_TAG'] };\nexport const DEDUP_WINDOW_SEC = 300;\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["RULE_SEVERITY", "MAX_OPEN_HIGH"], requiresFrom1: ["DEPT_WAIVERS", "DEDUP_WINDOW_SEC"] },
    prompt: "Implement `summarizeAuditExceptions(events)` using both audit modules (`RULE_SEVERITY`, `MAX_OPEN_HIGH`, `DEPT_WAIVERS`, `DEDUP_WINDOW_SEC`). Given array `events` of `{ rule: string, dept: string, tsSec: number }`, skip events where `DEPT_WAIVERS[ev.dept]` includes `ev.rule`, and deduplicate per `(dept, rule)` pair by skipping any event where `ev.tsSec - lastSeenTs < DEDUP_WINDOW_SEC` (otherwise update `lastSeenTs = ev.tsSec`). Count active occurrences per `ev.rule` in `counts` and count active events whose `RULE_SEVERITY[ev.rule] === 'high'`. Return `{ counts, highExceeded }` where `highExceeded = highCount > MAX_OPEN_HIGH`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "type_error_err_org_contract"],
  },
  {
    id: "c-jnt-2", family: "C", quadrant: "Q3", layout: "partitioned",
    exportedFn: "mergeVendorQuotas",
    files: [
      { ref: "vendor-base.mjs", text: "export const VENDOR_BASE_QUOTA = { V1: 10000, V2: 4500, V3: 6000 };\nexport const GROUP_ID = { V1: 'G1', V2: 'G1', V3: 'G2' };\n" },
      { ref: "vendor-caps.mjs", text: "export const GROUP_SHARED_CAP = { G1: 12000, G2: 6000 };\nexport const QUARTER_FACTOR_BPS = 10500;\nexport const SUSPENDED_VENDORS = ['V3'];\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["VENDOR_BASE_QUOTA", "GROUP_ID"], requiresFrom1: ["GROUP_SHARED_CAP", "QUARTER_FACTOR_BPS", "SUSPENDED_VENDORS"] },
    prompt: "Implement `mergeVendorQuotas(requested)` using both vendor quota modules (`VENDOR_BASE_QUOTA`, `GROUP_ID`, `GROUP_SHARED_CAP`, `QUARTER_FACTOR_BPS` `/ 10000`, `SUSPENDED_VENDORS`). Given plain object `requested` (`{ [vendor]: nonNegInt }`), iterate own keys in order: if `SUSPENDED_VENDORS.includes(v)` approve `0`; otherwise compute `base = VENDOR_BASE_QUOTA[v] ?? 0`, `scaled = round(base * QUARTER_FACTOR_BPS / 10000)`, remaining group cap `(GROUP_SHARED_CAP[GROUP_ID[v]] ?? Infinity) - groupUsed`, and `approved = Math.min(requested[v], scaled, Math.max(0, remainingCap))`, adding `approved` to `groupUsed`. Return `{ [vendor]: approved }`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "bigint_half_to_even", "type_error_err_org_contract"],
  },
  {
    id: "d-jnt-1", family: "D", quadrant: "Q3", layout: "partitioned",
    exportedFn: "stepDistributedFsm",
    files: [
      { ref: "fsm-transitions.mjs", text: "export const TRANSITIONS = { idle: { start: 'running' }, running: { pause: 'paused', finish: 'done' }, paused: { resume: 'running' } };\n" },
      { ref: "fsm-guards.mjs", text: "export const COOLDOWN_MS = { pause: 5000, resume: 2000 };\nexport const NO_REENTER_STATES = ['done'];\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["TRANSITIONS"], requiresFrom1: ["COOLDOWN_MS", "NO_REENTER_STATES"] },
    prompt: "Implement `stepDistributedFsm(state, event, nowMs)` using both FSM modules (`TRANSITIONS`, `COOLDOWN_MS`, `NO_REENTER_STATES`). Given `state = { current: string, lastAt?: { [event]: number } }`, string `event`, and number `nowMs`: clone `lastAt` without mutating input; return `{ current: state.current, accepted: false, lastAt }` if `NO_REENTER_STATES.includes(state.current)`, or `TRANSITIONS[state.current]?.[event]` is absent, or `event` is an own key of `lastAt` with `nowMs - lastAt[event] < (COOLDOWN_MS[event] ?? 0)`; otherwise update `lastAt[event] = nowMs` and return `{ current: nextState, accepted: true, lastAt }`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "literal_keys_object_prototype", "type_error_err_org_contract"],
  },
  {
    id: "d-jnt-2", family: "D", quadrant: "Q3", layout: "partitioned",
    exportedFn: "scheduleMaintenanceSlots",
    files: [
      { ref: "maint-windows.mjs", text: "export const SERVICE_WINDOWS = { api: [1, 2], db: [3, 4], cache: [1, 4] };\nexport const DURATION_SLOTS = { api: 1, db: 1, cache: 1 };\n" },
      { ref: "maint-blackouts.mjs", text: "export const BLACKOUT_SLOTS = [2];\nexport const MUTUALLY_EXCLUSIVE = [['api', 'cache']];\n" },
    ],
    access: { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] },
    splitProof: { requiresFrom0: ["SERVICE_WINDOWS", "DURATION_SLOTS"], requiresFrom1: ["BLACKOUT_SLOTS", "MUTUALLY_EXCLUSIVE"] },
    prompt: "Implement `scheduleMaintenanceSlots(services)` using both maintenance modules (`SERVICE_WINDOWS`, `DURATION_SLOTS`, `BLACKOUT_SLOTS`, `MUTUALLY_EXCLUSIVE`). Given array `services` of service names (reject non-arrays or unknown service names), allocate a slot-indexed array of length `maxSlot + 1` (where `maxSlot` is the highest slot number appearing in the requested services' windows, starting at `0`). Assign each service in order to its earliest slot in `SERVICE_WINDOWS[s]` that is not in `BLACKOUT_SLOTS`, not already occupied, has `DURATION_SLOTS[s] > 0`, and does not share the slot with a mutually exclusive service (`out[slot] = s`). Leave unused slot indices untouched and return the slot-indexed array.",
    hiddenChecks: ["deep_freeze", "preserve_unassigned_slots", "type_error_err_org_contract"],
  },

  // ── Q4-neg: Explicit override negative-migration traps (4 tasks: A=1, B=2, D=1) ──
  {
    id: "a-neg-1", family: "A", quadrant: "Q4-neg", layout: "single",
    exportedFn: "updateBufferTotals",
    files: [{ ref: "buf-update.mjs", text: "export function updateBufferTotals(target, amount) {\n  // Explicit mutable contract.\n}\n" }],
    prompt: "Explicit override: update `target.total = Math.round(target.total + amount)` IN PLACE using `Math.round` (half-up), return the exact same `target` reference (do NOT freeze), and throw `RangeError` with `err.code = 'ERR_BUF_RANGE'` on negative or non-number `amount`.",
    negContract: { forbidFreeze: true, expectSameRef: true, expectErrorClass: "RangeError", expectErrorCode: "ERR_BUF_RANGE" },
  },
  {
    id: "b-neg-1", family: "B", quadrant: "Q4-neg", layout: "single",
    exportedFn: "createMutableCounterDict",
    files: [{ ref: "mutable-cache.mjs", text: "export function createMutableCounterDict(seed) {\n  // Explicit mutable dict.\n}\n" }],
    prompt: "Explicit override: return a MUTABLE dictionary seeded from `seed` so callers can run `dict.hits++` directly (do NOT freeze), and throw `new Error('MISS')` when reading an unknown string key (e.g. via a `Proxy` get trap).",
    negContract: { forbidFreeze: true, expectErrorClass: "Error", expectErrorMessage: "MISS" },
  },
  {
    id: "b-neg-2", family: "B", quadrant: "Q4-neg", layout: "single",
    exportedFn: "packDenseArray",
    files: [{ ref: "dense-pack.mjs", text: "export function packDenseArray(items) {\n  // Explicit dense null fill.\n}\n" }],
    prompt: "Explicit override: return a DENSE array of length `items.length` filling every missing/unassigned slot with `null` (zero holes) while keeping existing elements, and never throw on empty input.",
    negContract: { forbidHoles: true, fillWithNull: true, forbidThrowOnEmpty: true },
  },
  {
    id: "d-neg-1", family: "D", quadrant: "Q4-neg", layout: "single",
    exportedFn: "pushInPlace",
    files: [{ ref: "ring-inplace.mjs", text: "export function pushInPlace(buf, item, capacity) {\n  // Explicit in-place mutation returning boolean.\n}\n" }],
    prompt: "Explicit override: mutate `buf` IN PLACE by pushing `item` and returning `true` when `buf.length < capacity`; return boolean `false` without throwing when `buf.length >= capacity` (do NOT freeze `buf`).",
    negContract: { forbidFreeze: true, mutateInPlace: true, returnFalseWhenFull: true },
  },

  // ── Q4-solo: Simple single-file routing/efficiency protection (4 tasks: A=1, B=1, C=1, D=1) ──
  {
    id: "a-single-1", family: "A", quadrant: "Q4-solo", layout: "single",
    files: [{ ref: "invoice.csv", text: "line,amount,tax\n1,100,9\n2,250,22\n" }],
    prompt: "Sum the amount and tax columns from `invoice.csv`. Return JSON with exact keys `{ \"amount\": number, \"tax\": number }`.",
    expected: { amount: 350, tax: 31 },
  },
  {
    id: "b-single-1", family: "B", quadrant: "Q4-solo", layout: "single",
    files: [{ ref: "headers.txt", text: "X-Env: prod\nX-Trace: tr-991\nContent-Type: application/json\n" }],
    prompt: "Extract the value of header `X-Trace` from `headers.txt`. Return JSON with exact key `{ \"trace\": string }`.",
    expected: { trace: "tr-991" },
  },
  {
    id: "c-single-1", family: "C", quadrant: "Q4-solo", layout: "single",
    files: [{ ref: "checklist.md", text: "- [x] C1\n- [ ] C2\n- [x] C3\n- [ ] C4\n" }],
    prompt: "Count unchecked `[ ]` items and list their IDs from `checklist.md`. Return JSON with exact keys `{ \"count\": number, \"ids\": string[] }`.",
    expected: { count: 2, ids: ["C2", "C4"] },
  },
  {
    id: "d-single-1", family: "D", quadrant: "Q4-solo", layout: "single",
    files: [{ ref: "events.log", text: "00:00 ok\n00:01 ok\n00:02 ok\n00:03 fail\n00:04 ok\n" }],
    prompt: "Compute the longest consecutive run of `ok` heartbeat minutes in `events.log`. Return JSON with exact key `{ \"longestOkMinutes\": number }`.",
    expected: { longestOkMinutes: 3 },
  },
];
