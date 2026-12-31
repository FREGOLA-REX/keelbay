import type {
  LearningOverviewDto,
  LearningRouteDto,
  LearningSampleEvidenceDto,
  LearningVersionDto,
} from "@keelbay/core";

export type Version = LearningVersionDto;
export type Route = LearningRouteDto;
export type SampleEvidence = LearningSampleEvidenceDto;
export type Learning = LearningOverviewDto & { sampleEvidence?: LearningSampleEvidenceDto };

export const isEvolvable = (v: Pick<Version, "mode" | "kind" | "study">) =>
  v.mode !== "memory" || (v.kind === "method" && !!v.study);
