import { expect, it } from "vitest";
import { assessChoices, choiceSummary, measure } from "../modules/learning/team-scoring.js";

// Compare the same set across all reviewer votes, including order changes.
// Equal points do not force a label. An unissued recommendation is not a vote.
it("counts reviewer disagreements by reference independently of ranking or selection", () => {
  const key = { workId: "w", attemptId: "t", candidates: ["a", "b"] };
  const stats = choiceSummary();
  for (const [recommended, selected] of [["a", "b"], ["none", "b"], ["b", "none"]] as const) {
    const marks = key.candidates.map(ref => ({ ref, eligible: ref === "b", points: 100 }));
    const choice = { recommended, selected };
    const rating = measure({ ...key, assessment: { criterion: "fit", marks: marks.reverse() } }, ["A", "B"], choice)!;
    const scored = { ...key, ...choice, ...rating };
    const review = assessChoices(scored, [
      { ref: "b", eligible: selected === "b" }, { ref: "a", eligible: true },
    ])!;
    expect(review.recommendedEligible).toBe(recommended === "none" ? null : recommended === "b");
    expect(assessChoices(scored, [{ ref: "a", eligible: false }])!.judgmentsCompared).toBeUndefined();
    stats.add(review);
  }
  expect(stats.result()).toEqual({
    decisions: { selectedEligible: 2, selectedIneligible: 0, declinedWithEligible: 1, declinedNoneEligible: 0 },
    recommendations: { eligible: 1, ineligible: 1, none: 1, switchedToEligible: 1, declinedNoneEligible: 0, missedEligible: 1 },
    judgments: { answers: 6, approvedIneligible: 3, rejectedEligible: 1 },
  });
});
