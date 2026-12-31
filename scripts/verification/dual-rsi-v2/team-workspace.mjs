// Public inputs supported by the training room, previously declared by
// the corpus preflight. This module must not import any cases or policies.
export const trainingDomain = Object.freeze([
    "partitioned|independent|independent",
    "partitioned|serial|independent",
    "single|independent|independent",
    "shared|independent|independent",
    "shared|independent|self",
    "single|independent|self",
  ].map(key => {
    const [fileAccess, dependency, reviewRequirement] = key.split("|");
    return Object.freeze({ fileAccess, dependency, reviewRequirement });
  }));

export function layoutKey({ fileAccess, dependency, reviewRequirement }) {
  return [fileAccess, dependency, reviewRequirement].join("|");
}

export function teamRoomScope() {
  return [
    "Room scope: these are all supported combinations of pre-work input properties.",
    "This is the complete local domain, not a product of the individual value lists.",
    "All listed inputs need a unique applicable rule. Do not extrapolate additional combinations.",
    JSON.stringify(trainingDomain),
  ].join("\n");
}
