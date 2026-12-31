export interface ProcessIdentity {
  pid: number;
  pgid: number;
  lstart: string;
  startTimeNs: number | null;
}

export interface ManagedTarget {
  pid: number;
  pgid?: number;
  lstart: string;
  runToken?: string;
  run_token?: string;
  runTag?: string;
  run_tag?: string;
  label?: string;
}

export interface ReapResultEntry {
  pid: number;
  pgid: number | null;
  label: string;
  action: "already_exited" | "skipped_identity_mismatch" | "reaped_sigterm" | "reaped_sigkill";
  tokenMatches?: boolean;
  tagMatches?: boolean;
  lstartMatches?: boolean;
  pgidMatches?: boolean;
  exited: boolean;
  mis_kill: boolean;
}

export interface ReapReport {
  schema_version: string;
  run_token_sha256: string;
  run_tag: string;
  watchdog_pid: number;
  watchdog_pgid: number;
  independent_pgid: boolean;
  stop_reason: string;
  recorded_at: string;
  registered_targets: number;
  reaped_count: number;
  already_exited_count: number;
  skipped_mismatch_count: number;
  mis_kill_count: number;
  results: ReapResultEntry[];
}

export interface HeartbeatVerification {
  ok: boolean;
  verdict: "ALIVE" | "STOPPED" | "WATCHDOG_DEAD";
  reason?: string;
  ageMs?: number;
  watchdogPid?: number;
  watchdogPgid?: number;
  beats?: number;
}

export interface SpawnedWatchdogMeta {
  watchdog_pid: number;
  watchdog_pgid: number;
  parent_pgid: number;
  independent_pgid: boolean;
  run_token: string;
  run_token_sha256: string;
  run_tag: string;
  heartbeat_path: string;
  reap_report_path: string;
}

export function isPidAlive(pid: number): boolean;
export function readProcessIdentity(pid: number): ProcessIdentity | null;
export function reapManagedTargets(
  targets: ManagedTarget[],
  options: { runToken: string; runTag: string; graceMs?: number; stopReason?: string; independentPgid?: boolean },
): ReapReport;
export function verifyWatchdogHeartbeat(
  hbPath: string,
  options?: { maxAgeMs?: number; nowMs?: number; expectedTokenSha256?: string; requireAliveProcess?: boolean },
): HeartbeatVerification;
export function registerWatchdogTarget(evDir: string, target: ManagedTarget): void;
export function spawnIndependentWatchdog(options: {
  evDir: string;
  runToken?: string;
  runTag?: string;
  pollMs?: number;
}): SpawnedWatchdogMeta;
export function stopIndependentWatchdog(options: {
  evDir: string;
  watchdogPid?: number;
  timeoutMs?: number;
}): ReapReport | null;
export function collectHostInventory(options?: {
  phase?: string;
  repoRoot?: string;
  tmpPrefix?: string;
  userKeelbayDir?: string;
  distDir?: string;
}): Record<string, unknown>;
