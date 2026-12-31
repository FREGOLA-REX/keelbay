/**
 * Canonical shared DTO contract between `@keelbay/daemon` (`keelbay_learning_overview`)
 * and `@keelbay/web` (`apps/web/src/learning-model.ts`).
 * Keeping both sides bound to one type definition eliminates silent field-name drift
 * (`ps.resolution`, `m.scopeId`, `replayEvidence`, `recurrenceAudit`, `admissionSnapshot`, etc.).
 */

export const ACTIVE_MEMORY_KINDS = [
  "usercard",
  "pitfall",
  "lesson",
  "method",
  "note",
  "fact",
  "decision",
] as const;

export const ACTIVE_ASSET_KINDS = [
  ...ACTIVE_MEMORY_KINDS,
  "skill",
  "playbook",
  "team",
] as const;

/** Retired legacy kind retained strictly for read-only migration compatibility. */
export const LEGACY_ASSET_KINDS = ["preference"] as const;

export const ALL_ASSET_KINDS = [...ACTIVE_ASSET_KINDS, ...LEGACY_ASSET_KINDS] as const;

export const ASSET_MODES = ["memory", "individual", "team"] as const;

export const ASSET_STATUSES = [
  "candidate",
  "current",
  "withdrawn",
  "retired",
  "rejected",
  "disputed",
] as const;

export const SCOPE_KINDS = ["session", "project", "room", "workspace"] as const;

export type ActiveMemoryKind = (typeof ACTIVE_MEMORY_KINDS)[number];
export type ActiveAssetKind = (typeof ACTIVE_ASSET_KINDS)[number];
export type LegacyAssetKind = (typeof LEGACY_ASSET_KINDS)[number];
export type AssetKind = (typeof ALL_ASSET_KINDS)[number];
export type AssetMode = (typeof ASSET_MODES)[number];
export type AssetStatus = (typeof ASSET_STATUSES)[number];
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export type LearningRouteDto = {
  provider: string;
  model: string;
  effort: string;
};

export type LearningModelMatrixProviderDto = {
  readonly provider: string;
  readonly platforms: readonly string[];
  readonly isolation: string;
  readonly models: readonly {
    readonly model: string;
    readonly effort: string;
    readonly roles: readonly string[];
  }[];
};

export type LearningDailyBudgetBreakdownDto = {
  normal: number;
  calibration: number;
  realCalibration: number;
  probes: number;
  retries: number;
};

export type LearningWaitingEvidenceDto = {
  neededUnseen: number;
  availableUnseen: number;
  effectiveNoise: number;
  realAaCount: number;
  updatedAt: string;
};

export type LearningMechanismDto = {
  id: string;
  layer: string;
  actor: string;
  scopeKey?: string;
  scopeKind?: ScopeKind;
  scopeId?: string;
  memberIds?: string[];
  reviewer?: string;
  cause?: string;
  canonical: string;
  status: string;
  roots: string[];
  emptyStreak: number;
  waitingEvidence?: LearningWaitingEvidenceDto;
};

export type LearningPlatformIssueDto = {
  id: string;
  cause: string;
  finding: string;
  at: string;
  resolvedAt?: string;
  note?: string;
  resolutionNote?: string;
};

export type LearningFallbackStatusDto = {
  key: string;
  primary?: { provider: string; model: string; effort?: string };
  to?: { provider: string; model: string; effort?: string };
  reason?: "busy" | "unreachable" | "limit" | "uncertain" | "auth" | "other";
  failures: number;
  note?: string;
  switchedAt?: string;
  updatedAt: string;
};

export type LearningReplayCostSummaryDto = {
  baselineMs: number;
  candidateMs: number;
  baselineWallClockMs?: number;
  candidateWallClockMs?: number;
  logTimeRatio: number | null;
  costBand?: number;
  baselineTokens: number;
  candidateTokens: number;
  tokenRatio: number | null;
  baselineUnknownChargeCount?: number;
  candidateUnknownChargeCount?: number;
  costStatus?: "ok" | "unverified_unknown_cost" | "regressed";
  costPassed: boolean;
  costReason?: string;
};

