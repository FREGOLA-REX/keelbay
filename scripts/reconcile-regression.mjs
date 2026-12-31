#!/usr/bin/env node
/**
 * Standalone strictly read-only reconciliation tool for Keelbay RegressionRegistry (`P0-KEELBAY-01`).
 *
 * Opens the target SQLite snapshot in `readOnly: true` mode (never acquires WriterLease,
 * never creates WAL/SHM changes, never modifies legacy `regcase/v1` rows or past verdicts).
 *
 * SAFETY: Never defaults to `~/.keelbay`. Caller must explicitly pass `--home <dir>` or `--db <path>`.
 *
 * Usage:
 *   node scripts/reconcile-regression.mjs --home /tmp/keelbay-isolated-xxxx
 *   node scripts/reconcile-regression.mjs --db /tmp/keelbay-isolated-xxxx/keelbay.db
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value) {
  return createHash("sha256").update(stableJson(value)).digest("hex").slice(0, 32);
}

function roleClassOf(source) {
  return source === "went_well" || source === "praised" ? "protection" : "improvement";
}

function canonicalCaseId(root, actor, roleClass) {
  return fingerprint(["regcase/v2", root, actor, roleClass]);
}

function effectiveFamily(c) {
  return c.statisticalFamilyKey ?? c.family;
}

function parseArgs(argv) {
  let home;
  let db;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--home") home = argv[++i];
    else if (arg === "--db") db = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.error("Usage: node scripts/reconcile-regression.mjs --home <dir> | --db <sqlite-file>");
      process.exit(0);
    }
  }
  if (!home && !db) {
    console.error("Error: explicit --home <dir> or --db <file> is required (never defaults to ~/.keelbay).");
    process.exit(2);
  }
  const dbPath = resolve(db ?? join(home, "keelbay.db"));
  if (!existsSync(dbPath)) {
    console.error(`Error: database file not found: ${dbPath}`);
    process.exit(2);
  }
  return { dbPath };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function reconcileDb(dbPath) {
  const shaBefore = sha256File(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='module_records'")
      .get();
    if (!hasTable) {
      return {
        readOnly: true,
        dbPath,
        dbSha256Before: shaBefore,
        dbSha256After: sha256File(dbPath),
        unchanged: true,
        totalCases: 0,
        activeCases: 0,
        v1LegacyCount: 0,
        v2Count: 0,
        duplicateRootActors: [],
        mismatchedRuns: [],
        maskedHardRegressions: [],
        projectStarvationWarnings: [],
      };
    }

    const caseRows = db
      .prepare("SELECT id, json FROM module_records WHERE scope='curator.regression_cases'")
      .all();
    const runRows = db
      .prepare("SELECT id, json FROM module_records WHERE scope='curator.regression_runs'")
      .all();

    const allCases = caseRows.map((r) => JSON.parse(String(r.json)));
    const allRuns = runRows.map((r) => JSON.parse(String(r.json)));
    const byId = new Map(allCases.map((c) => [c.id, c]));

    let v1LegacyCount = 0;
    let v2Count = 0;
    const byRootActorRole = new Map();
    const projectStats = new Map();

    for (const c of allCases) {
      const rc = c.roleClass ?? roleClassOf(c.source);
      const expectedV2 = canonicalCaseId(c.root, c.actor, rc);
      if (c.id === expectedV2) v2Count++;
      else v1LegacyCount++;

      const rk = `${c.root}\0${c.actor}\0${rc}`;
      const grp = byRootActorRole.get(rk) ?? [];
      grp.push(c);
      byRootActorRole.set(rk, grp);

      if (c.projectId) {
        const pk = `${c.actor}\0${c.family}\0${c.projectId}`;
        const st = projectStats.get(pk) ?? {
          actor: c.actor,
          family: c.family,
          projectId: c.projectId,
          retiredCount: 0,
          activeCount: 0,
        };
        if (c.status === "active") st.activeCount++;
        else if (c.retiredReason === "family_cap_40") st.retiredCount++;
        projectStats.set(pk, st);
      }
    }

    const duplicateRootActors = [...byRootActorRole.values()]
      .filter((grp) => grp.length > 1)
      .map((grp) => ({
        root: grp[0].root,
        actor: grp[0].actor,
        caseIds: grp.map((c) => c.id).sort(),
        sources: [...new Set(grp.map((c) => c.source))].sort(),
      }));

    const mismatchedRuns = [];
    const mismatchedByCohortCase = new Map();

    for (const r of allRuns) {
      const c = byId.get(r.case);
      if (!c) continue;
      const caseFam = effectiveFamily(c);
      const runFam = r.statisticalFamilyKey ?? r.family;
      if (runFam !== caseFam) {
        mismatchedRuns.push({
          ...(r.ticketId ? { ticketId: r.ticketId } : {}),
          ...(r.versionId ? { versionId: r.versionId } : {}),
          caseId: c.id,
          caseFamily: caseFam,
          runFamily: runFam,
          arm: r.arm,
          repeat: r.repeat,
        });
        const k = `${r.ticketId ?? ""}\0${r.versionId ?? ""}\0${c.id}`;
        const cur = mismatchedByCohortCase.get(k) ?? {
          caseObj: c,
          runFamily: runFam,
          ticketId: r.ticketId,
          versionId: r.versionId,
          runs: [],
        };
        cur.runs.push(r);
        mismatchedByCohortCase.set(k, cur);
      }
    }

    const maskedHardRegressions = [];
    for (const entry of mismatchedByCohortCase.values()) {
      const parentRuns = entry.runs.filter((r) => r.arm === "parent");
      const candRuns = entry.runs.filter((r) => r.arm === "candidate");
      if (
        parentRuns.length > 0 &&
        candRuns.length > 0 &&
        parentRuns.every((r) => r.hard === 1) &&
        candRuns.every((r) => r.hard < 1)
      ) {
        maskedHardRegressions.push({
          ...(entry.ticketId ? { ticketId: entry.ticketId } : {}),
          ...(entry.versionId ? { versionId: entry.versionId } : {}),
          caseId: entry.caseObj.id,
          caseFamily: effectiveFamily(entry.caseObj),
          runFamily: entry.runFamily,
        });
      }
    }

    const projectStarvationWarnings = [...projectStats.values()].filter(
      (st) => st.retiredCount > 0 && st.activeCount === 0,
    );

    const shaAfter = sha256File(dbPath);
    return {
      readOnly: true,
      dbPath,
      dbSha256Before: shaBefore,
      dbSha256After: shaAfter,
      unchanged: shaBefore === shaAfter,
      totalCases: allCases.length,
      activeCases: allCases.filter((c) => c.status === "active").length,
      v1LegacyCount,
      v2Count,
      duplicateRootActors,
      mismatchedRuns,
      maskedHardRegressions,
      projectStarvationWarnings,
    };
  } finally {
    db.close();
  }
}

const { dbPath } = parseArgs(process.argv.slice(2));
const report = reconcileDb(dbPath);
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
