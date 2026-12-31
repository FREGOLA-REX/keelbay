/**
 * Wave 16 Expansion Root-Fix Closure Tests:
 * - W16-DEFECT-01 [P1]: `Acceptances.bindingChanged()` checks both live `w.json` AND `a.snapshot`
 *   (`$.actor`, `$.bindingsSnapshot[*].reviewer`, `$.bindingsSnapshot[*].assignee.sessionId`) with unified SQL & `onInvalidated`
 * - W16-DEFECT-02 [P1]: `KeelbayClient.watchCatalog()` pins `sessionId`/`token` on entry (never polls
 *   `/api/agent/undefined/tools` on 401 clear, never adopts replacement credentials after re-pair)
 * - W16-DEFECT-03 [P2]: `TransactionManager.initializeStore()` savepoint rollback discards leaked
 *   `tx.afterCommit()` callbacks and executes failed-savepoint `tx.rollback()` callbacks in reverse order
 * - W16-DEFECT-04 [P2]: `TransactionManager.rollbackAndUndo()` isolates throwing undo hooks (preserving
 *   remaining undo chain + original error) and tolerates SQLite auto-rollback (`ON CONFLICT ROLLBACK`)
 * - W16-OBS-P3-01 [P3]: `KeelbayClient.http()` clears pairing credentials even on non-JSON 401 responses
 * - W16-OBS-P3-02 [P3]: `WriterLease` verifies `lockPath` & `dbFile` post-open/post-lock (rejecting symlinks/hardlinks)
 */