export type LearningReplayEvidenceDto = {
  ticket?: string;
  qualified: boolean;
  unfit?: boolean;
  agreementNeeded?: number | null;
  calibrated: boolean;
  calibrationScope: "single_host" | "cross_family";
  evidenceType: "deterministic" | "blind_judge" | "mixed" | "unverified";
  repeats?: 1 | 2;
  costSummary?: LearningReplayCostSummaryDto;
  wins: number;
  total: number;
};

export type LearningRecurrenceAuditDto = {
  causalRecurrences: { key: string; workId?: string; attemptId?: string; finding: string; verifiedBy: string }[];
  pendingReviewQueue: { key: string; workId?: string; attemptId?: string; finding: string; reason: string }[];
  staleConflicts: { key: string; workId?: string; attemptId?: string; finding: string }[];
  suppliedUnused: { key: string; workId?: string; attemptId?: string }[];
  misdeclared: { key: string; workId?: string; attemptId?: string }[];
};

export type LearningAdmissionSnapshotDto = {
  versionId: string;
  ticketId: string;
  setId: string;
  protectionSetIds?: string[];
  qualified: true;
  evidenceType: "deterministic" | "blind_judge" | "mixed" | "unverified";
  calibrationManifest: string;
  calibrationScope: "single_host" | "cross_family";
  envFingerprint?: string;
  authPostureFingerprint?: string;
  effectiveNoiseAtAdopt: number;
  realAaCountAtAdopt: number;
  realAaBarActiveAtAdopt: boolean;
  agreementNeededAtAdopt: number | null;
  costPassed: true;
  adoptedAt: string;
};

export type LearningNeedsRevalidationDto = {
  needed: boolean;
  reasons: string[];
};

export type LearningVersionDto = {
  id: string;
  assetId: string;
  revision: number;
  status: AssetStatus;
  topic?: string;
  kind: AssetKind;
  content?: string;
  partialQuote?: true;
  mode: AssetMode;
  readers: { id: string }[];
  inheritedReaders?: string[];
  workOutputRecipients?: string[];
  scope: { kind: ScopeKind; id?: string };
  hash: string;
  grants: string[];
  study?: string;
  observations?: { key: string; workId?: string; attemptId?: string; finding: string; verifiedBy?: string }[];
  recurrenceAudit?: LearningRecurrenceAuditDto;
  reflection?: {
    due: boolean;
    dueReason: string;
    uses: number;
    ageDays: number;
    recurrences: number;
    carriers: { version: string; kind: AssetKind; topic: string }[];
    stages?: {
      supplied: number;
      readComplete: number;
      declared: number;
      followed: number;
      outcomes?: number;
      outcome?: {
        submitted: number;
        accepted: number;
        defect: number;
        recurrences: number;
        pendingAttribution: number;
      };
    };
    latest?: {
      key: string;
      at: string;
      verdict: string;
      summary: string;
      carriers: { version: string; kind: AssetKind; topic: string }[];
      recommendTakeBack: boolean;
    };
    didNotHold: { flagged: boolean; reasons: string[]; recommendTakeBack: boolean };
  };
  sources?: string[];
  support?: string[];
  activeGrants?: string[];
  claimSupport?: { total: number; live: number };
  splitFrom?: string;
  promotedFrom?: { version: string; projectId: string };
  admission?: "auto" | "owner_approved";
  confirmationReason?: string;
  replayEvidence?: LearningReplayEvidenceDto;
  admissionSnapshot?: LearningAdmissionSnapshotDto;
  needsRevalidation?: LearningNeedsRevalidationDto;
  needsReevaluation?: {
    targetVersion: string;
    targetMode: string;
    triggerVersion: string;
    triggerMode: string;
    triggerAction: string;
    reason: string;
    at: string;
  };
  expiresAt?: string;
  requires?: { roles: string[]; tools: string[]; evidence: string[] };
  trainingLabels?: Record<string, { expected: string }>;
  supported: boolean;
  active: boolean;
  qualified: boolean;
  conflict: boolean;
  overlaps?: string[];
  transferable?: boolean;
  transferFrom?: string;
  localMatches?: number;
  teamProject?: { id: string; revision: number };
  atomic?: { assetId: string; version: string; hash: string; expectedRevision: number }[];
  companion?: { assetId: string; version: string; hash: string; expectedRevision: number };
  jointWith?: string | { partnerVersion: string; partnerMode: string; role: string };
  baseline?: string;
  jointQualified?: boolean;
};

