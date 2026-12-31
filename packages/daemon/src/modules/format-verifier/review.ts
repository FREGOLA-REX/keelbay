import { z } from "zod";
import { id, permitsFileAccess, requireThat, type Host } from "../host.js";
import { sha } from "../publications.js";
import type { WorkService } from "../work.js";
import { recallScope, type AssetVersion } from "../learning/asset-contract.js";
import { practiceOf } from "../learning/practice.js";
import type { Registry } from "../learning/registry.js";
import { changedScreen, fields, legacyFlag } from "./fields.js";
import { checkDraft, type CheckDetails } from "./format-suite.js";

// Deterministic structural verifier tool. Checks JSON fields or Markdown
// sections only — never a substitute for business judgment or RSI replay.
export function registerFormatReview(host: Host, registry: Registry) {
  host.tool(
    "keelbay_individual_review",
    "Check JSON fields or Markdown sections with an approved deterministic verifier. Choose exactly one source. For work include workId and attemptId. Check the final version again after edits.",
    recallScope.extend({
      version: id,
      draft: z.string().min(1).max(4096).optional().describe("Your own exact inline draft, including whitespace. This checks only the draft."),
      inputRef: id.optional().describe("For an original under review, pass its inputRef or attempt.inputs[].ref after reading it completely."),
      artifactId: id.optional().describe("Your own UTF-8 upload for this work, before submission."),
    }),
    true,
    (actor, i, _guard, origin) => {
      const scope = registry.recall.lookupScope(actor, i, "", origin);
      const v = registry.version(i.version);
      const match = v && registry.recall.individualCheck(scope, v.id);
      requireThat(v && match, "unavailable", 404);
      requireThat(
        [i.draft, i.inputRef, i.artifactId].filter((x) => x !== undefined).length === 1,
        "choose_one_check_source",
        422,
      );
      let draft = i.draft;
      if (draft === undefined) {
        const work = host.service<WorkService>("work");
        requireThat(work && scope.workId && scope.attemptId, "work_scope_required", 422);
        if (i.artifactId) requireThat(host.has("communication") && permitsFileAccess(origin?.allowed), "purpose_denied", 403);
        draft = work.reviewText(
          actor,
          scope.workId,
          scope.attemptId,
          i.inputRef ? { inputRef: i.inputRef } : { artifactId: i.artifactId! },
        );
      } else {
        // A malformed surrogate would hash as U+FFFD, potentially matching
        // different bytes. Do not trim a draft before computing evidence.
        requireThat(draft.trim() && Buffer.from(draft).toString("utf8") === draft, "invalid_draft", 422);
      }
      requireThat(practiceOf(v)?.verifier, "no_format_verifier", 422);
      const details: CheckDetails = { fields: [], sections: [] };
      const issues = checkDraft(v.kind, draft, v, details);
      const findings = [...details.fields, ...details.sections];
      const verdict = issues.length ? "flag" : "pass";
      host.recordSupply(scope, [match], "individual_review", { check: { hash: sha(draft), verdict } });
      return {
        version: v.id,
        hash: v.hash,
        source: i.inputRef ? { inputRef: i.inputRef } : i.artifactId ? { artifactId: i.artifactId } : { draft: true },
        issues,
        ...(findings.length ? { findings } : {}),
        verdict,
        scope: v.kind === "skill" ? "field formats only" : "presence of nonempty report sections only",
      };
    },
    (a) => a !== "user" && registry.runtime.enabled("individual"),
    (schema, audience) => (audience === "agent" ? schema : schema.omit({ artifactId: true })),
  );
}

export function verifierService(registry: Registry) {
  return {
    changedScreen,
    hasVerifier: (versionId: string) => {
      const v = registry.version(versionId);
      return !!v && !!practiceOf(v)?.verifier;
    },
    historicalFlag: (v: AssetVersion, draft: string) => {
      if (v.kind === "skill") {
        const verifier = v.content ? JSON.parse(v.content).verifier : undefined;
        return verifier ? legacyFlag(draft, fields.parse(verifier)) : false;
      }
      return checkDraft(v.kind, draft, v).length > 0;
    },
    suppliedChecks: registry.recall.suppliedChecks.bind(registry.recall),
    check: (v: AssetVersion, draft: string) => checkDraft(v.kind, draft, v),
  };
}
