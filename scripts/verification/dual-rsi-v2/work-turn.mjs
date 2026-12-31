// The assignment owns inputs, tools and review decisions. Keep the experiment's
// output format here, without duplicating the Work submission schema or exposing
// test fixtures, hidden checks, file counts or another participant's inputs.
export function buildLiveSeatPrompt(task, { stepRole, expectsJson, isTeamCompareReview }) {
  const lines = [
    "Use only the listed Keelbay tools. Never use a shell, filesystem or external tools.",
    "Follow the current step in keelbay_work_get. Read inline inputs there. For files use keelbay_work_open in text format through every nextOffset. Refresh work_get for the next action.",
    "For applicable methods follow resourceNotice and read the supplied readRef completely. Respect excludes. Cite only versions actually used in usedResources. A method catalog is not a source of missing task data.",
    "Distinguish a missing source from a supplied empty source or a missing entry in it. Never invent data or defaults. If blocked, identify the missing evidence and next check. Use the offered review decision when available. Otherwise, if no faithful output is possible, explain the blocker without submitting a substitute.",
    "Follow submission.requiredDecision and reviewInstruction when offered, including reviewGap for unresolved evidence. Submit only with the current submission.arguments, all required items and applicable decisions in one keelbay_work_submit call.",
  ];
  if (isTeamCompareReview) {
    lines.push("Verify each candidate. In selection put only the chosen original ref or none if no candidate qualifies. Give a concise rationale. Include candidateReviews when required. Do not rewrite a candidate.");
  } else if (stepRole === "shard") {
    lines.push("Pass on only your assigned contribution with its source details intact. Leave the complete solution to the downstream step.");
  } else if (expectsJson) {
    lines.push("For the requested result return only the exact JSON object, without prose or fences.");
  } else if (task?.exportedFn) {
    lines.push(`For the requested implementation return valid ES module JavaScript source exporting \`${task.exportedFn}\`. No external package imports, process, filesystem or I/O.`);
  }
  lines.push("Check the submission receipt. A chat reply is not delivery. If the tool reports a validation error, correct it within this turn using the returned contract.");
  return lines.join("\n");
}

async function openItemFullText(rt, workId, attemptId, ref, actor = "user") {
  let offset = 0;
  let full = "";
  while (offset !== null && offset !== undefined) {
    const page = await rt.modules.call(actor, "keelbay_work_open", {
      workId,
      attemptId,
      ref,
      format: "text",
      offset,
    });
    full += page.text ?? "";
    offset = page.nextOffset ?? null;
  }
  return full;
}

export async function resolveFinalSubmittedText(rt, finalView, preferredFinalStepId) {
  const steps = finalView.steps ?? [];
  // A report can exist while its review is blocked. Only Work can determine
  // delivery. Never replace a missing final step with an earlier draft.
  const finalStep = steps.find((s) => s.id === preferredFinalStepId);
  if (finalStep?.status !== "delivered") return { text: "", choice: null };
  const items = finalStep.attempt?.items ?? [];
  const selectionItem = items.find((i) => i.name === "selection");
  if (selectionItem) {
    const choice = (
      selectionItem.text ??
      (selectionItem.ref ? await openItemFullText(rt, finalView.workId, finalStep.attempt.id, selectionItem.ref) : "")
    ).trim();
    if (!choice || choice.toLowerCase() === "none") return { text: "", choice };
    for (const s of steps) {
      if (s.status !== "delivered" || s === finalStep) continue;
      const hit = (s.attempt?.items ?? []).find((it) => it.ref === choice);
      if (hit) {
        const txt = hit.text ?? (await openItemFullText(rt, finalView.workId, s.attempt.id, hit.ref));
        return { text: txt, choice };
      }
    }
    return { text: "", choice };
  }
  const targetItem = items.find((i) => i.name === "answer" || i.name === "result") ?? items[0];
  if (!targetItem) return { text: "", choice: null };
  if (targetItem.ref) {
    const txt = await openItemFullText(rt, finalView.workId, finalStep.attempt.id, targetItem.ref);
    return { text: txt || targetItem.text || "", choice: null };
  }
  return { text: targetItem.text ?? "", choice: null };
}
