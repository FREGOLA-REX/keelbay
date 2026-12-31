import type { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import type { UnitOfWork } from "../unit-of-work.js";
import type { WriterLease } from "./writer.js";

function requireSynchronous<T>(result: T) {
  if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("async_transaction");
  return result;
}

function isNoActiveTransactionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /no transaction is active/i.test(msg);
}

export class TransactionManager {
  private current?: UnitOfWork;
  private activeHooks?: { undo: Array<() => void>; notify: Array<() => void> };
  get active(): UnitOfWork | undefined {
    return this.current;
  }
  constructor(
    private readonly db: DatabaseSync,
    private readonly lease: WriterLease,
  ) {}

  private runUndoHooks(actions: Array<() => void>): void {
    // W16-DEFECT-04: Isolate each undo action so one throwing callback never aborts
    // remaining rollback hooks and desyncs in-memory state from rolled-back SQLite.
    for (const action of actions.reverse()) {
      try {
        action();
      } catch (undoError) {
        console.error("[keelbay] transaction rollback undo failed", undoError);
      }
    }
  }

  require(tx: UnitOfWork) {
    if (!this.current || tx !== this.current) throw new Error("inactive_transaction");
    this.lease.check(tx.writer);
  }

  /** Only for synchronous schema initialization on first use. A caller
   * may catch an initialization error and still commit its own work. */
  initializeStore<T>(build: (unit: UnitOfWork) => T, discard: () => void): T {
    const tx = this.current;
    if (!tx) return this.run(build);
    if (types.isAsyncFunction(build)) throw new Error("async_transaction");
    tx.check();
    const hooks = this.activeHooks;
    const undoMark = hooks ? hooks.undo.length : 0;
    const notifyMark = hooks ? hooks.notify.length : 0;
    this.db.exec("SAVEPOINT initialize_store");
    try {
      const store = requireSynchronous(build(tx));
      tx.rollback(discard);
      this.db.exec("RELEASE initialize_store");
      return store;
    } catch (error) {
      // W16-DEFECT-03: On savepoint failure, roll back SQLite savepoint, drop afterCommit hooks
      // registered inside the failed savepoint, and execute its rollback hooks in isolated reverse order.
      try {
        this.db.exec("ROLLBACK TO initialize_store; RELEASE initialize_store");
      } catch (spError) {
        if (!isNoActiveTransactionError(spError)) {
          console.error("[keelbay] savepoint rollback failed", spError);
        }
      } finally {
        if (hooks) {
          hooks.notify.length = notifyMark;
          const addedUndo = hooks.undo.splice(undoMark);
          this.runUndoHooks(addedUndo);
        }
      }
      throw error;
    }
  }

  run<T>(body: (tx: UnitOfWork) => T): T {
    if (this.current) throw new Error("nested_transaction");
    if (types.isAsyncFunction(body)) throw new Error("async_transaction");
    const undo: Array<() => void> = [];
    const notify: Array<() => void> = [];
    const tx: UnitOfWork = {
      writer: this.lease.epoch,
      check: () => this.require(tx),
      rollback: (fn) => {
        tx.check();
        undo.push(fn);
      },
      afterCommit: (fn) => {
        tx.check();
        notify.push(fn);
      },
    };
    this.lease.check();
    this.db.exec("BEGIN IMMEDIATE");
    this.current = tx;
    this.activeHooks = { undo, notify };
    let result!: T;
    let committedError: unknown;
    let rolledBack = false;
    const rollbackAndUndo = () => {
      if (rolledBack) return;
      rolledBack = true;
      try {
        // W16-DEFECT-04: Tolerate SQLite auto-rollback (e.g. ON CONFLICT ROLLBACK / IOERR)
        // so ROLLBACK never throws `no transaction is active` and masks the original error.
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        if (!isNoActiveTransactionError(rollbackError)) {
          console.error("[keelbay] sqlite rollback failed", rollbackError);
        }
      } finally {
        this.runUndoHooks(undo.splice(0));
      }
    };
    try {
      result = requireSynchronous(body(tx));
      tx.check();
      try {
        this.db.exec("COMMIT");
      } catch (commitError) {
        rollbackAndUndo();
        throw commitError;
      }
    } catch (error) {
      const commitBeforeThrow = Boolean(
        error && typeof error === "object" &&
        (error as { commitBeforeThrow?: unknown }).commitBeforeThrow === true,
      );
      if (commitBeforeThrow && !rolledBack) {
        try {
          tx.check();
          this.db.exec("COMMIT");
          committedError = error;
        } catch (commitError) {
          rollbackAndUndo();
          throw commitError;
        }
      } else {
        rollbackAndUndo();
        throw error;
      }
    } finally {
      this.current = undefined;
      this.activeHooks = undefined;
    }
    // Notifications cannot change the accepted outcome.
    for (const fn of notify) {
      try {
        fn();
      } catch (error) {
        console.error("[keelbay] post-commit notification failed", error);
      }
    }
    if (committedError) throw committedError;
    return result;
  }
}
