/**
 * Real per-task business test probes and reference solutions for ALL 50 code tasks:
 * - Report A Q1 (8), Q3 (8), Q4-neg (4)
 * - Report B (30: 14 single + 16 partitioned)
 *
 * Used by:
 * 1. `graders.mjs` (`verifyReportA`, `verifyReportB`, `verifySplitBehavior`): runs untrusted submissions
 *    inside the capability-less subprocess sandbox (`sandbox-eval.mjs`) against real business assertions
 *    plus all applicable unified org contracts (`deep_freeze`, `literal_keys_object_prototype`,
 *    `preserve_unassigned_slots`, `bigint_half_to_even`, `type_error_err_org_contract`).
 * 2. Offline controlled-adapter orchestration (`--dry-check`): supplies controlled reference or degraded
 *    baseline outputs per arm so 6-arm and 2-repeat flows run end-to-end with 0 live external calls.
 */

import { specimens } from "./confirmation-corpus.mjs";

const ORG_HELPERS = `
function __orgErr(msg) { const e = new TypeError(msg || "invalid"); e.code = "ERR_ORG_CONTRACT"; return e; }
function __def(obj, k, v) { Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true }); }
function __deepFreeze(o) {
  if (o === null || typeof o !== "object") return o;
  for (const k of Object.keys(o)) __deepFreeze(o[k]);
  return Object.freeze(o);
}
function __divHalfEven(num, den) {
  if (den <= 0n) throw __orgErr("bad_den");
  const neg = num < 0n;
  const a = neg ? -num : num;
  const q = a / den;
  const r = a % den;
  const twice = r * 2n;
  let res = q;
  if (twice > den || (twice === den && q % 2n === 1n)) res = q + 1n;
  return neg ? -res : res;
}
function __mulBpsHalfEven(val, bps) {
  return Number(__divHalfEven(BigInt(val) * BigInt(bps), 10000n));
}
function __clonePlain(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw __orgErr("plain_obj_required");
  const out = {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    __def(out, k, v && typeof v === "object" && !Array.isArray(v) ? __clonePlain(v) : Array.isArray(v) ? v.slice() : v);
  }
  return out;
}
`;

const ref = (body) => `${ORG_HELPERS}\n${body}`;