import { createServer } from "node:http";
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Acceptances } from "../../core/src/store/acceptances.js";
import { TransactionManager } from "../../core/src/store/transaction.js";
import { WriterLease } from "../../core/src/store/writer.js";
import { KeelbayClient } from "../../mcp/src/client.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Keelbay Wave 16 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W16-DEFECT-01 [P1]: Acceptances.bindingChanged() invalidates via a.snapshot reviewer, distinct actor (incl. ownerOnly=true), and historical bindingsSnapshot assignee", () => {
    const db = new DatabaseSync(":memory:");
    const lease = new WriterLease(":memory:");
    const txMgr = new TransactionManager(db, lease);
    db.exec(`CREATE TABLE IF NOT EXISTS module_records(scope TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(scope, id));`);
    const acc = new Acceptances(db, txMgr);
    const notified: string[] = [];
    acc.onInvalidated((_tx, workIds) => notified.push(...workIds));

    const seedWork = (
      workId: string,
      opts: {
        liveAssignee: string;
        snapAssignee: string;
        reviewer?: string;
        actor: string;
        owner?: string;
      },
    ) => {
      const workJson = {
        workId,
        roomId: "room_w16",
        owner: opts.owner ?? "user",
        revision: 1,
        steps: [{ id: "deliver", assignee: { sessionId: opts.liveAssignee, epoch: 1, membershipEpoch: 1 } }],
      };
      txMgr.run((tx) => {
        db.prepare("INSERT INTO module_records VALUES(?,?,?)").run("work", workId, JSON.stringify(workJson));
        acc.record(
          tx,
          {
            actor: opts.actor,
            actorEpoch: 1,
            at: new Date().toISOString(),
            note: "accepted",
            attemptIds: ["att_1"],
            workId,
            workRevision: 1,
            bindingsSnapshot: [
              {
                stepId: "deliver",
                revision: 1,
                attemptId: "att_1",
                assignee: { sessionId: opts.snapAssignee, epoch: 1, membershipEpoch: 1 },
                inputs: [],
                outputs: ["out_1"],
                ...(opts.reviewer ? { reviewer: opts.reviewer, reviewerEpoch: 1, reviewTime: new Date().toISOString() } : {}),
              },
            ],
          },
          [],
        );
      });
    };

    try {
      // (a) Rotating step reviewer (distinct from owner and assignee) invalidates acceptance & notifies listeners
      seedWork("w_reviewer", {
        liveAssignee: "s_builder",
        snapAssignee: "s_builder",
        reviewer: "s_reviewer",
        actor: "user",
      });
      txMgr.run((tx) => acc.bindingChanged(tx, "s_reviewer", "session:s_reviewer"));
      expect(acc.active("w_reviewer", 1)).toBe(false);
      expect(notified).toContain("w_reviewer");

      // (b) Rotating distinct accepting actor with ownerOnly=true (e.g. delegated grant revocation) invalidates acceptance
      seedWork("w_actor", {
        liveAssignee: "s_builder",
        snapAssignee: "s_builder",
        actor: "s_delegate_actor",
        owner: "user",
      });
      txMgr.run((tx) => acc.bindingChanged(tx, "s_delegate_actor", "grant:1", "room_w16", true));
      expect(acc.active("w_actor", 1)).toBe(false);
      expect(notified).toContain("w_actor");

      // (c) Rotating original snapshot assignee after live w.json was reassigned invalidates acceptance
      seedWork("w_hist_assignee", {
        liveAssignee: "s_new_builder",
        snapAssignee: "s_orig_builder",
        actor: "user",
      });
      txMgr.run((tx) => acc.bindingChanged(tx, "s_orig_builder", "session:s_orig_builder"));
      expect(acc.active("w_hist_assignee", 1)).toBe(false);
      expect(notified).toContain("w_hist_assignee");

      // (d) Negative control: ownerOnly=true on reviewer must NOT invalidate acceptance
      seedWork("w_control", {
        liveAssignee: "s_builder",
        snapAssignee: "s_builder",
        reviewer: "s_rev_ctrl",
        actor: "user",
      });
      txMgr.run((tx) => acc.bindingChanged(tx, "s_rev_ctrl", "grant:ctrl", "room_w16", true));
      expect(acc.active("w_control", 1)).toBe(true);
    } finally {
      db.close();
      lease.close();
    }
  });

  it("W16-DEFECT-02 [P1] & W16-OBS-P3-01 [P3]: watchCatalog pins session/token (no /undefined/ poll, no replacement cred adoption) and non-JSON 401 still clears pairing creds", async () => {
    const requestsA: Array<{ url: string; auth: string | undefined }> = [];
    let pairCountA = 0;
    let watchCallsA = 0;
    const srvA = createServer((req, res) => {
      requestsA.push({ url: req.url ?? "", auth: req.headers.authorization });
      if (req.url === "/api/pair/request") {
        pairCountA += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: `CODE_${pairCountA}`, expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (req.url === "/api/pair/claim") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            state: "paired",
            token: `tok_${pairCountA}`,
            sessionId: `sess_${pairCountA}`,
            expiresAt: Date.now() + 60_000,
          }),
        );
        return;
      }
      if (req.url?.includes("/tools?watch=")) {
        watchCallsA += 1;
        if (watchCallsA === 1) {
          // Non-JSON 401 body tests BOTH W16-OBS-P3-01 (still clears token/sessionId!) and W16-DEFECT-02 (exits watch immediately without /undefined/ poll!)
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized plain text");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ revision: "a".repeat(64) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ modules: [], tools: [] }));
    });
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", () => r()));
    const portA = (srvA.address() as AddressInfo).port;

    try {
      const clientA = new KeelbayClient(`http://127.0.0.1:${portA}`);
      const pairedA = await clientA.pair();
      expect(pairedA.state).toBe("paired");
      expect(clientA.needsPairing).toBe(false);

      let changedCountA = 0;
      const acA = new AbortController();
      await clientA.watchCatalog("0".repeat(64), acA.signal, async () => {
        changedCountA += 1;
      });
      // Non-JSON 401 cleared pairing credentials AND watchCatalog exited immediately after invoking changed() once, with zero /undefined/ polls!
      expect(clientA.needsPairing).toBe(true);
      expect(changedCountA).toBe(1);
      expect(watchCallsA).toBe(1);
      expect(requestsA.some((r) => r.url.includes("/undefined/"))).toBe(false);
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
    }

    // Scenario B: Re-pair during 2s retry backoff after 503 -> stale watchCatalog must exit cleanly without polling sess_2/tok_2!
    const requestsB: Array<{ url: string; auth: string | undefined }> = [];
    let pairCountB = 0;
    let watchCallsB = 0;
    const srvB = createServer((req, res) => {
      requestsB.push({ url: req.url ?? "", auth: req.headers.authorization });
      if (req.url === "/api/pair/request") {
        pairCountB += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: `CODEB_${pairCountB}`, expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (req.url === "/api/pair/claim") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            state: "paired",
            token: `tokB_${pairCountB}`,
            sessionId: `sessB_${pairCountB}`,
            expiresAt: Date.now() + 60_000,
          }),
        );
        return;
      }
      if (req.url === "/api/agent/sessB_1/tools") {
        // Trigger 401 on explicit catalog check so pair() re-pairs to sessB_2/tokB_2!
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "identity_required" }));
        return;
      }
      if (req.url?.includes("/tools?watch=")) {
        watchCallsB += 1;
        if (watchCallsB === 1) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "restarting" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ revision: "b".repeat(64) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", () => r()));
    const portB = (srvB.address() as AddressInfo).port;

    try {
      const clientB = new KeelbayClient(`http://127.0.0.1:${portB}`);
      const p1 = await clientB.pair();
      expect(p1.sessionId).toBe("sessB_1");

      let changedB = 0;
      const acB = new AbortController();
      const watchDone = clientB.watchCatalog("0".repeat(64), acB.signal, async () => {
        changedB += 1;
      });
      await new Promise((r) => setTimeout(r, 150));
      // Re-pair while watchCatalog is sleeping in 2s backoff -> transitions clientB to sessB_2/tokB_2
      const p2 = await clientB.pair();
      expect(p2.sessionId).toBe("sessB_2");
      await watchDone;
      expect(changedB).toBe(1);
      expect(watchCallsB).toBe(1);
      expect(requestsB.some((r) => r.url.startsWith("/api/agent/sessB_2/tools?watch="))).toBe(false);
    } finally {
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  });

  it("W16-DEFECT-03 [P2]: TransactionManager.initializeStore() savepoint rollback discards leaked afterCommit hooks and runs failed-savepoint rollback hooks", () => {
    const db = new DatabaseSync(":memory:");
    const lease = new WriterLease(":memory:");
    const txMgr = new TransactionManager(db, lease);
    db.exec("CREATE TABLE items(k TEXT PRIMARY KEY);");

    const undoOrder: string[] = [];
    let leakedAfterCommit = false;
    let outerAfterCommit = false;

    try {
      txMgr.run((tx) => {
        db.prepare("INSERT INTO items VALUES('outer_row')").run();
        tx.afterCommit(() => { outerAfterCommit = true; });
        try {
          txMgr.initializeStore(
            (unit) => {
              db.prepare("INSERT INTO items VALUES('inner_row')").run();
              unit.rollback(() => { undoOrder.push("inner_undo_1"); });
              unit.rollback(() => { undoOrder.push("inner_undo_2"); });
              unit.afterCommit(() => { leakedAfterCommit = true; });
              throw new Error("init_store_failed");
            },
            () => { undoOrder.push("discard_should_not_run_before_return"); },
          );
        } catch (err) {
          expect(err instanceof Error && err.message).toBe("init_store_failed");
        }
      });

      const rows = db.prepare("SELECT k FROM items ORDER BY k").all() as Array<{ k: string }>;
      expect(rows.map((r) => r.k)).toEqual(["outer_row"]);
      expect(outerAfterCommit).toBe(true);
      expect(leakedAfterCommit).toBe(false);
      expect(undoOrder).toEqual(["inner_undo_2", "inner_undo_1"]);
    } finally {
      db.close();
      lease.close();
    }
  });

  it("W16-DEFECT-04 [P2]: TransactionManager.rollbackAndUndo() isolates throwing undo hooks and preserves original error on SQLite auto-rollback", () => {
    const db = new DatabaseSync(":memory:");
    const lease = new WriterLease(":memory:");
    const txMgr = new TransactionManager(db, lease);
    db.exec("CREATE TABLE uniq(k TEXT PRIMARY KEY ON CONFLICT ROLLBACK);");
    db.prepare("INSERT INTO uniq VALUES('dup')").run();

    try {
      // (a) Throwing undo hook must NOT abort earlier undo hooks or overwrite the original tx error!
      let earlierUndoRan = false;
      expect(() =>
        txMgr.run((tx) => {
          tx.rollback(() => { earlierUndoRan = true; });
          tx.rollback(() => { throw new Error("undo_hook_exploded"); });
          throw new Error("primary_business_error");
        }),
      ).toThrow("primary_business_error");
      expect(earlierUndoRan).toBe(true);

      // (b) SQLite auto-rollback (`ON CONFLICT ROLLBACK`) must NOT be masked by `cannot rollback - no transaction is active`!
      let autoRbUndoRan = false;
      let caughtAutoRb = "";
      try {
        txMgr.run((tx) => {
          tx.rollback(() => { autoRbUndoRan = true; });
          db.prepare("INSERT INTO uniq VALUES('dup')").run();
        });
      } catch (err) {
        caughtAutoRb = err instanceof Error ? err.message : String(err);
      }
      expect(autoRbUndoRan).toBe(true);
      expect(caughtAutoRb).not.toMatch(/no transaction is active/i);
      expect(caughtAutoRb).toMatch(/UNIQUE constraint failed/i);
    } finally {
      db.close();
      lease.close();
    }
  });

  it("W16-OBS-P3-02 [P3]: WriterLease validates lockPath and dbFile against symlinks & hardlinks", () => {
    const dir = makeTempDir("keelbay-v19-writer-p3-");

    // 1) Normal clean DB acquires & releases lock cleanly
    const cleanDb = join(dir, "clean.db");
    const lease1 = new WriterLease(cleanDb);
    lease1.close();

    // 2) Symlinked .writer lockPath rejected fail-closed
    const symTarget = join(dir, "target.writer");
    writeFileSync(symTarget, "");
    const symDb = join(dir, "sym.db");
    symlinkSync(symTarget, `${symDb}.writer`);
    expect(() => new WriterLease(symDb)).toThrow(/Invalid writer lock/);

    // 3) Hardlinked .writer lockPath (nlink > 1) rejected fail-closed
    const hardDb = join(dir, "hard.db");
    writeFileSync(`${hardDb}.writer`, "");
    linkSync(`${hardDb}.writer`, join(dir, "hard-alias.writer"));
    expect(() => new WriterLease(hardDb)).toThrow(/Invalid writer lock/);

    // 4) Hardlinked dbFile (nlink > 1) rejected fail-closed
    const aliasDb = join(dir, "alias.db");
    writeFileSync(aliasDb, "");
    linkSync(aliasDb, join(dir, "alias-copy.db"));
    expect(() => new WriterLease(aliasDb)).toThrow(/Expected an unaliased database file/);
  });
});

