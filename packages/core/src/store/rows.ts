import type { SQLInputValue, StatementSync } from "node:sqlite";

// Node 22.13 can finalize a temporary StatementSync while its iterator
// is still reading. Retain the statement for precisely the iterator's
// lifetime, including suspended generators. No registry of open cursors.
const statements = new WeakMap<object, StatementSync>();

export function rowsOf(statement: StatementSync, ...args: SQLInputValue[]) {
  const rows = statement.iterate(...args);
  statements.set(rows, statement);
  return rows;
}
