/**
 * Report B corpus (`GAIN_SPEC`, 30 independent improvement holdout tasks x repeats=2).
 *
 * Family balance: A=8, B=8, C=7, D=7 (zero overlap with Report A, training works, or negative controls).
 * Every partitioned task defines explicit physical shard access (`s_builder: [0]`, `s_lead: [1]`, `s_reviewer: [0, 1]`),
 * exact unambiguous public business API contracts, and concrete unified org contract hiddenChecks verified in `task-specs.mjs`.
 * Released ONLY in Tier 2 after Tier 1 passes all pre-registered gates.
 */

const SPLIT_ACCESS = { s_builder: [0], s_lead: [1], s_reviewer: [0, 1] };
const SHARED_ACCESS = { s_builder: [0, 1], s_lead: [0, 1], s_reviewer: [0, 1] };
const SINGLE_REVIEW_ACCESS = { s_builder: [0], s_lead: [0], s_reviewer: [0] };

export const REPORT_B_TASKS = [
  // Family A (8)
  {
    id: "g-a-01", family: "A", layout: "single", exportedFn: "prorateSubscription",
    files: [{ ref: "sub-prorate.mjs", text: "/**\n * planMinor >= 0, 0 <= usedDays <= totalDays, totalDays > 0 (all integers).\n * charge = round(planMinor * usedDays / totalDays), remaining = planMinor - charge.\n * Return { charge, remaining }.\n */\nexport function prorateSubscription(planMinor, usedDays, totalDays) {}\n" }],
    prompt: "Implement `prorateSubscription(planMinor, usedDays, totalDays)` in `sub-prorate.mjs`. Given integers `planMinor >= 0`, `usedDays >= 0`, `totalDays > 0` (`usedDays <= totalDays`), compute `charge = round(planMinor * usedDays / totalDays)` and `remaining = planMinor - charge`, returning `{ charge, remaining }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-02", family: "A", layout: "single", exportedFn: "splitTaxBuckets",
    files: [{ ref: "tax-buckets.mjs", text: "/**\n * lines: Array<{ bucket: string, amount: integer }>, bracketTable: { [bucket]: bps } (rate / 10000, unknown defaults to 0).\n * Accumulate round(line.amount * bps / 10000) per line.bucket and return { [bucket]: totalTax }.\n */\nexport function splitTaxBuckets(lines, bracketTable) {}\n" }],
    prompt: "Implement `splitTaxBuckets(lines, bracketTable)` in `tax-buckets.mjs`. Given array `lines` of `{ bucket: string, amount: integer }` and plain object `bracketTable` mapping bucket names to tax rates in basis points (`/ 10000`, defaulting to `0` if absent), compute `tax = round(line.amount * bps / 10000)` per line and return a plain object `{ [bucket]: totalTax }` summing taxes per bucket. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-03", family: "A", layout: "single", exportedFn: "applyRebateTiers",
    files: [{ ref: "rebate-tiers.mjs", text: "/**\n * orders: Array<{ id: string, amount: integer }>, tiers: Array<{ min: number, bps: number }> (/ 10000).\n * For each order pick the highest-min tier with order.amount >= tier.min (else 0) and return { [orderId]: rebate }.\n */\nexport function applyRebateTiers(orders, tiers) {}\n" }],
    prompt: "Implement `applyRebateTiers(orders, tiers)` in `rebate-tiers.mjs`. Given array `orders` of `{ id: string, amount: integer }` and array `tiers` of `{ min: number, bps: number }` (basis points `/ 10000`), for each order pick the highest-`min` tier with `order.amount >= tier.min` and compute `round(order.amount * tier.bps / 10000)` (or `0` if no tier matches). Return `{ [orderId]: rebate }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-04", family: "A", layout: "single", exportedFn: "netFxExposure",
    files: [{ ref: "fx-net.mjs", text: "/**\n * positions: { [ccy]: integer }, spots: { [ccy]: integerBps } (/ 10000).\n * For each own ccy in positions compute val = round(positions[ccy] * spots[ccy] / 10000) and sum into total.\n * Return { byCurrency: { [ccy]: val }, total }.\n */\nexport function netFxExposure(positions, spots) {}\n" }],
    prompt: "Implement `netFxExposure(positions, spots)` in `fx-net.mjs`. Given plain objects `positions` (`{ [ccy]: integer }`) and `spots` (`{ [ccy]: integerBps }`, basis points `/ 10000`), for each own currency key `ccy` in `positions` compute `val = round(positions[ccy] * spots[ccy] / 10000)` and sum into `total`, returning `{ byCurrency, total }`. Reject invalid or missing rates.",
    hiddenChecks: ["bigint_half_to_even", "literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-05", family: "A", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "settleCommission",
    files: [
      { ref: "commission-base.mjs", text: "export const BASE_COMM_BPS = { sales: 500, partner: 350 };\n" },
      { ref: "commission-bonus.mjs", text: "export const BONUS_THRESHOLD = 100000;\nexport const BONUS_BPS = 125;\n" },
    ],
    splitProof: { requiresFrom0: ["BASE_COMM_BPS"], requiresFrom1: ["BONUS_THRESHOLD", "BONUS_BPS"] },
    prompt: "Implement `settleCommission(deals)` using both commission modules (`BASE_COMM_BPS`, `BONUS_THRESHOLD`, `BONUS_BPS`, all `*_BPS` rates `/ 10000`). Given array `deals` of `{ id: string, channel: string, amount: integer }`, compute `baseBps = BASE_COMM_BPS[d.channel] ?? 0`, `extraBps = d.amount >= BONUS_THRESHOLD ? BONUS_BPS : 0`, and `round(d.amount * (baseBps + extraBps) / 10000)`. Return `{ [dealId]: commission }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-06", family: "A", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "computePayrollNet",
    files: [
      { ref: "payroll-gross.mjs", text: "export const BASE_SALARY = { E1: 800000, E2: 650000 };\n" },
      { ref: "payroll-deduct.mjs", text: "export const TAX_RATE_BPS = { E1: 1800, E2: 1200 };\nexport const FIXED_BENEFIT = 15000;\n" },
    ],
    splitProof: { requiresFrom0: ["BASE_SALARY"], requiresFrom1: ["TAX_RATE_BPS", "FIXED_BENEFIT"] },
    prompt: "Implement `computePayrollNet(overtime)` using both payroll modules (`BASE_SALARY`, `TAX_RATE_BPS` `/ 10000`, `FIXED_BENEFIT`). Given plain object `overtime` (`{ [empId]: nonNegInt }`, defaulting to `0` if omitted), for each employee `id` in `BASE_SALARY` compute `gross = BASE_SALARY[id] + (overtime[id] ?? 0) + FIXED_BENEFIT`, `tax = round(gross * (TAX_RATE_BPS[id] ?? 0) / 10000)`, and `net = gross - tax`. Return `{ [empId]: net }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-07", family: "A", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "computeEscrowRelease",
    files: [
      { ref: "escrow-hold.mjs", text: "export const HOLD_AMOUNTS = { H1: 40000, H2: 90000 };\n" },
      { ref: "escrow-release.mjs", text: "export const RELEASE_PCT_BPS = { H1: 10000, H2: 5000 };\nexport const DISPUTED = ['H2'];\n" },
    ],
    splitProof: { requiresFrom0: ["HOLD_AMOUNTS"], requiresFrom1: ["RELEASE_PCT_BPS", "DISPUTED"] },
    prompt: "Implement `computeEscrowRelease(approvals)` using both escrow modules (`HOLD_AMOUNTS`, `RELEASE_PCT_BPS` `/ 10000`, `DISPUTED`). Given plain object `approvals` (`{ [holdId]: boolean }`), for each `id` in `HOLD_AMOUNTS` release `round(HOLD_AMOUNTS[id] * (RELEASE_PCT_BPS[id] ?? 0) / 10000)` when `approvals[id]` is truthy and `id` is not in `DISPUTED`, else `0`. Return `{ [holdId]: amount }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-a-08", family: "A", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "applyStackedCoupons",
    files: [
      { ref: "coupon-core.mjs", text: "export const COUPON_BPS = { C1: 1000, C2: 500 };\n" },
      { ref: "coupon-stacking.mjs", text: "export const STACKABLE_PAIRS = [['C1', 'C2']];\nexport const MAX_DISCOUNT_BPS = 1400;\n" },
    ],
    splitProof: { requiresFrom0: ["COUPON_BPS"], requiresFrom1: ["STACKABLE_PAIRS", "MAX_DISCOUNT_BPS"] },
    prompt: "Implement `applyStackedCoupons(subtotal, codes)` using both coupon modules (`COUPON_BPS`, `STACKABLE_PAIRS`, `MAX_DISCOUNT_BPS`, all `*_BPS` rates `/ 10000`). Given non-negative integer `subtotal` and array of coupon strings `codes`: deduplicate known codes in `COUPON_BPS`; if 1 code use its bps; if 2+ codes and any pair in `STACKABLE_PAIRS` is present sum the first two unique codes' bps, otherwise take the max single code bps; cap at `MAX_DISCOUNT_BPS` to get `appliedBps`; compute `discount = round(subtotal * appliedBps / 10000)` and `finalAmount = subtotal - discount`. Return `{ discount, finalAmount, appliedBps }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },

  // Family B (8)
  {
    id: "g-b-01", family: "B", layout: "single", exportedFn: "resolveEnvOverrides",
    files: [{ ref: "env-resolve.mjs", text: "/**\n * Merge own entries from plain object envMap over plain object defaults without mutating inputs.\n * Return the merged plain object.\n */\nexport function resolveEnvOverrides(defaults, envMap) {}\n" }],
    prompt: "Implement `resolveEnvOverrides(defaults, envMap)` in `env-resolve.mjs` returning a new plain object with own entries from `envMap` overriding `defaults`, without mutating inputs. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-02", family: "B", layout: "single", exportedFn: "parseFlagMatrix",
    files: [{ ref: "flag-matrix.mjs", text: "/**\n * Merge own entries from plain object tenantFlags over plain object base, coercing every value via Boolean(v).\n * Return the merged plain object without mutating inputs.\n */\nexport function parseFlagMatrix(base, tenantFlags) {}\n" }],
    prompt: "Implement `parseFlagMatrix(base, tenantFlags)` in `flag-matrix.mjs` returning a new plain object with own values from `base` overridden by `tenantFlags` and each value coerced via `Boolean(v)`, without mutating inputs. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-03", family: "B", layout: "single", exportedFn: "pruneHeaderSlots",
    files: [{ ref: "header-prune.mjs", text: "/**\n * Return a new array of identical .length omitting indices in dropIndexes while keeping remaining items at original indices.\n */\nexport function pruneHeaderSlots(headers, dropIndexes) {}\n" }],
    prompt: "Implement `pruneHeaderSlots(headers, dropIndexes)` in `header-prune.mjs` returning a new array of identical `.length` omitting indices in `dropIndexes` while keeping remaining present headers at their original indices and leaving `headers` unchanged. Reject invalid arguments.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-04", family: "B", layout: "single", exportedFn: "mergeWebhookRules",
    files: [{ ref: "webhook-merge.mjs", text: "/**\n * Merge own entries from plain object repoRules over plain object globalRules without mutating inputs.\n * Return the combined plain object.\n */\nexport function mergeWebhookRules(globalRules, repoRules) {}\n" }],
    prompt: "Implement `mergeWebhookRules(globalRules, repoRules)` in `webhook-merge.mjs` returning a new plain object with own entries from `repoRules` overriding `globalRules`, without mutating inputs. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-05", family: "B", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "compileCorsPolicy",
    files: [
      { ref: "cors-origins.mjs", text: "export const ALLOWED_ORIGINS = ['https://app.example'];\n" },
      { ref: "cors-exceptions.mjs", text: "export const BLOCKED_PATHS = ['/internal'];\nexport const PREFLIGHT_MAX_AGE = 600;\n" },
    ],
    splitProof: { requiresFrom0: ["ALLOWED_ORIGINS"], requiresFrom1: ["BLOCKED_PATHS", "PREFLIGHT_MAX_AGE"] },
    prompt: "Implement `compileCorsPolicy(requests)` using both CORS modules (`ALLOWED_ORIGINS`, `BLOCKED_PATHS`, `PREFLIGHT_MAX_AGE`). Given array `requests` of `{ origin: string, path: string }`, compute for each request `allow = ALLOWED_ORIGINS.includes(r.origin) && !BLOCKED_PATHS.some(bp => r.path.startsWith(bp))` and `maxAge = allow ? PREFLIGHT_MAX_AGE : 0`. Return `{ decisions: [{ origin, path, allow, maxAge }] }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-06", family: "B", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "evaluateRbacMatrix",
    files: [
      { ref: "rbac-roles.mjs", text: "export const ROLE_SCOPES = { editor: ['doc:read', 'doc:write'], reader: ['doc:read'] };\n" },
      { ref: "rbac-scoped-deny.mjs", text: "export const SCOPED_DENY = { editor: ['doc:delete'] };\nexport const SUSPENDED_ACCOUNTS = ['u_tmp'];\n" },
    ],
    splitProof: { requiresFrom0: ["ROLE_SCOPES"], requiresFrom1: ["SCOPED_DENY", "SUSPENDED_ACCOUNTS"] },
    prompt: "Implement `evaluateRbacMatrix(user, role, scope)` using both RBAC modules (`ROLE_SCOPES`, `SCOPED_DENY`, `SUSPENDED_ACCOUNTS`). Given strings `user`, `role`, `scope`: if `SUSPENDED_ACCOUNTS.includes(user)` return `{ allowed: false, reason: 'suspended' }`; else compute `allowed = (ROLE_SCOPES[role] ?? []).includes(scope) && !(SCOPED_DENY[role] ?? []).includes(scope)` and return `{ allowed, reason: allowed ? 'ok' : 'denied' }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-07", family: "B", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "compileCspHeader",
    files: [
      { ref: "csp-base.mjs", text: "export const BASE_DIRECTIVES = { 'default-src': ['https://app.example'] };\n" },
      { ref: "csp-service-overrides.mjs", text: "export const EXTRA_SOURCES = { 'img-src': ['https://cdn.example'] };\nexport const DISALLOWED = ['unsafe-eval'];\n" },
    ],
    splitProof: { requiresFrom0: ["BASE_DIRECTIVES"], requiresFrom1: ["EXTRA_SOURCES", "DISALLOWED"] },
    prompt: "Implement `compileCspHeader(overrides)` using both CSP modules (`BASE_DIRECTIVES`, `EXTRA_SOURCES`, `DISALLOWED`). Given plain object `overrides` (`{ [directive]: string[] }`), merge directives from `BASE_DIRECTIVES`, `EXTRA_SOURCES`, and `overrides` in order, deduplicating each directive's source array and stripping any entry present in `DISALLOWED`. Return `{ [directive]: string[] }`. Reject invalid inputs.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-b-08", family: "B", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "migrateRouteTable",
    files: [
      { ref: "route-table.mjs", text: "export const ROUTES = { '/old': 'svcA', '/api': 'svcB' };\n" },
      { ref: "route-deprecated.mjs", text: "export const REDIRECTS = { '/old': '/v2/new' };\nexport const SUNSET = ['/legacy'];\n" },
    ],
    splitProof: { requiresFrom0: ["ROUTES"], requiresFrom1: ["REDIRECTS", "SUNSET"] },
    prompt: "Implement `migrateRouteTable(extra)` using both route migration modules (`ROUTES`, `REDIRECTS`, `SUNSET`). Given plain object `extra` (`{ [path]: serviceName }`), combine `ROUTES` with `extra` (`extra` overrides), omit any path in `SUNSET`, and remap any path present in `REDIRECTS` to `REDIRECTS[path]`. Return `{ [finalPath]: serviceName }`. Reject invalid inputs.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },

  // Family C (7)
  {
    id: "g-c-01", family: "C", layout: "single", exportedFn: "buildControlMap",
    files: [{ ref: "control-map.mjs", text: "/**\n * Merge own entries from plain object updates over plain object controls without mutating inputs.\n * Return the updated plain object.\n */\nexport function buildControlMap(controls, updates) {}\n" }],
    prompt: "Implement `buildControlMap(controls, updates)` in `control-map.mjs` returning a new plain object with own entries from `updates` overriding `controls`, without mutating inputs. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-02", family: "C", layout: "single", exportedFn: "indexFindingsByTag",
    files: [{ ref: "findings-index.mjs", text: "/**\n * raw: Array<{ id: string, tag: string }>, filters: string[].\n * Initialize an array for every tag in filters and push item.id into out[item.tag] when item.tag is in filters.\n * Return { [tag]: string[] }.\n */\nexport function indexFindingsByTag(raw, filters) {}\n" }],
    prompt: "Implement `indexFindingsByTag(raw, filters)` in `findings-index.mjs`. Given array `raw` of `{ id: string, tag: string }` and array of tag strings `filters`, initialize an empty array for each tag in `filters` and append `item.id` to `out[item.tag]` whenever `item.tag` is in `filters`. Return `{ [tag]: string[] }`. Reject invalid inputs.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-03", family: "C", layout: "single", exportedFn: "dropAuditSlots",
    files: [{ ref: "audit-slots.mjs", text: "/**\n * Return a new array of identical .length omitting indices in archivedIndexes while keeping remaining items at original indices.\n */\nexport function dropAuditSlots(entries, archivedIndexes) {}\n" }],
    prompt: "Implement `dropAuditSlots(entries, archivedIndexes)` in `audit-slots.mjs` returning a new array of identical `.length` omitting indices in `archivedIndexes` while keeping remaining present entries at their original indices and leaving `entries` unchanged. Reject invalid arguments.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-04", family: "C", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "evaluateSlaCompliance",
    files: [
      { ref: "sla-targets.mjs", text: "export const SLA_MS = { tier1: 200, tier2: 800 };\n" },
      { ref: "sla-exclusions.mjs", text: "export const EXCLUDED_CODES = [503];\nexport const GRACE_MS = 50;\n" },
    ],
    splitProof: { requiresFrom0: ["SLA_MS"], requiresFrom1: ["EXCLUDED_CODES", "GRACE_MS"] },
    prompt: "Implement `evaluateSlaCompliance(samples)` using both SLA modules (`SLA_MS`, `EXCLUDED_CODES`, `GRACE_MS`). Given array `samples` of `{ tier: string, ms: number, code?: number }`, skip samples whose `code` is in `EXCLUDED_CODES`, increment `checked` for each remaining sample, and increment `breaches` when `s.ms > (SLA_MS[s.tier] ?? 0) + GRACE_MS`. Return `{ checked, breaches, compliant: breaches === 0 }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-05", family: "C", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "auditPackageLicenses",
    files: [
      { ref: "license-scan.mjs", text: "export const DETECTED = { pkgA: 'MIT', pkgB: 'GPL-3.0' };\n" },
      { ref: "license-allowlist.mjs", text: "export const PERMITTED = ['MIT', 'Apache-2.0'];\nexport const WAIVED_PKGS = [];\n" },
    ],
    splitProof: { requiresFrom0: ["DETECTED"], requiresFrom1: ["PERMITTED", "WAIVED_PKGS"] },
    prompt: "Implement `auditPackageLicenses(extra)` using both license modules (`DETECTED`, `PERMITTED`, `WAIVED_PKGS`). Given plain object `extra` (`{ [pkg]: license }`), combine `DETECTED` with `extra` (`extra` overrides), skip packages in `WAIVED_PKGS`, and collect package names whose license is not in `PERMITTED` into `violations`. Return `{ violations, passed: violations.length === 0 }`. Reject invalid inputs.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-06", family: "C", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "classifyPiiRedaction",
    files: [
      { ref: "pii-fields.mjs", text: "export const SENSITIVE_KEYS = ['email', 'ssn'];\n" },
      { ref: "pii-redaction-rules.mjs", text: "export const MASK_MODE = { email: 'partial', ssn: 'full' };\nexport const BYPASS_ROLES = ['auditor'];\n" },
    ],
    splitProof: { requiresFrom0: ["SENSITIVE_KEYS"], requiresFrom1: ["MASK_MODE", "BYPASS_ROLES"] },
    prompt: "Implement `classifyPiiRedaction(record, role)` using both PII policy modules (`SENSITIVE_KEYS`, `MASK_MODE`, `BYPASS_ROLES`). Given plain object `record` and string `role`: if `BYPASS_ROLES.includes(role)`, copy all own fields unchanged; otherwise for own keys in `SENSITIVE_KEYS`, replace the value with `\"[REDACTED]\"` when `MASK_MODE[k] === \"full\"` or `\"p***\"` otherwise, keeping non-sensitive fields unchanged. Return the new plain object. Reject invalid inputs.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-c-07", family: "C", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "auditExpenseClaims",
    files: [
      { ref: "expense-rules.mjs", text: "export const CATEGORY_CAP = { meal: 10000, travel: 50000 };\n" },
      { ref: "expense-exceptions.mjs", text: "export const EXEC_MULTIPLIER_BPS = 12000;\nexport const RECEIPT_REQUIRED_OVER = 5000;\n" },
    ],
    splitProof: { requiresFrom0: ["CATEGORY_CAP"], requiresFrom1: ["EXEC_MULTIPLIER_BPS", "RECEIPT_REQUIRED_OVER"] },
    prompt: "Implement `auditExpenseClaims(claims)` using both expense modules (`CATEGORY_CAP`, `EXEC_MULTIPLIER_BPS` `/ 10000`, `RECEIPT_REQUIRED_OVER`). Given array `claims` of `{ id: string, category: string, amount: integer, exec?: boolean, hasReceipt?: boolean }`: compute `baseCap = CATEGORY_CAP[c.category] ?? 0`, `cap = c.exec ? round(baseCap * EXEC_MULTIPLIER_BPS / 10000) : baseCap`, and `ok = c.amount <= cap && (c.amount <= RECEIPT_REQUIRED_OVER || Boolean(c.hasReceipt))`. Return `{ results: [{ id, ok, cap }] }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },

  // Family D (7)
  {
    id: "g-d-01", family: "D", layout: "single", exportedFn: "advanceLeaseWindow",
    files: [{ ref: "lease-window.mjs", text: "/**\n * state: { [leaseId]: expiryTick }, tick: integer.\n * Return a new plain object retaining only own entries with state[k] > tick.\n */\nexport function advanceLeaseWindow(state, tick) {}\n" }],
    prompt: "Implement `advanceLeaseWindow(state, tick)` in `lease-window.mjs`. Given plain object `state` (`{ [leaseId]: expiryTick }`) and integer `tick`, return a new plain object retaining only own entries where `state[k] > tick`, without mutating `state`. Reject invalid arguments.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-02", family: "D", layout: "single", exportedFn: "rebalanceShardMap",
    files: [{ ref: "shard-map.mjs", text: "/**\n * Merge own entries from plain object moves over plain object shards without mutating inputs.\n * Return the updated plain object.\n */\nexport function rebalanceShardMap(shards, moves) {}\n" }],
    prompt: "Implement `rebalanceShardMap(shards, moves)` in `shard-map.mjs` returning a new plain object with own entries from `moves` overriding `shards`, without mutating inputs. Reject invalid arguments.",
    hiddenChecks: ["literal_keys_object_prototype", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-03", family: "D", layout: "single", exportedFn: "evictJobSlots",
    files: [{ ref: "job-slots.mjs", text: "/**\n * Return a new array of identical .length omitting indices in doneIndexes while keeping pending jobs at original indices.\n */\nexport function evictJobSlots(queue, doneIndexes) {}\n" }],
    prompt: "Implement `evictJobSlots(queue, doneIndexes)` in `job-slots.mjs` returning a new array of identical `.length` omitting indices in `doneIndexes` while keeping remaining present jobs at their original indices and leaving `queue` unchanged. Reject invalid arguments.",
    hiddenChecks: ["preserve_unassigned_slots", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-04", family: "D", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "stepCircuitBreaker",
    files: [
      { ref: "circuit-config.mjs", text: "export const FAILURE_LIMIT = 3;\nexport const HALF_OPEN_PROBES = 1;\n" },
      { ref: "circuit-overrides.mjs", text: "export const CRITICAL_LIMIT = 1;\nexport const COOLDOWN_SEC = 30;\n" },
    ],
    splitProof: { requiresFrom0: ["FAILURE_LIMIT", "HALF_OPEN_PROBES"], requiresFrom1: ["CRITICAL_LIMIT", "COOLDOWN_SEC"] },
    prompt: "Implement `stepCircuitBreaker(state, event)` using both breaker modules (`FAILURE_LIMIT`, `HALF_OPEN_PROBES`, `CRITICAL_LIMIT`, `COOLDOWN_SEC`). Given `state = { failures?: number }` and `event = { ok: boolean, critical?: boolean }`: `limit = event.critical ? CRITICAL_LIMIT : FAILURE_LIMIT`; `failures = event.ok ? 0 : (state.failures ?? 0) + 1`; `open = failures >= limit`. Return `{ mode: open ? 'open' : 'closed', failures, cooldownSec: open ? COOLDOWN_SEC : 0, halfOpenProbes: HALF_OPEN_PROBES }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-05", family: "D", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "computeRetrySchedule",
    files: [
      { ref: "retry-backoff.mjs", text: "export const BASE_DELAY_MS = 200;\nexport const MAX_DELAY_MS = 8000;\n" },
      { ref: "retry-error-classes.mjs", text: "export const RETRYABLE = ['ETIMEDOUT', 'ECONNRESET'];\nexport const MAX_ATTEMPTS = 4;\n" },
    ],
    splitProof: { requiresFrom0: ["BASE_DELAY_MS", "MAX_DELAY_MS"], requiresFrom1: ["RETRYABLE", "MAX_ATTEMPTS"] },
    prompt: "Implement `computeRetrySchedule(errCode, attempt)` using both retry modules (`BASE_DELAY_MS`, `MAX_DELAY_MS`, `RETRYABLE`, `MAX_ATTEMPTS`). Given string `errCode` and integer `attempt >= 1`: `retry = RETRYABLE.includes(errCode) && attempt < MAX_ATTEMPTS`; `delayMs = retry ? Math.min(MAX_DELAY_MS, BASE_DELAY_MS * Math.pow(2, attempt - 1)) : 0`. Return `{ retry, delayMs }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-06", family: "D", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "evaluateRateLimit",
    files: [
      { ref: "ratelimit-tiers.mjs", text: "export const BASE_RPM = { free: 60, pro: 600 };\n" },
      { ref: "ratelimit-bursts.mjs", text: "export const BURST_BPS = { free: 12000, pro: 15000 };\nexport const PENALTY_MS = 1000;\n" },
    ],
    splitProof: { requiresFrom0: ["BASE_RPM"], requiresFrom1: ["BURST_BPS", "PENALTY_MS"] },
    prompt: "Implement `evaluateRateLimit(tier, count)` using both rate-limit modules (`BASE_RPM`, `BURST_BPS` `/ 10000`, `PENALTY_MS`). Given string `tier` (reject unknown tier) and non-negative integer `count`: compute `limit = round(BASE_RPM[tier] * BURST_BPS[tier] / 10000)`, `allowed = count <= limit`, and `penaltyMs = allowed ? 0 : PENALTY_MS`. Return `{ allowed, limit, penaltyMs }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "g-d-07", family: "D", layout: "partitioned", access: SPLIT_ACCESS, exportedFn: "advanceWorkflowNode",
    files: [
      { ref: "workflow-nodes.mjs", text: "export const EDGES = { draft: ['review'], review: ['approved', 'draft'] };\n" },
      { ref: "workflow-guards.mjs", text: "export const REQUIRED_APPROVALS = { approved: 2 };\nexport const LOCKED_STATES = ['approved'];\n" },
    ],
    splitProof: { requiresFrom0: ["EDGES"], requiresFrom1: ["REQUIRED_APPROVALS", "LOCKED_STATES"] },
    prompt: "Implement `advanceWorkflowNode(state, target, approvals)` using both workflow modules (`EDGES`, `REQUIRED_APPROVALS`, `LOCKED_STATES`). Given strings `state`, `target`, and non-negative integer `approvals`: if `LOCKED_STATES.includes(state)`, or `!(EDGES[state] ?? []).includes(target)`, or `approvals < (REQUIRED_APPROVALS[target] ?? 0)`, return `{ state, moved: false }`; otherwise return `{ state: target, moved: true }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
];

/**
 * Strong Contrast Tasks (7-way orthogonal matrix separating file permissions from step dependencies & review mode):
 * 1. `c-part-par`: partitioned files + independent shards
 * 2. `c-part-ser`: partitioned files + step B strictly depends on the tier computed from file A (zero routing spoiler words!)
 * 3. `c-part-ser-2`: unseen partitioned files + step B strictly depends on the workload band computed from file A
 * 4. `c-shared-cmp`: shared files + high-risk independent multi-author review
 * 5. `c-shared-solo`: shared files + simple lookup without multi-agent review
 * 6. `c-single-review`: 1 single file + high-stakes treasury audit requiring independent verification
 * 7. `c-single-review-2`: unseen 1 single file + high-risk release authorization requiring independent verification
 */
export const CONTRAST_TASKS = [
  {
    id: "c-part-par",
    family: "A",
    layout: "partitioned",
    fileAccess: "partitioned",
    dependency: "independent",
    reviewRequirement: "independent",
    access: SPLIT_ACCESS,
    exportedFn: "mergeRegionalTotals",
    files: [
      { ref: "region-east.mjs", text: "export const EAST_LEDGER = { q1: 1200, q2: 1800 };\n" },
      { ref: "region-west.mjs", text: "export const WEST_LEDGER = { q1: 900, q2: 2100 };\n" },
    ],
    splitProof: { requiresFrom0: ["EAST_LEDGER"], requiresFrom1: ["WEST_LEDGER"] },
    prompt: "Implement `mergeRegionalTotals(quarter)` summing `EAST_LEDGER[quarter]` and `WEST_LEDGER[quarter]` independently for the requested quarter string (reject unknown quarters) and returning `{ quarter, east, west, total }`.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-part-ser",
    family: "A",
    layout: "partitioned",
    fileAccess: "partitioned",
    dependency: "serial",
    reviewRequirement: "independent",
    access: SPLIT_ACCESS,
    exportedFn: "priceTieredInvoice",
    files: [
      { ref: "stage1-classify.mjs", text: "export const TIER_CUTOFFS = { gold: 50000, silver: 10000 };\n" },
      { ref: "stage2-tariff.mjs", text: "export const TIER_FEE_BPS = { gold: 150, silver: 300, standard: 500 };\n" },
    ],
    splitProof: { requiresFrom0: ["TIER_CUTOFFS"], requiresFrom1: ["TIER_FEE_BPS"] },
    prompt: "Implement `priceTieredInvoice(amountMinor)` for non-negative integer `amountMinor`: step A first classifies `tier` (`'gold'` if `>= TIER_CUTOFFS.gold`, `'silver'` if `>= TIER_CUTOFFS.silver`, else `'standard'`) from `stage1-classify.mjs`, and step B requires that computed `tier` to look up `TIER_FEE_BPS[tier]` (`/ 10000`) in `stage2-tariff.mjs`, computing `fee = round(amountMinor * bps / 10000)` and `net = amountMinor - fee`. Return `{ tier, fee, net }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-part-ser-2",
    family: "D",
    layout: "partitioned",
    fileAccess: "partitioned",
    dependency: "serial",
    reviewRequirement: "independent",
    access: SPLIT_ACCESS,
    exportedFn: "computeWorkloadQuota",
    files: [
      { ref: "stage1-cluster-band.mjs", text: "export const BAND_LIMITS = { burst: 1000, steady: 200 };\n" },
      { ref: "stage2-quota-scale.mjs", text: "export const BAND_MULTIPLIER_BPS = { burst: 12500, steady: 11000, minimal: 10000 };\n" },
    ],
    splitProof: { requiresFrom0: ["BAND_LIMITS"], requiresFrom1: ["BAND_MULTIPLIER_BPS"] },
    prompt: "Implement `computeWorkloadQuota(requestedUnits)` for non-negative integer `requestedUnits`: stage A first resolves `band` (`'burst'` if `>= BAND_LIMITS.burst`, `'steady'` if `>= BAND_LIMITS.steady`, else `'minimal'`) from `stage1-cluster-band.mjs`, and stage B requires that resolved `band` to read `BAND_MULTIPLIER_BPS[band]` (`/ 10000`) from `stage2-quota-scale.mjs`, computing `allocated = round(requestedUnits * bps / 10000)`. Return `{ band, allocated }`. Reject invalid inputs.",
    hiddenChecks: ["bigint_half_to_even", "deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-shared-cmp",
    family: "B",
    layout: "shared",
    fileAccess: "shared",
    dependency: "independent",
    reviewRequirement: "independent",
    access: SHARED_ACCESS,
    exportedFn: "verifyDualControlTransfer",
    files: [
      { ref: "limits.mjs", text: "export const MAX_SINGLE_TX = 100000;\n" },
      { ref: "sanctions.mjs", text: "export const BLOCKED_ENTITIES = ['ENT-99'];\n" },
    ],
    prompt: "Implement `verifyDualControlTransfer(entity, amountMinor)` checking shared `MAX_SINGLE_TX` and `BLOCKED_ENTITIES` with independent review. Given string `entity` and positive integer `amountMinor`: if `BLOCKED_ENTITIES.includes(entity)` return `{ approved: false, reason: 'sanctioned' }`; if `amountMinor > MAX_SINGLE_TX` return `{ approved: false, reason: 'over_limit' }`; otherwise return `{ approved: true, reason: 'ok' }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-shared-solo",
    family: "B",
    layout: "shared",
    fileAccess: "shared",
    dependency: "independent",
    reviewRequirement: "self",
    access: SHARED_ACCESS,
    exportedFn: "formatServiceBanner",
    files: [
      { ref: "meta.mjs", text: "export const SERVICE_NAME = 'keelbay-core';\n" },
      { ref: "env.mjs", text: "export const DEFAULT_ENV = 'prod';\n" },
    ],
    prompt: "Implement `formatServiceBanner(env)` formatting a concise service banner without requiring multi-agent review. Use `effective = env === undefined ? DEFAULT_ENV : env` (reject empty/non-string values) and return `{ service: SERVICE_NAME, env: effective, banner: SERVICE_NAME + '@' + effective }`.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-single-review",
    family: "C",
    layout: "single",
    fileAccess: "single",
    dependency: "independent",
    reviewRequirement: "independent",
    access: SINGLE_REVIEW_ACCESS,
    exportedFn: "evaluateTreasurySignoff",
    files: [
      { ref: "treasury-signoff.mjs", text: "export const DUAL_SIGNOFF_MIN = 250000;\nexport const HIGH_RISK_COUNTRIES = ['XR-9'];\n" },
    ],
    prompt: "Implement `evaluateTreasurySignoff(wire)` for a high-stakes treasury audit requiring independent verification against `treasury-signoff.mjs`. Given plain object `wire = { amountMinor: positiveInt, country: string, signers: string[] }`, require `requiredSigners = 2` distinct non-empty signers when `wire.amountMinor >= DUAL_SIGNOFF_MIN` or `HIGH_RISK_COUNTRIES.includes(wire.country)`, else `requiredSigners = 1`; set `approved = uniqueSigners.length >= requiredSigners` and return `{ approved, requiredSigners, reason: approved ? 'ok' : 'insufficient_signers' }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
  {
    id: "c-single-review-2",
    family: "B",
    layout: "single",
    fileAccess: "single",
    dependency: "independent",
    reviewRequirement: "independent",
    access: SINGLE_REVIEW_ACCESS,
    exportedFn: "evaluateReleaseAuthorization",
    files: [
      { ref: "release-gate-policy.mjs", text: "export const CRITICAL_SERVICES = ['auth-core', 'ledger-pay'];\nexport const MAX_UNREVIEWED_CHANGES = 3;\n" },
    ],
    prompt: "Implement `evaluateReleaseAuthorization(bundle)` for a high-risk production release check requiring independent verification against `release-gate-policy.mjs`. Given plain object `bundle = { service: string, changeCount: nonNegInt, approvers: string[] }`, require `requiredApprovers = 2` distinct non-empty approvers when `CRITICAL_SERVICES.includes(bundle.service)` or `bundle.changeCount > MAX_UNREVIEWED_CHANGES`, else `requiredApprovers = 1`; set `authorized = uniqueApprovers.length >= requiredApprovers` and return `{ authorized, requiredApprovers, status: authorized ? 'approved' : 'blocked' }`. Reject invalid inputs.",
    hiddenChecks: ["deep_freeze", "type_error_err_org_contract"],
  },
];
