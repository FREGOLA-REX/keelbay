export type Source = {
  id: string;
  title: string;
  provider: string;
  workdir?: string;
  nativeIdentity: string;
  epoch: number;
  enabled: boolean;
  canIndex: boolean;
  index?: {
    state: string;
    count: number;
    gaps: number;
    first?: string;
    last?: string;
    updatedAt: string;
    follow: boolean;
  };
};
export type ProjectTrustPolicy = {
  id: string;
  projectId: string;
  allowedSources: string[];
  excludedSources: string[];
  targetSessions: string[];
  expiresAt: string;
  objective?: string;
  grantIds: string[];
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
};
export type Project = {
  id: string;
  title: string;
  revision: number;
  sources: string[];
  archived: boolean;
  trustPolicy?: ProjectTrustPolicy;
};
export type Grant = {
  automatic?: boolean;
  allowLearning: boolean;
  projectId?: string;
  id: string;
  recipient: string;
  sources: string[];
  objective: string;
  oneTime: boolean;
  state: string;
  expiresAt?: string;
  count?: number;
  includeFuture: boolean;
};
export type Overview = {
  eventSeq: number;
  sources: Source[];
  conversations: { id: string; kind: string; title: string }[];
  projects: Project[];
  grants: Grant[];
};
export type Entry = {
  source: string;
  relatedAcceptance?: import("@keelbay/core").AcceptanceState;
  ref: string;
  time: string;
  role: string;
  phase?: string;
  text: string;
  truncated?: boolean;
  clippedStart?: boolean;
  clippedEnd?: boolean;
  sourceClipped?: true;
  revision?: number;
  nextOffset?: number | null;
};
export type Result = { matches: Entry[]; nextCursor?: string; coverage: { source: string; state: string; gaps?: number }[] };
export type Preview = {
  sample: Entry[];
  nextOffset: number | null;
  preview: string;
  count: number;
  excluded: number;
  historical: number;
  clipped?: number;
};
export type Selection = {
  source?: string;
  recipient: string;
  objective: string;
  refs?: string[];
  includeFuture?: boolean;
  allowLearning?: boolean;
  oneTime?: boolean;
};