export type LearningPolicyDto = {
  semantic?: boolean;
  backfill?: string;
  maintenance?: string;
  models?: { bindings: Partial<Record<string, LearningRouteDto>>; dailyCalls: number; perRoot: number; timeoutSeconds: number } | null;
  revision: number;
  enabled: string[];
  memoryOnRequest?: boolean;
  sessionInheritance?: boolean;
  autoCapture?: boolean;
  captureDisabledScopes?: string[];
  replayRepeats?: 1 | 2;
  dailySteps: number;
  idleSeconds: number;
  paused: boolean;
  evolutionPaused?: boolean;
};

export type LearningSampleEvidenceDto = {
  candidateTotal: number;
  excludedNoAcceptance: number;
  effectiveProtection: number;
  effectiveRealAA: number;
  enrolledProtection: number;
  recordedRealAA: number;
  minRealAA: number;
  realAaBarActive: boolean;
  calibrationQualified: boolean;
  insufficientReasons: string[];
  excludedByReason: Record<string, number>;
  insufficientEvidence: boolean;
};

export type LearningOverviewDto = {
  roleRoutes: Record<string, LearningRouteDto[]>;
  modelMatrix?: readonly LearningModelMatrixProviderDto[];
  semanticAvailable: boolean;
  readiness?: {
    hosts: { codex: boolean; antigravity: boolean; codexHint?: string };
    semantic: { ready: boolean; reason?: string; hint?: string };
    autoConfigured?: boolean;
    pendingModelAuthorization?: boolean;
    recommendedBindings?: Partial<Record<string, LearningRouteDto>>;
  };
  lanes?: {
    memory: { idleSeconds: number; constraint?: { reason: string } };
    evolution: { idleSeconds: number; paused: boolean; constraint?: { reason: string } };
  };
  externalCalls?: number;
  unresolved?: number;
  remaining?: number;
  provider?: string;
  dailyStepsLimit?: number;
  dailyCallsLimit?: number;
  dailyCallsUsed?: number;
  dailyCallsRemaining?: number;
  dailyCallsBreakdown?: LearningDailyBudgetBreakdownDto;
  realCalibrationDailyCap?: number;
  memoryReservedFloor?: number;
  policy: LearningPolicyDto;
  day: string;
  spent: number;
  epoch: number;
  eventSeq: number;
  constraint?: { reason: string };
  jobs: {
    mode?: string;
    refs: string[];
    id: string;
    purpose: string;
    cursor: number;
    steps: number;
    state: string;
    reason?: string;
    model?: {
      key: string;
      notBefore?: number;
      route: LearningRouteDto;
      charge?: string;
      receipt?: { durationMs: number; usage?: { input?: number; output?: number; cachedInput?: number } };
    };
  }[];
  indirect: { actor: string; epoch: number; version: string; lastAt: string; via: string }[];
  mechanisms?: LearningMechanismDto[];
  platformIssues?: LearningPlatformIssueDto[];
  fallbacks?: LearningFallbackStatusDto[];
  diagnostics?: { at: string; source?: string; stage?: string; scope?: string; code: string }[];
  memoryOwnerRetry?: { watermarkId: string; source: string; recipient: string; keys: string[]; updatedAt: number }[];
  probeAudit?: {
    totalProbes: number;
    todayCalls: number;
    recent: {
      ref: string;
      studyKey: string;
      node: string;
      at: string;
      accounting: {
        callsCharged?: number;
        calls?: number;
        durationMs: number;
        usage?: { input?: number; output?: number };
        inputTokens?: number;
        outputTokens?: number;
      };
    }[];
  };
  supplies: {
    agent?: { name?: string; revision: number; agentId?: string };
    actor: string;
    version: string;
    at: string;
    via: string;
    attemptId?: string | null;
  }[];
  history?: {
    assetId: string;
    decisions: { at: string; version: string; action: string; batch?: string }[];
  }[];
  sampleEvidence?: LearningSampleEvidenceDto;
  versions: LearningVersionDto[];
};
