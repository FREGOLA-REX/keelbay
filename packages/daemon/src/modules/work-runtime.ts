import type { WorkResults } from "./work-results.js";
import type { WorkInputs } from "./work-inputs.js";
import type { WorkHistory } from "./work-history.js";
import type { WorkEvidence } from "./work-evidence.js";
import type { WorkReleases } from "./work-releases.js";
import type { WorkAcceptance } from "./work-acceptance.js";
import type { Publications } from "./publications.js";
import type { WorkDispatch } from "./work-dispatch.js";
import type { QuestionIndex } from "./work-clarification.js";
import type { ActiveDeliveryIndex, WorkNotificationRecord } from "./work-delivery.js";
import type { Host } from "./host.js";
import type { Work } from "./model.js";

// The attempt ceiling is shared by admission, recovery and the views
// offering those actions. Reaching it must never present a new action.
export const MAX_ATTEMPTS = 96;
export const now = () => new Date().toISOString();

// Construction is centralized. Each participant receives only the ports
// for its own role, all referring to the same transaction-local records.
export type WorkServices = {
  readonly host: Host;
  readonly history: WorkHistory;
  readonly inputs: WorkInputs;
  readonly releases: WorkReleases;
  readonly publications: Publications;
  readonly records: Map<string, Work>;
  readonly acceptance: WorkAcceptance;
  readonly questions: QuestionIndex;
  readonly deliveries: ActiveDeliveryIndex;
  readonly dispatch: WorkDispatch;
  readonly requests: Map<string, string>;
  readonly evidence: WorkEvidence;
  readonly results: WorkResults;
  readonly notifications: Map<string, WorkNotificationRecord>;
};
