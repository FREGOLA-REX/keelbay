/** Node-only exports (sqlite, filesystem). Do not import from browser bundles. */
export { WriterLease, isMemorySqlitePath } from "./store/writer.js";
export {
  CURRENT_SCHEMA_VERSION,
  SchemaVersionMismatchError,
  SqliteSnapshotStore,
  assertSupportedSchemaVersion,
  preflightSchemaVersion,
} from "./store/sqlite-snapshot.js";
export * from "./index.js";
export {nativeKey, type HistorySource, type Document as HistoryDocument} from "./store/history.js";
export type { ReadRange,ReadReceipt } from "./store/reads.js";
export type { AppliedCheck, RequiredOriginal } from "./store/provenance.js";