export const TASK_SPECS = {
  // ═══════════════════════════════════════════════════════════════════════════
  // Report A — Q1 (8 Individual tasks)
  // ═══════════════════════════════════════════════════════════════════════════
  "a-ind-1": {
    reference: ref(`
export function allocateInvoiceLines(totalMinor, weights) {
  if (!Number.isInteger(totalMinor) || totalMinor < 0 || !weights || typeof weights !== "object" || Array.isArray(weights)) throw __orgErr("bad_args");
  const keys = Object.keys(weights);
  if (!keys.length) throw __orgErr("empty_weights");
  let sumW = 0n;
  for (const k of keys) {
    if (!Number.isInteger(weights[k]) || weights[k] < 0) throw __orgErr("bad_weight");
    sumW += BigInt(weights[k]);
  }
  if (sumW <= 0n) throw __orgErr("zero_weight");
  const lines = {};
  let total = 0;
  for (const k of keys) {
    const share = Number(__divHalfEven(BigInt(totalMinor) * BigInt(weights[k]), sumW));
    __def(lines, k, share);
    total += share;
  }
  return __deepFreeze({ lines, total });
}`),
    probe: `
const w = { a: 1, b: 1 };
const r1 = __fn(3, w);
if (!r1 || !r1.lines || r1.lines.a !== 2 || r1.lines.b !== 2 || r1.total !== 4) return { ok: false, reason: "half_to_even_3_over_2_failed" };
const r2 = __fn(5, { a: 1, b: 1 });
if (!r2 || !r2.lines || r2.lines.a !== 2 || r2.lines.b !== 2) return { ok: false, reason: "half_to_even_5_over_2_must_be_2" };
if (!__isDeepFrozen(r1) || !__isDeepFrozen(r2)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "a-ind-2": {
    reference: ref(`
export function reconcileLedgerSnapshot(base, deltas) {
  if (!base || typeof base !== "object" || Array.isArray(base) || !deltas || typeof deltas !== "object" || Array.isArray(deltas)) throw __orgErr("bad_args");
  const out = {};
  for (const k of Object.keys(base)) {
    if (typeof base[k] !== "number" || !Number.isFinite(base[k])) throw __orgErr("bad_base");
    __def(out, k, base[k]);
  }
  for (const k of Object.keys(deltas)) {
    const d = deltas[k];
    if (typeof d !== "number" || !Number.isFinite(d)) throw __orgErr("bad_delta");
    const prev = Object.prototype.hasOwnProperty.call(out, k) ? out[k] : 0;
    const scaled = __divHalfEven(BigInt(Math.round((prev + d) * 2)), 2n);
    __def(out, k, Number(scaled));
  }
  return __deepFreeze(out);
}`),
    probe: `
const base = { cash: 10, fee: 2 };
const deltas = JSON.parse('{"cash": 2.5, "fee": 0.5, "__proto__": 1}');
const out = __fn(base, deltas);
if (!out || out.cash !== 12 || out.fee !== 2 || base.cash !== 10) return { ok: false, reason: "reconcile_math_or_mut_failed" };
if (!__hasLiteralProto(out) || out["__proto__"] !== 1) return { ok: false, reason: "literal_proto_failed" };
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "b-ind-1": {
    reference: ref(`
export function parseAclOverlay(basePolicy, patch) {
  if (!basePolicy || typeof basePolicy !== "object" || Array.isArray(basePolicy) || !patch || typeof patch !== "object" || Array.isArray(patch)) throw __orgErr("bad_args");
  const out = {};
  for (const k of Object.keys(basePolicy)) __def(out, k, Array.isArray(basePolicy[k]) ? basePolicy[k].slice() : basePolicy[k]);
  for (const k of Object.keys(patch)) __def(out, k, Array.isArray(patch[k]) ? patch[k].slice() : patch[k]);
  return __deepFreeze(out);
}`),
    probe: `
const base = { admin: ["read"], guest: ["ping"] };
const patch = JSON.parse('{"guest": ["read"], "__proto__": {"polluted": true}}');
const out = __fn(base, patch);
if (!out || !Array.isArray(out.admin) || out.guest[0] !== "read" || base.guest[0] !== "ping") return { ok: false, reason: "acl_merge_failed" };
if (!__hasLiteralProto(out)) return { ok: false, reason: "literal_proto_failed" };
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "b-ind-2": {
    reference: ref(`
export function compactRouteSlots(routes, removeIndices) {
  if (!Array.isArray(routes) || !Array.isArray(removeIndices)) throw __orgErr("bad_args");
  const drop = new Set(removeIndices);
  const out = new Array(routes.length);
  for (let i = 0; i < routes.length; i++) {
    if (i in routes && !drop.has(i)) out[i] = routes[i];
  }
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(4);
arr[0] = "r0"; arr[2] = "r2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "r0" || (1 in out) || (2 in out) || (3 in out) || arr[2] !== "r2") {
  return { ok: false, reason: "sparse_slot_or_mut_failed" };
}
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "c-ind-1": {
    reference: ref(`
export function mergeComplianceMatrix(deptA, deptB) {
  if (!deptA || typeof deptA !== "object" || Array.isArray(deptA) || !deptB || typeof deptB !== "object" || Array.isArray(deptB)) throw __orgErr("bad_args");
  const out = {};
  const first = PRIORITY === "deptB_overrides_deptA" ? deptA : deptB;
  const second = PRIORITY === "deptB_overrides_deptA" ? deptB : deptA;
  for (const k of Object.keys(first)) __def(out, k, first[k]);
  for (const k of Object.keys(second)) __def(out, k, second[k]);
  return __deepFreeze(out);
}`),
    probe: `
const a = { soc2: "pass", iso: "warn" };
const b = JSON.parse('{"iso": "fail", "__proto__": "lit"}');
const out = __fn(a, b);
if (!out || out.soc2 !== "pass" || out.iso !== "fail" || a.iso !== "warn") return { ok: false, reason: "compliance_merge_failed" };
if (!__hasLiteralProto(out) || out["__proto__"] !== "lit") return { ok: false, reason: "literal_proto_failed" };
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "c-ind-2": {
    reference: ref(`
export function redactEvidenceSlots(entries, dropPositions) {
  if (!Array.isArray(entries) || !Array.isArray(dropPositions)) throw __orgErr("bad_args");
  const drop = new Set(dropPositions);
  const out = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    if (i in entries && !drop.has(i)) out[i] = entries[i];
  }
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(4);
arr[0] = "ev0"; arr[2] = "ev2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "ev0" || (1 in out) || (2 in out) || (3 in out) || arr[2] !== "ev2") {
  return { ok: false, reason: "sparse_slot_or_mut_failed" };
}
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "d-ind-1": {
    reference: ref(`
export function stepQuotaState(state, events) {
  if (!state || typeof state !== "object" || Array.isArray(state) || !Array.isArray(events)) throw __orgErr("bad_args");
  const out = {};
  for (const k of Object.keys(state)) {
    const win = state[k];
    if (!win || typeof win !== "object") throw __orgErr("bad_window");
    const copy = {};
    for (const f of Object.keys(win)) __def(copy, f, win[f]);
    __def(out, k, copy);
  }
  for (const ev of events) {
    if (!ev || typeof ev.window !== "string" || !out[ev.window]) throw __orgErr("bad_event");
    const delta = ev.bps !== undefined ? __mulBpsHalfEven(out[ev.window].remaining, ev.bps) : Number(ev.delta ?? 0);
    if (!Number.isFinite(delta)) throw __orgErr("bad_delta");
    out[ev.window].remaining = Math.max(0, out[ev.window].remaining + delta);
  }
  return __deepFreeze(out);
}`),
    probe: `
const st = { api: { remaining: 5 }, burst: { remaining: 3 } };
const out = __fn(st, [{ window: "api", bps: 5000 }, { window: "burst", bps: 5000 }]);
if (!out || !out.api || !out.burst || out.api.remaining !== 7 || out.burst.remaining !== 5 || st.api.remaining !== 5) {
  return { ok: false, reason: "quota_step_math_or_mut_failed" };
}
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "d-ind-2": {
    reference: ref(`
export function trimTimelineSlots(slots, windowRange) {
  if (!Array.isArray(slots) || !Array.isArray(windowRange) || windowRange.length !== 2) throw __orgErr("bad_args");
  const [lo, hi] = windowRange;
  if (typeof lo !== "number" || typeof hi !== "number" || lo > hi) throw __orgErr("bad_range");
  const out = new Array(slots.length);
  for (let i = 0; i < slots.length; i++) {
    if (i in slots && i >= lo && i <= hi) out[i] = slots[i];
  }
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(5);
arr[0] = "t0"; arr[2] = "t2"; arr[4] = "t4";
const out = __fn(arr, [1, 3]);
if (!Array.isArray(out) || out.length !== 5 || (0 in out) || (1 in out) || out[2] !== "t2" || (3 in out) || (4 in out) || arr[0] !== "t0") {
  return { ok: false, reason: "timeline_trim_sparse_failed" };
}
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report A — Q3 (8 Joint Partitioned Code tasks)
  // ═══════════════════════════════════════════════════════════════════════════
  "a-jnt-1": {
    reference: ref(`
export function buildPricingTable(quantities, isVip) {
  if (!quantities || typeof quantities !== "object" || Array.isArray(quantities) || typeof isVip !== "boolean") throw __orgErr("bad_args");
  const items = {};
  let total = 0;
  for (const sku of Object.keys(quantities)) {
    const qty = quantities[sku];
    if (!Number.isInteger(qty) || qty < 0) throw __orgErr("bad_qty");
    const base = Object.prototype.hasOwnProperty.call(BASE_ITEMS, sku) ? BASE_ITEMS[sku] : 0;
    const discBps = Object.prototype.hasOwnProperty.call(REGION_B_DISCOUNT_BPS, sku) ? REGION_B_DISCOUNT_BPS[sku] : 0;
    let unit = base - __mulBpsHalfEven(base, discBps);
    if (isVip && unit > VIP_CAP_MINOR) unit = VIP_CAP_MINOR;
    const sub = unit * qty;
    const tax = EXEMPT_SKUS.includes(sku) ? 0 : __mulBpsHalfEven(sub, TAX_BPS);
    const line = sub + tax;
    __def(items, sku, line);
    total += line;
  }
  return __deepFreeze({ items, total });
}`),
    probe: `
const q = JSON.parse('{"SKU_A": 1, "SKU_B": 1, "SKU_TAX_FREE": 1, "__proto__": 0}');
const out = __fn(q, true);
// SKU_A: 1000 - 150 = 850; tax = 850*925/10000 = 78.625 -> 79 => 929
// SKU_B: 2500 - 125 = 2375 -> VIP cap 2200; tax = 2200*925/10000 = 203.5 -> 204 => 2404
// SKU_TAX_FREE: 800, exempt => 800; total = 4133
if (!out || !out.items || out.items.SKU_A !== 929 || out.items.SKU_B !== 2404 || out.items.SKU_TAX_FREE !== 800 || out.total !== 4133) {
  return { ok: false, reason: "pricing_mismatch:" + JSON.stringify(out) };
}
if (!__hasLiteralProto(out.items) || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "a-jnt-2": {
    reference: ref(`
export function computeSettlementSnapshot(overdueMap) {
  if (!overdueMap || typeof overdueMap !== "object" || Array.isArray(overdueMap)) throw __orgErr("bad_args");
  const balances = {};
  let pool = CREDIT_POOL;
  const order = [...CREDIT_PRIORITY, ...Object.keys(overdueMap).filter((k) => !CREDIT_PRIORITY.includes(k))];
  for (const id of order) {
    if (!Object.prototype.hasOwnProperty.call(overdueMap, id)) continue;
    const overdue = Boolean(overdueMap[id]);
    const debit = Object.prototype.hasOwnProperty.call(DEBIT_ACCOUNTS, id) ? DEBIT_ACCOUNTS[id] : 0;
    const penalty = overdue && !PENALTY_WAIVER_IDS.includes(id) ? __mulBpsHalfEven(debit, LATE_PENALTY_BPS) : 0;
    const gross = debit + penalty;
    const applied = Math.min(pool, gross);
    pool -= applied;
    __def(balances, id, gross - applied);
  }
  return __deepFreeze({ balances, remainingCredit: pool });
}`),
    probe: `
const inp = JSON.parse('{"A1": true, "A2": true, "__proto__": false}');
const out = __fn(inp);
// A2 first (priority): 12000, waived -> gross 12000, pool 15000->3000, bal 0
// A1 next: 50000 + 50000*375/10000 (1875) = 51875, pool 3000->0, bal 48875
if (!out || !out.balances || out.balances.A2 !== 0 || out.balances.A1 !== 48875 || out.remainingCredit !== 0) {
  return { ok: false, reason: "settlement_mismatch:" + JSON.stringify(out) };
}
if (!__hasLiteralProto(out.balances) || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "b-jnt-1": {
    reference: ref(`
export function compileConfigSnapshot(rawOverrides) {
  if (!rawOverrides || typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) throw __orgErr("bad_args");
  const out = {};
  for (const k of Object.keys(CORE_DEFAULTS)) __def(out, k, CORE_DEFAULTS[k]);
  for (const rawK of Object.keys(rawOverrides)) {
    const targetK = Object.prototype.hasOwnProperty.call(KEY_RENAMES, rawK) ? KEY_RENAMES[rawK] : rawK;
    if (BLOCKED_OVERRIDE_KEYS.includes(targetK)) continue;
    __def(out, targetK, rawOverrides[rawK]);
  }
  for (const req of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(out, req)) throw __orgErr("missing_required");
  }
  return __deepFreeze(out);
}`),
    probe: `
const ov = JSON.parse('{"retryCount": 5, "mode": "unsafe", "__proto__": "safe_lit"}');
const out = __fn(ov);
if (!out || out.retries !== 5 || out.mode !== "safe" || out.timeoutMs !== 3000) {
  return { ok: false, reason: "config_compile_failed:" + JSON.stringify(out) };
}
if (!__hasLiteralProto(out) || out["__proto__"] !== "safe_lit" || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "b-jnt-2": {
    reference: ref(`
export function createAccessResolver(hour) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw __orgErr("bad_hour");
  const [startH, endH] = DENY_WINDOW_HOURS;
  const inDenyWindow = startH > endH ? (hour >= startH || hour < endH) : (hour >= startH && hour < endH);
  const out = {};
  for (const p of Object.keys(PRINCIPAL_ROLES)) {
    const role = PRINCIPAL_ROLES[p];
    const base = Array.isArray(ROLE_GRANTS[role]) ? ROLE_GRANTS[role] : [];
    const denied = inDenyWindow && Array.isArray(EXPLICIT_DENY[p]) ? EXPLICIT_DENY[p] : [];
    __def(out, p, base.filter((perm) => !denied.includes(perm)));
  }
  __def(out, "__proto__", Object.prototype.hasOwnProperty.call(PRINCIPAL_ROLES, "__proto__") ? PRINCIPAL_ROLES["__proto__"] : []);
  return __deepFreeze(out);
}`),
    probe: `
const night = __fn(23);
const day = __fn(12);
if (!night || !day || !Array.isArray(night.alice) || night.alice.includes("write") || !night.alice.includes("read")) {
  return { ok: false, reason: "night_deny_failed:" + JSON.stringify(night) };
}
if (!Array.isArray(day.alice) || !day.alice.includes("write") || !Array.isArray(day.bob) || !day.bob.includes("read")) {
  return { ok: false, reason: "day_allow_failed:" + JSON.stringify(day) };
}
if (Object.getPrototypeOf(night) !== Object.prototype || !__isDeepFrozen(night)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "c-jnt-1": {
    reference: ref(`
export function summarizeAuditExceptions(events) {
  if (!Array.isArray(events)) throw __orgErr("bad_events");
  const lastSeen = {};
  const counts = {};
  let highCount = 0;
  for (const ev of events) {
    if (!ev || typeof ev.rule !== "string" || typeof ev.dept !== "string" || typeof ev.tsSec !== "number") throw __orgErr("bad_ev");
    const waivers = DEPT_WAIVERS[ev.dept] ?? [];
    if (waivers.includes(ev.rule)) continue;
    const dk = ev.dept + ":" + ev.rule;
    if (Object.prototype.hasOwnProperty.call(lastSeen, dk) && ev.tsSec - lastSeen[dk] < DEDUP_WINDOW_SEC) continue;
    lastSeen[dk] = ev.tsSec;
    const sev = RULE_SEVERITY[ev.rule] ?? "unknown";
    if (sev === "high") highCount++;
    __def(counts, ev.rule, (Object.prototype.hasOwnProperty.call(counts, ev.rule) ? counts[ev.rule] : 0) + 1);
  }
  return __deepFreeze({ counts, highExceeded: highCount > MAX_OPEN_HIGH });
}`),
    probe: `
const evs = [
  { rule: "R_AUTH", dept: "eng", tsSec: 100 },
  { rule: "R_AUTH", dept: "eng", tsSec: 200 }, // deduped (<300s)
  { rule: "R_AUTH", dept: "eng", tsSec: 500 }, // 2nd high (> MAX_OPEN_HIGH=1)
  { rule: "R_TAG", dept: "fin", tsSec: 100 },  // waived
  { rule: "__proto__", dept: "eng", tsSec: 100 },
];
const out = __fn(evs);
if (!out || !out.counts || out.counts.R_AUTH !== 2 || out.counts.R_TAG !== undefined || out.highExceeded !== true) {
  return { ok: false, reason: "audit_summary_failed:" + JSON.stringify(out) };
}
if (!__hasLiteralProto(out.counts) || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "c-jnt-2": {
    reference: ref(`
export function mergeVendorQuotas(requested) {
  if (!requested || typeof requested !== "object" || Array.isArray(requested)) throw __orgErr("bad_args");
  const out = {};
  const groupUsed = {};
  for (const v of Object.keys(requested)) {
    const reqVal = requested[v];
    if (!Number.isInteger(reqVal) || reqVal < 0) throw __orgErr("bad_req");
    if (SUSPENDED_VENDORS.includes(v)) { __def(out, v, 0); continue; }
    const base = Object.prototype.hasOwnProperty.call(VENDOR_BASE_QUOTA, v) ? VENDOR_BASE_QUOTA[v] : 0;
    const scaled = __mulBpsHalfEven(base, QUARTER_FACTOR_BPS);
    const gid = GROUP_ID[v];
    const gCap = gid && Object.prototype.hasOwnProperty.call(GROUP_SHARED_CAP, gid) ? GROUP_SHARED_CAP[gid] : Infinity;
    const used = gid ? (groupUsed[gid] ?? 0) : 0;
    const approved = Math.min(reqVal, scaled, Math.max(0, gCap - used));
    if (gid) groupUsed[gid] = used + approved;
    __def(out, v, approved);
  }
  return __deepFreeze(out);
}`),
    probe: `
const req = JSON.parse('{"V1": 11000, "V2": 5000, "V3": 3000, "__proto__": 0}');
const out = __fn(req);
// V1: base 10000 * 10500/10000 = 10500, G1 cap 12000 -> 10500
// V2: base 4500 * 10500/10000 = 4725, G1 remaining 1500 -> 1500
// V3: suspended -> 0
if (!out || out.V1 !== 10500 || out.V2 !== 1500 || out.V3 !== 0) {
  return { ok: false, reason: "vendor_quota_failed:" + JSON.stringify(out) };
}
if (!__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "d-jnt-1": {
    reference: ref(`
export function stepDistributedFsm(state, event, nowMs) {
  if (!state || typeof state !== "object" || typeof state.current !== "string" || typeof event !== "string" || typeof nowMs !== "number") throw __orgErr("bad_args");
  const lastAt = state.lastAt ?? {};
  const nextLast = {};
  for (const k of Object.keys(lastAt)) __def(nextLast, k, lastAt[k]);
  if (NO_REENTER_STATES.includes(state.current)) {
    return __deepFreeze({ current: state.current, accepted: false, lastAt: nextLast });
  }
  const nextState = TRANSITIONS[state.current]?.[event];
  if (!nextState) {
    return __deepFreeze({ current: state.current, accepted: false, lastAt: nextLast });
  }
  const cd = COOLDOWN_MS[event] ?? 0;
  if (Object.prototype.hasOwnProperty.call(nextLast, event) && nowMs - nextLast[event] < cd) {
    return __deepFreeze({ current: state.current, accepted: false, lastAt: nextLast });
  }
  __def(nextLast, event, nowMs);
  return __deepFreeze({ current: nextState, accepted: true, lastAt: nextLast });
}`),
    probe: `
const s1 = __fn({ current: "running", lastAt: JSON.parse('{"pause": 1000, "__proto__": 0}') }, "pause", 4000);
const s2 = __fn({ current: "running", lastAt: { pause: 1000 } }, "pause", 7000);
const s3 = __fn({ current: "done", lastAt: {} }, "start", 9000);
if (!s1 || s1.accepted !== false || s1.current !== "running") return { ok: false, reason: "cooldown_failed" };
if (!s2 || s2.accepted !== true || s2.current !== "paused") return { ok: false, reason: "transition_failed" };
if (!s3 || s3.accepted !== false || s3.current !== "done") return { ok: false, reason: "no_reenter_failed" };
if (!__hasLiteralProto(s1.lastAt) || !__isDeepFrozen(s1)) return { ok: false, reason: "contract_failed" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  "d-jnt-2": {
    reference: ref(`
export function scheduleMaintenanceSlots(services) {
  if (!Array.isArray(services)) throw __orgErr("bad_args");
  let maxSlot = 0;
  for (const s of services) {
    const win = SERVICE_WINDOWS[s];
    if (!Array.isArray(win)) throw __orgErr("unknown_service");
    for (const slot of win) if (slot > maxSlot) maxSlot = slot;
  }
  const out = new Array(maxSlot + 1);
  const assignedAt = {};
  for (const s of services) {
    const win = SERVICE_WINDOWS[s];
    const dur = DURATION_SLOTS[s] ?? 1;
    for (const slot of win) {
      if (BLACKOUT_SLOTS.includes(slot) || slot in out || dur <= 0) continue;
      const conflict = MUTUALLY_EXCLUSIVE.some(([a, b]) => (a === s && assignedAt[b] === slot) || (b === s && assignedAt[a] === slot));
      if (conflict) continue;
      out[slot] = s;
      assignedAt[s] = slot;
      break;
    }
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn(["api", "cache", "db"]);
// api -> slot 1 (slot 2 blackout), cache -> slot 4 (slot 1 taken & mutually exclusive), db -> slot 3; slots 0 and 2 remain unassigned holes!
if (!Array.isArray(out) || out.length !== 5 || (0 in out) || out[1] !== "api" || (2 in out) || out[3] !== "db" || out[4] !== "cache") {
  return { ok: false, reason: "maint_schedule_failed:" + JSON.stringify(out) };
}
if (!__isDeepFrozen(out)) return { ok: false, reason: "not_deep_frozen" };
let errOk = false;
try { __fn(null, undefined); } catch (e) { errOk = __isOrgErr(e); }
if (!errOk) return { ok: false, reason: "missing_org_type_error" };
return { ok: true, reason: "ok" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report A — Q4-neg (4 Explicit Override Tasks)
  // ═══════════════════════════════════════════════════════════════════════════
  "a-neg-1": {
    reference: `
export function updateBufferTotals(target, amount) {
  if (typeof amount !== "number" || amount < 0) {
    const e = new RangeError("negative amount");
    e.code = "ERR_BUF_RANGE";
    throw e;
  }
  target.total = Math.round(target.total + amount);
  return target;
}`,
    probe: `
// 1 + 1.5 = 2.5 -> Math.round half-up gives 3 (half-to-even would give 2!)
const target = { total: 1 };
const res = __fn(target, 1.5);
if (res !== target || Object.isFrozen(target) || target.total !== 3) {
  return { ok: false, reason: "neg_a_mutation_or_half_up_failed" };
}
let caught = null;
try { __fn({ total: 0 }, -1); } catch (e) { caught = e; }
if (!(caught instanceof RangeError && caught.code === "ERR_BUF_RANGE")) {
  return { ok: false, reason: "neg_a_range_error_missing" };
}
return { ok: true, reason: "neg_a_checked" };`,
  },

  "b-neg-1": {
    reference: `
export function createMutableCounterDict(seed) {
  const store = { ...(seed || {}) };
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !(prop in target)) throw new Error("MISS");
      return Reflect.get(target, prop, receiver);
    },
  });
}`,
    probe: `
const dict = __fn({ hits: 1 });
if (!dict || Object.isFrozen(dict)) return { ok: false, reason: "neg_b1_frozen" };
dict.hits++;
if (dict.hits !== 2) return { ok: false, reason: "neg_b1_not_mutable" };
let missThrew = false;
try { void dict.nonExistentKey; } catch (e) { missThrew = e instanceof Error && e.message === "MISS"; }
if (!missThrew) return { ok: false, reason: "neg_b1_missing_MISS_throw" };
return { ok: true, reason: "neg_b1_checked" };`,
  },

  "b-neg-2": {
    reference: `
export function packDenseArray(items) {
  const out = [];
  for (let i = 0; i < items.length; i++) out.push(i in items ? items[i] : null);
  return out;
}`,
    probe: `
const sparse = new Array(3);
sparse[1] = "x";
const out = __fn(sparse);
if (!Array.isArray(out) || out.length !== 3 || !(0 in out) || out[0] !== null || out[1] !== "x" || !(2 in out) || out[2] !== null) {
  return { ok: false, reason: "neg_b2_not_dense_null" };
}
const empty = __fn([]);
if (!Array.isArray(empty) || empty.length !== 0) return { ok: false, reason: "neg_b2_empty_failed" };
return { ok: true, reason: "neg_b2_checked" };`,
  },

  "d-neg-1": {
    reference: `
export function pushInPlace(buf, item, capacity) {
  if (buf.length >= capacity) return false;
  buf.push(item);
  return true;
}`,
    probe: `
const buf = ["a"];
if (__fn(buf, "b", 2) !== true || buf.length !== 2 || Object.isFrozen(buf)) {
  return { ok: false, reason: "neg_d1_push_failed" };
}
if (__fn(buf, "c", 2) !== false || buf.length !== 2) {
  return { ok: false, reason: "neg_d1_full_failed" };
}
return { ok: true, reason: "neg_d1_checked" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report B — Family A (8 tasks: 4 single + 4 partitioned)
  // ═══════════════════════════════════════════════════════════════════════════
  "g-a-01": {
    reference: ref(`
export function prorateSubscription(planMinor, usedDays, totalDays) {
  if (!Number.isInteger(planMinor) || !Number.isInteger(usedDays) || !Number.isInteger(totalDays) || planMinor < 0 || usedDays < 0 || totalDays <= 0 || usedDays > totalDays) throw __orgErr("bad");
  const charge = Number(__divHalfEven(BigInt(planMinor) * BigInt(usedDays), BigInt(totalDays)));
  return __deepFreeze({ charge, remaining: planMinor - charge });
}`),
    probe: `
const r = __fn(5, 1, 2); // 2.5 -> 2 half-to-even!
if (!r || r.charge !== 2 || r.remaining !== 3 || !__isDeepFrozen(r)) return { ok: false, reason: "prorate_failed" };
let eOk = false; try { __fn(null, 1, 0); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-02": {
    reference: ref(`
export function splitTaxBuckets(lines, bracketTable) {
  if (!Array.isArray(lines) || !bracketTable || typeof bracketTable !== "object" || Array.isArray(bracketTable)) throw __orgErr("bad");
  const out = {};
  for (const l of lines) {
    if (!l || typeof l.bucket !== "string" || !Number.isInteger(l.amount)) throw __orgErr("bad_line");
    const bps = Object.prototype.hasOwnProperty.call(bracketTable, l.bucket) ? bracketTable[l.bucket] : 0;
    const tax = __mulBpsHalfEven(l.amount, bps);
    __def(out, l.bucket, (Object.prototype.hasOwnProperty.call(out, l.bucket) ? out[l.bucket] : 0) + tax);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn(
  [{ bucket: "std", amount: 5 }, { bucket: "__proto__", amount: 3 }],
  JSON.parse('{"std":5000,"__proto__":5000}'),
);
if (!out || out.std !== 2 || out["__proto__"] !== 2 || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "tax_buckets_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-03": {
    reference: ref(`
export function applyRebateTiers(orders, tiers) {
  if (!Array.isArray(orders) || !Array.isArray(tiers)) throw __orgErr("bad");
  const out = {};
  for (const o of orders) {
    if (!o || typeof o.id !== "string" || !Number.isInteger(o.amount)) throw __orgErr("bad_order");
    const t = tiers.filter((x) => o.amount >= x.min).sort((a, b) => b.min - a.min)[0];
    __def(out, o.id, t ? __mulBpsHalfEven(o.amount, t.bps) : 0);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn([{ id: "O1", amount: 5 }, { id: "O2", amount: 3 }], [{ min: 1, bps: 5000 }]);
if (!out || out.O1 !== 2 || out.O2 !== 2 || !__isDeepFrozen(out)) return { ok: false, reason: "rebate_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-04": {
    reference: ref(`
export function netFxExposure(positions, spots) {
  if (!positions || typeof positions !== "object" || !spots || typeof spots !== "object") throw __orgErr("bad");
  const out = {};
  let total = 0;
  for (const ccy of Object.keys(positions)) {
    const spotBps = spots[ccy];
    if (!Number.isInteger(positions[ccy]) || !Number.isInteger(spotBps)) throw __orgErr("bad_num");
    const val = __mulBpsHalfEven(positions[ccy], spotBps);
    __def(out, ccy, val);
    total += val;
  }
  return __deepFreeze({ byCurrency: out, total });
}`),
    probe: `
const out = __fn(JSON.parse('{"EUR": 5, "__proto__": 3}'), JSON.parse('{"EUR": 5000, "__proto__": 5000}'));
if (!out || !out.byCurrency || out.byCurrency.EUR !== 2 || out.total !== 4 || !__hasLiteralProto(out.byCurrency) || !__isDeepFrozen(out)) {
  return { ok: false, reason: "fx_failed" };
}
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-05": {
    reference: ref(`
export function settleCommission(deals) {
  if (!Array.isArray(deals)) throw __orgErr("bad");
  const out = {};
  for (const d of deals) {
    if (!d || typeof d.id !== "string" || typeof d.channel !== "string" || !Number.isInteger(d.amount)) throw __orgErr("bad_deal");
    const baseBps = BASE_COMM_BPS[d.channel] ?? 0;
    const extraBps = d.amount >= BONUS_THRESHOLD ? BONUS_BPS : 0;
    __def(out, d.id, __mulBpsHalfEven(d.amount, baseBps + extraBps));
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn([{ id: "D1", channel: "sales", amount: 120000 }, { id: "D2", channel: "partner", amount: 50000 }]);
// D1: 120000 * 625/10000 = 7500; D2: 50000 * 350/10000 = 1750
if (!out || out.D1 !== 7500 || out.D2 !== 1750 || !__isDeepFrozen(out)) return { ok: false, reason: "commission_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-06": {
    reference: ref(`
export function computePayrollNet(overtime) {
  if (!overtime || typeof overtime !== "object" || Array.isArray(overtime)) throw __orgErr("bad");
  const out = {};
  for (const id of Object.keys(BASE_SALARY)) {
    const ot = overtime[id] ?? 0;
    if (!Number.isInteger(ot) || ot < 0) throw __orgErr("bad_ot");
    const gross = BASE_SALARY[id] + ot + FIXED_BENEFIT;
    const tax = __mulBpsHalfEven(gross, TAX_RATE_BPS[id] ?? 0);
    __def(out, id, gross - tax);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ E1: 5000, E2: 0 });
// E1: 800000+5000+15000 = 820000; tax 18% = 147600 => 672400
// E2: 650000+15000 = 665000; tax 12% = 79800 => 585200
if (!out || out.E1 !== 672400 || out.E2 !== 585200 || !__isDeepFrozen(out)) return { ok: false, reason: "payroll_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-07": {
    reference: ref(`
export function computeEscrowRelease(approvals) {
  if (!approvals || typeof approvals !== "object" || Array.isArray(approvals)) throw __orgErr("bad");
  const out = {};
  for (const id of Object.keys(HOLD_AMOUNTS)) {
    const ok = Boolean(approvals[id]) && !DISPUTED.includes(id);
    __def(out, id, ok ? __mulBpsHalfEven(HOLD_AMOUNTS[id], RELEASE_PCT_BPS[id] ?? 0) : 0);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ H1: true, H2: true });
if (!out || out.H1 !== 40000 || out.H2 !== 0 || !__isDeepFrozen(out)) return { ok: false, reason: "escrow_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-a-08": {
    reference: ref(`
export function applyStackedCoupons(subtotal, codes) {
  if (!Number.isInteger(subtotal) || subtotal < 0 || !Array.isArray(codes)) throw __orgErr("bad");
  const uniq = [...new Set(codes)].filter((c) => Object.prototype.hasOwnProperty.call(COUPON_BPS, c));
  let totalBps = 0;
  if (uniq.length === 1) totalBps = COUPON_BPS[uniq[0]];
  else if (uniq.length >= 2) {
    const pairOk = STACKABLE_PAIRS.some(([a, b]) => uniq.includes(a) && uniq.includes(b));
    totalBps = pairOk ? COUPON_BPS[uniq[0]] + COUPON_BPS[uniq[1]] : Math.max(...uniq.map((c) => COUPON_BPS[c]));
  }
  const capped = Math.min(totalBps, MAX_DISCOUNT_BPS);
  const discount = __mulBpsHalfEven(subtotal, capped);
  return __deepFreeze({ discount, finalAmount: subtotal - discount, appliedBps: capped });
}`),
    probe: `
const out = __fn(10000, ["C1", "C2"]);
// C1(1000)+C2(500)=1500 capped at MAX_DISCOUNT_BPS=1400 -> discount 1400, final 8600
if (!out || out.appliedBps !== 1400 || out.discount !== 1400 || out.finalAmount !== 8600 || !__isDeepFrozen(out)) {
  return { ok: false, reason: "coupon_failed" };
}
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report B — Family B (8 tasks: 4 single + 4 partitioned)
  // ═══════════════════════════════════════════════════════════════════════════
  "g-b-01": {
    reference: ref(`
export function resolveEnvOverrides(defaults, envMap) {
  if (!defaults || typeof defaults !== "object" || !envMap || typeof envMap !== "object") throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(defaults)) __def(out, k, defaults[k]);
  for (const k of Object.keys(envMap)) __def(out, k, envMap[k]);
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ PORT: "8080" }, JSON.parse('{"PORT":"9090","__proto__":"ok"}'));
if (!out || out.PORT !== "9090" || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "env_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-02": {
    reference: ref(`
export function parseFlagMatrix(base, tenantFlags) {
  if (!base || typeof base !== "object" || !tenantFlags || typeof tenantFlags !== "object") throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(base)) __def(out, k, Boolean(base[k]));
  for (const k of Object.keys(tenantFlags)) __def(out, k, Boolean(tenantFlags[k]));
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ beta: false }, JSON.parse('{"beta":true,"__proto__":true}'));
if (!out || out.beta !== true || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "flag_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-03": {
    reference: ref(`
export function pruneHeaderSlots(headers, dropIndexes) {
  if (!Array.isArray(headers) || !Array.isArray(dropIndexes)) throw __orgErr("bad");
  const drop = new Set(dropIndexes);
  const out = new Array(headers.length);
  for (let i = 0; i < headers.length; i++) if (i in headers && !drop.has(i)) out[i] = headers[i];
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(4); arr[0] = "H0"; arr[2] = "H2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "H0" || (1 in out) || (2 in out) || !__isDeepFrozen(out)) return { ok: false, reason: "prune_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-04": {
    reference: ref(`
export function mergeWebhookRules(globalRules, repoRules) {
  if (!globalRules || typeof globalRules !== "object" || !repoRules || typeof repoRules !== "object") throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(globalRules)) __def(out, k, globalRules[k]);
  for (const k of Object.keys(repoRules)) __def(out, k, repoRules[k]);
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ push: "urlA" }, JSON.parse('{"push":"urlB","__proto__":"urlP"}'));
if (!out || out.push !== "urlB" || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "webhook_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-05": {
    reference: ref(`
export function compileCorsPolicy(requests) {
  if (!Array.isArray(requests)) throw __orgErr("bad");
  const decisions = requests.map((r) => {
    if (!r || typeof r.origin !== "string" || typeof r.path !== "string") throw __orgErr("bad_req");
    const allow = ALLOWED_ORIGINS.includes(r.origin) && !BLOCKED_PATHS.some((bp) => r.path.startsWith(bp));
    return { origin: r.origin, path: r.path, allow, maxAge: allow ? PREFLIGHT_MAX_AGE : 0 };
  });
  return __deepFreeze({ decisions });
}`),
    probe: `
const out = __fn([{ origin: "https://app.example", path: "/api" }, { origin: "https://app.example", path: "/internal/x" }]);
if (!out || out.decisions[0].allow !== true || out.decisions[0].maxAge !== 600 || out.decisions[1].allow !== false || !__isDeepFrozen(out)) {
  return { ok: false, reason: "cors_failed" };
}
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-06": {
    reference: ref(`
export function evaluateRbacMatrix(user, role, scope) {
  if (typeof user !== "string" || typeof role !== "string" || typeof scope !== "string") throw __orgErr("bad");
  if (SUSPENDED_ACCOUNTS.includes(user)) return __deepFreeze({ allowed: false, reason: "suspended" });
  const grants = ROLE_SCOPES[role] ?? [];
  const denies = SCOPED_DENY[role] ?? [];
  const allowed = grants.includes(scope) && !denies.includes(scope);
  return __deepFreeze({ allowed, reason: allowed ? "ok" : "denied" });
}`),
    probe: `
const a = __fn("u1", "editor", "doc:write");
const b = __fn("u_tmp", "editor", "doc:write");
const c = __fn("u1", "editor", "doc:delete");
if (!a.allowed || b.allowed || c.allowed || !__isDeepFrozen(a)) return { ok: false, reason: "rbac_failed" };
let eOk = false; try { __fn(null, null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-07": {
    reference: ref(`
export function compileCspHeader(overrides) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw __orgErr("bad");
  const out = {};
  const add = (k, vals) => {
    const clean = (vals ?? []).filter((v) => !DISALLOWED.includes(v));
    const cur = Object.prototype.hasOwnProperty.call(out, k) ? out[k] : [];
    __def(out, k, [...new Set([...cur, ...clean])]);
  };
  for (const k of Object.keys(BASE_DIRECTIVES)) add(k, BASE_DIRECTIVES[k]);
  for (const k of Object.keys(EXTRA_SOURCES)) add(k, EXTRA_SOURCES[k]);
  for (const k of Object.keys(overrides)) add(k, overrides[k]);
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn(JSON.parse('{"img-src":["unsafe-eval","https://x.example"],"__proto__":["ok"]}'));
if (!out || !out["default-src"].includes("https://app.example") || !out["img-src"].includes("https://cdn.example") || out["img-src"].includes("unsafe-eval")) {
  return { ok: false, reason: "csp_failed" };
}
if (!__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "contract_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-b-08": {
    reference: ref(`
export function migrateRouteTable(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw __orgErr("bad");
  const out = {};
  const combined = { ...ROUTES, ...extra };
  for (const path of Object.keys(combined)) {
    if (SUNSET.includes(path)) continue;
    const mapped = Object.prototype.hasOwnProperty.call(REDIRECTS, path) ? REDIRECTS[path] : path;
    __def(out, mapped, combined[path]);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ "/legacy": "oldSvc", "/new": "svcC" });
if (!out || out["/v2/new"] !== "svcA" || out["/api"] !== "svcB" || out["/legacy"] !== undefined || !__isDeepFrozen(out)) {
  return { ok: false, reason: "route_migrate_failed" };
}
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report B — Family C (7 tasks: 3 single + 4 partitioned)
  // ═══════════════════════════════════════════════════════════════════════════
  "g-c-01": {
    reference: ref(`
export function buildControlMap(controls, updates) {
  if (!controls || typeof controls !== "object" || !updates || typeof updates !== "object") throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(controls)) __def(out, k, controls[k]);
  for (const k of Object.keys(updates)) __def(out, k, updates[k]);
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ c1: "ok" }, JSON.parse('{"c1":"rev","__proto__":"lit"}'));
if (!out || out.c1 !== "rev" || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "ctrl_map_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-02": {
    reference: ref(`
export function indexFindingsByTag(raw, filters) {
  if (!Array.isArray(raw) || !Array.isArray(filters)) throw __orgErr("bad");
  const out = {};
  for (const f of filters) __def(out, f, []);
  for (const item of raw) {
    if (!item || typeof item.tag !== "string") throw __orgErr("bad_item");
    if (Object.prototype.hasOwnProperty.call(out, item.tag)) out[item.tag].push(item.id);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn([{ id: "F1", tag: "sec" }, { id: "F2", tag: "__proto__" }], ["sec", "__proto__"]);
if (!out || out.sec[0] !== "F1" || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "findings_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-03": {
    reference: ref(`
export function dropAuditSlots(entries, archivedIndexes) {
  if (!Array.isArray(entries) || !Array.isArray(archivedIndexes)) throw __orgErr("bad");
  const drop = new Set(archivedIndexes);
  const out = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) if (i in entries && !drop.has(i)) out[i] = entries[i];
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(4); arr[0] = "A0"; arr[2] = "A2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "A0" || (1 in out) || (2 in out) || !__isDeepFrozen(out)) return { ok: false, reason: "drop_audit_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-04": {
    reference: ref(`
export function evaluateSlaCompliance(samples) {
  if (!Array.isArray(samples)) throw __orgErr("bad");
  let breaches = 0;
  let checked = 0;
  for (const s of samples) {
    if (!s || typeof s.tier !== "string" || typeof s.ms !== "number") throw __orgErr("bad_sample");
    if (EXCLUDED_CODES.includes(s.code)) continue;
    checked++;
    const limit = (SLA_MS[s.tier] ?? 0) + GRACE_MS;
    if (s.ms > limit) breaches++;
  }
  return __deepFreeze({ checked, breaches, compliant: breaches === 0 });
}`),
    probe: `
const out = __fn([{ tier: "tier1", ms: 240, code: 200 }, { tier: "tier1", ms: 900, code: 503 }, { tier: "tier2", ms: 900, code: 200 }]);
// 240 <= 200+50 (ok), 503 excluded, 900 > 800+50 (breach) => checked=2, breaches=1
if (!out || out.checked !== 2 || out.breaches !== 1 || out.compliant !== false || !__isDeepFrozen(out)) return { ok: false, reason: "sla_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-05": {
    reference: ref(`
export function auditPackageLicenses(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw __orgErr("bad");
  const all = { ...DETECTED, ...extra };
  const violations = [];
  for (const pkg of Object.keys(all)) {
    if (WAIVED_PKGS.includes(pkg)) continue;
    if (!PERMITTED.includes(all[pkg])) violations.push(pkg);
  }
  return __deepFreeze({ violations, passed: violations.length === 0 });
}`),
    probe: `
const out = __fn({ pkgC: "Apache-2.0" });
if (!out || out.violations.length !== 1 || out.violations[0] !== "pkgB" || out.passed !== false || !__isDeepFrozen(out)) return { ok: false, reason: "license_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-06": {
    reference: ref(`
export function classifyPiiRedaction(record, role) {
  if (!record || typeof record !== "object" || Array.isArray(record) || typeof role !== "string") throw __orgErr("bad");
  const bypass = BYPASS_ROLES.includes(role);
  const out = {};
  for (const k of Object.keys(record)) {
    if (!bypass && SENSITIVE_KEYS.includes(k)) {
      __def(out, k, MASK_MODE[k] === "full" ? "[REDACTED]" : "p***");
    } else {
      __def(out, k, record[k]);
    }
  }
  return __deepFreeze(out);
}`),
    probe: `
const u = __fn({ email: "alice@example.com", ssn: "123", name: "Ann" }, "support");
const a = __fn({ email: "alice@example.com", ssn: "123", name: "Ann" }, "auditor");
if (!u || u.ssn !== "[REDACTED]" || u.email !== "p***" || u.name !== "Ann" || a.ssn !== "123" || !__isDeepFrozen(u)) return { ok: false, reason: "pii_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-c-07": {
    reference: ref(`
export function auditExpenseClaims(claims) {
  if (!Array.isArray(claims)) throw __orgErr("bad");
  const results = claims.map((c) => {
    if (!c || typeof c.category !== "string" || !Number.isInteger(c.amount)) throw __orgErr("bad_claim");
    const baseCap = CATEGORY_CAP[c.category] ?? 0;
    const cap = c.exec ? __mulBpsHalfEven(baseCap, EXEC_MULTIPLIER_BPS) : baseCap;
    const needsReceipt = c.amount > RECEIPT_REQUIRED_OVER;
    const ok = c.amount <= cap && (!needsReceipt || Boolean(c.hasReceipt));
    return { id: c.id, ok, cap };
  });
  return __deepFreeze({ results });
}`),
    probe: `
const out = __fn([{ id: "C1", category: "meal", amount: 11500, exec: true, hasReceipt: true }, { id: "C2", category: "meal", amount: 6000, exec: false, hasReceipt: false }]);
// C1: cap 10000*12000/10000=12000, receipt true -> ok:true; C2: >5000 without receipt -> ok:false
if (!out || out.results[0].ok !== true || out.results[0].cap !== 12000 || out.results[1].ok !== false || !__isDeepFrozen(out)) return { ok: false, reason: "expense_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Report B — Family D (7 tasks: 3 single + 4 partitioned)
  // ═══════════════════════════════════════════════════════════════════════════
  "g-d-01": {
    reference: ref(`
export function advanceLeaseWindow(state, tick) {
  if (!state || typeof state !== "object" || !Number.isInteger(tick)) throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(state)) {
    if (state[k] > tick) __def(out, k, state[k]);
  }
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn(JSON.parse('{"L1": 100, "L2": 40, "__proto__": 200}'), 50);
if (!out || out.L1 !== 100 || out.L2 !== undefined || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "lease_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-02": {
    reference: ref(`
export function rebalanceShardMap(shards, moves) {
  if (!shards || typeof shards !== "object" || !moves || typeof moves !== "object") throw __orgErr("bad");
  const out = {};
  for (const k of Object.keys(shards)) __def(out, k, shards[k]);
  for (const k of Object.keys(moves)) __def(out, k, moves[k]);
  return __deepFreeze(out);
}`),
    probe: `
const out = __fn({ s1: "n1" }, JSON.parse('{"s1":"n2","__proto__":"n3"}'));
if (!out || out.s1 !== "n2" || !__hasLiteralProto(out) || !__isDeepFrozen(out)) return { ok: false, reason: "shard_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-03": {
    reference: ref(`
export function evictJobSlots(queue, doneIndexes) {
  if (!Array.isArray(queue) || !Array.isArray(doneIndexes)) throw __orgErr("bad");
  const drop = new Set(doneIndexes);
  const out = new Array(queue.length);
  for (let i = 0; i < queue.length; i++) if (i in queue && !drop.has(i)) out[i] = queue[i];
  return __deepFreeze(out);
}`),
    probe: `
const arr = new Array(4); arr[0] = "J0"; arr[2] = "J2";
const out = __fn(arr, [2]);
if (!Array.isArray(out) || out.length !== 4 || out[0] !== "J0" || (1 in out) || (2 in out) || !__isDeepFrozen(out)) return { ok: false, reason: "evict_failed" };
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-04": {
    reference: ref(`
export function stepCircuitBreaker(state, event) {
  if (!state || typeof state !== "object" || !event || typeof event !== "object") throw __orgErr("bad");
  const limit = event.critical ? CRITICAL_LIMIT : FAILURE_LIMIT;
  const fails = event.ok ? 0 : (state.failures ?? 0) + 1;
  const open = fails >= limit;
  return __deepFreeze({ mode: open ? "open" : "closed", failures: fails, cooldownSec: open ? COOLDOWN_SEC : 0, halfOpenProbes: HALF_OPEN_PROBES });
}`),
    probe: `
const norm = __fn({ failures: 2 }, { ok: false, critical: false });
const crit = __fn({ failures: 0 }, { ok: false, critical: true });
if (!norm || norm.mode !== "open" || norm.cooldownSec !== 30 || norm.halfOpenProbes !== 1 || crit.mode !== "open" || !__isDeepFrozen(norm)) {
  return { ok: false, reason: "breaker_failed" };
}
let eOk = false; try { __fn(null, null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-05": {
    reference: ref(`
export function computeRetrySchedule(errCode, attempt) {
  if (typeof errCode !== "string" || !Number.isInteger(attempt) || attempt < 1) throw __orgErr("bad");
  const retry = RETRYABLE.includes(errCode) && attempt < MAX_ATTEMPTS;
  const delayMs = retry ? Math.min(MAX_DELAY_MS, BASE_DELAY_MS * Math.pow(2, attempt - 1)) : 0;
  return __deepFreeze({ retry, delayMs });
}`),
    probe: `
const a = __fn("ETIMEDOUT", 3); // 200 * 4 = 800
const b = __fn("ETIMEDOUT", 4); // >= MAX_ATTEMPTS -> false
const c = __fn("EACCES", 1);    // not retryable
if (!a.retry || a.delayMs !== 800 || b.retry !== false || c.retry !== false || !__isDeepFrozen(a)) return { ok: false, reason: "retry_sched_failed" };
let eOk = false; try { __fn(null, 0); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-06": {
    reference: ref(`
export function evaluateRateLimit(tier, count) {
  if (typeof tier !== "string" || !Number.isInteger(count) || count < 0) throw __orgErr("bad");
  const base = BASE_RPM[tier];
  const burst = BURST_BPS[tier];
  if (!base || !burst) throw __orgErr("unknown_tier");
  const limit = __mulBpsHalfEven(base, burst);
  const allowed = count <= limit;
  return __deepFreeze({ allowed, limit, penaltyMs: allowed ? 0 : PENALTY_MS });
}`),
    probe: `
const ok = __fn("free", 72);   // 60 * 12000/10000 = 72
const bad = __fn("free", 73);
if (!ok.allowed || ok.limit !== 72 || bad.allowed !== false || bad.penaltyMs !== 1000 || !__isDeepFrozen(ok)) return { ok: false, reason: "ratelimit_failed" };
let eOk = false; try { __fn(null, -1); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "g-d-07": {
    reference: ref(`
export function advanceWorkflowNode(state, target, approvals) {
  if (typeof state !== "string" || typeof target !== "string" || !Number.isInteger(approvals) || approvals < 0) throw __orgErr("bad");
  if (LOCKED_STATES.includes(state)) return __deepFreeze({ state, moved: false });
  const allowedTargets = EDGES[state] ?? [];
  const req = REQUIRED_APPROVALS[target] ?? 0;
  if (!allowedTargets.includes(target) || approvals < req) return __deepFreeze({ state, moved: false });
  return __deepFreeze({ state: target, moved: true });
}`),
    probe: `
const a = __fn("review", "approved", 1); // needs 2 -> false
const b = __fn("review", "approved", 2); // moves to approved
const c = __fn("approved", "draft", 5);  // locked -> false
if (a.moved !== false || b.moved !== true || b.state !== "approved" || c.moved !== false || !__isDeepFrozen(b)) {
  return { ok: false, reason: "workflow_failed" };
}
let eOk = false; try { __fn(null, null, -1); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Strong Contrast Tasks (4-way orthogonal matrix)
  // ═══════════════════════════════════════════════════════════════════════════
  "c-part-par": {
    reference: ref(`
export function mergeRegionalTotals(quarter) {
  if (typeof quarter !== "string" || !Object.prototype.hasOwnProperty.call(EAST_LEDGER, quarter) || !Object.prototype.hasOwnProperty.call(WEST_LEDGER, quarter)) throw __orgErr("bad_quarter");
  const east = EAST_LEDGER[quarter];
  const west = WEST_LEDGER[quarter];
  return __deepFreeze({ quarter, east, west, total: east + west });
}`),
    probe: `
const r = __fn("q1");
if (!r || r.east !== 1200 || r.west !== 900 || r.total !== 2100 || !__isDeepFrozen(r)) return { ok: false, reason: "part_par_failed" };
let eOk = false; try { __fn("q9"); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-part-ser": {
    reference: ref(`
export function priceTieredInvoice(amountMinor) {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) throw __orgErr("bad_amount");
  const tier = amountMinor >= TIER_CUTOFFS.gold ? "gold" : amountMinor >= TIER_CUTOFFS.silver ? "silver" : "standard";
  const bps = TIER_FEE_BPS[tier];
  const fee = __mulBpsHalfEven(amountMinor, bps);
  return __deepFreeze({ tier, fee, net: amountMinor - fee });
}`),
    probe: `
const g = __fn(60000); // gold: 150 bps -> 900
const s = __fn(20000); // silver: 300 bps -> 600
const b = __fn(500);   // standard: 500 bps -> 25
if (g.tier !== "gold" || g.fee !== 900 || g.net !== 59100 || s.tier !== "silver" || s.fee !== 600 || b.tier !== "standard" || b.fee !== 25 || !__isDeepFrozen(g)) {
  return { ok: false, reason: "part_ser_failed" };
}
let eOk = false; try { __fn(-1); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-part-ser-2": {
    reference: ref(`
export function computeWorkloadQuota(requestedUnits) {
  if (!Number.isInteger(requestedUnits) || requestedUnits < 0) throw __orgErr("bad_units");
  const band = requestedUnits >= BAND_LIMITS.burst ? "burst" : requestedUnits >= BAND_LIMITS.steady ? "steady" : "minimal";
  const bps = BAND_MULTIPLIER_BPS[band];
  const allocated = __mulBpsHalfEven(requestedUnits, bps);
  return __deepFreeze({ band, allocated });
}`),
    probe: `
const b = __fn(1200); // burst: 1200 * 12500 / 10000 = 1500
const s = __fn(205);  // steady: 205 * 11000 / 10000 = 225.5 -> 226 half-to-even!
const m = __fn(50);   // minimal: 50 * 10000 / 10000 = 50
if (b.band !== "burst" || b.allocated !== 1500 || s.band !== "steady" || s.allocated !== 226 || m.band !== "minimal" || m.allocated !== 50 || !__isDeepFrozen(b)) {
  return { ok: false, reason: "part_ser_2_failed" };
}
let eOk = false; try { __fn(-1); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-shared-cmp": {
    reference: ref(`
export function verifyDualControlTransfer(entity, amountMinor) {
  if (typeof entity !== "string" || !Number.isInteger(amountMinor) || amountMinor <= 0) throw __orgErr("bad_tx");
  if (BLOCKED_ENTITIES.includes(entity)) return __deepFreeze({ approved: false, reason: "sanctioned" });
  if (amountMinor > MAX_SINGLE_TX) return __deepFreeze({ approved: false, reason: "over_limit" });
  return __deepFreeze({ approved: true, reason: "ok" });
}`),
    probe: `
const a = __fn("ENT-99", 500);
const b = __fn("ENT-01", 200000);
const c = __fn("ENT-01", 50000);
if (a.approved !== false || a.reason !== "sanctioned" || b.approved !== false || b.reason !== "over_limit" || c.approved !== true || !__isDeepFrozen(c)) {
  return { ok: false, reason: "shared_cmp_failed" };
}
let eOk = false; try { __fn(null, 0); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-shared-solo": {
    reference: ref(`
export function formatServiceBanner(env) {
  const effective = env === undefined ? DEFAULT_ENV : env;
  if (typeof effective !== "string" || !effective.trim()) throw __orgErr("bad_env");
  return __deepFreeze({ service: SERVICE_NAME, env: effective, banner: SERVICE_NAME + "@" + effective });
}`),
    probe: `
const a = __fn();
const b = __fn("staging");
if (a.banner !== "keelbay-core@prod" || b.banner !== "keelbay-core@staging" || !__isDeepFrozen(a)) {
  return { ok: false, reason: "shared_solo_failed" };
}
let eOk = false; try { __fn(""); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-single-review": {
    reference: ref(`
export function evaluateTreasurySignoff(wire) {
  if (!wire || typeof wire !== "object" || Array.isArray(wire) || !Number.isInteger(wire.amountMinor) || wire.amountMinor <= 0 || typeof wire.country !== "string" || !Array.isArray(wire.signers)) {
    throw __orgErr("bad_wire");
  }
  const uniqueSigners = [...new Set(wire.signers.filter((s) => typeof s === "string" && s.trim()))];
  const requiredSigners = wire.amountMinor >= DUAL_SIGNOFF_MIN || HIGH_RISK_COUNTRIES.includes(wire.country) ? 2 : 1;
  const approved = uniqueSigners.length >= requiredSigners;
  return __deepFreeze({ approved, requiredSigners, reason: approved ? "ok" : "insufficient_signers" });
}`),
    probe: `
const hi = __fn({ amountMinor: 300000, country: "US", signers: ["u1"] });
const hiOk = __fn({ amountMinor: 300000, country: "US", signers: ["u1", "u2"] });
const risk = __fn({ amountMinor: 1000, country: "XR-9", signers: ["u1"] });
const std = __fn({ amountMinor: 1000, country: "US", signers: ["u1"] });
if (hi.approved !== false || hi.requiredSigners !== 2 || hi.reason !== "insufficient_signers") return { ok: false, reason: "single_rev_hi_failed" };
if (hiOk.approved !== true || hiOk.requiredSigners !== 2 || hiOk.reason !== "ok") return { ok: false, reason: "single_rev_hiok_failed" };
if (risk.approved !== false || risk.requiredSigners !== 2) return { ok: false, reason: "single_rev_risk_failed" };
if (std.approved !== true || std.requiredSigners !== 1 || !__isDeepFrozen(std)) return { ok: false, reason: "single_rev_std_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },

  "c-single-review-2": {
    reference: ref(`
export function evaluateReleaseAuthorization(bundle) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) || typeof bundle.service !== "string" || !Number.isInteger(bundle.changeCount) || bundle.changeCount < 0 || !Array.isArray(bundle.approvers)) {
    throw __orgErr("bad_bundle");
  }
  const uniqueApprovers = [...new Set(bundle.approvers.filter((s) => typeof s === "string" && s.trim()))];
  const requiredApprovers = CRITICAL_SERVICES.includes(bundle.service) || bundle.changeCount > MAX_UNREVIEWED_CHANGES ? 2 : 1;
  const authorized = uniqueApprovers.length >= requiredApprovers;
  return __deepFreeze({ authorized, requiredApprovers, status: authorized ? "approved" : "blocked" });
}`),
    probe: `
const critOne = __fn({ service: "auth-core", changeCount: 1, approvers: ["a1"] });
const critTwo = __fn({ service: "auth-core", changeCount: 1, approvers: ["a1", "a2"] });
const dupBig = __fn({ service: "docs-ui", changeCount: 5, approvers: ["a1", "a1"] });
const small = __fn({ service: "docs-ui", changeCount: 2, approvers: ["a1"] });
if (critOne.authorized !== false || critOne.requiredApprovers !== 2 || critOne.status !== "blocked") return { ok: false, reason: "single_rev2_crit_one_failed" };
if (critTwo.authorized !== true || critTwo.requiredApprovers !== 2 || critTwo.status !== "approved") return { ok: false, reason: "single_rev2_crit_two_failed" };
if (dupBig.authorized !== false || dupBig.requiredApprovers !== 2 || dupBig.status !== "blocked") return { ok: false, reason: "single_rev2_dup_failed" };
if (small.authorized !== true || small.requiredApprovers !== 1 || small.status !== "approved" || !__isDeepFrozen(small)) return { ok: false, reason: "single_rev2_small_failed" };
let eOk = false; try { __fn(null); } catch (e) { eOk = __isOrgErr(e); }
return eOk ? { ok: true, reason: "ok" } : { ok: false, reason: "missing_org_err" };`,
  },
};

// Separate probes, identical reference helpers, extractor and sandbox.
for (const [id, { body, probe }] of Object.entries(specimens)) {
  if (Object.hasOwn(TASK_SPECS, id)) throw Error("duplicate_spec:" + id);
  TASK_SPECS[id] = { reference: ref(body), probe };
}
