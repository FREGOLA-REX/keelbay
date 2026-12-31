import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Catalog } from "./client.js";
import type { WorkEntries } from "./work-entries.js";

const fields = z.record(z.string(), z.unknown());
const submission = z.looseObject({ next: z.string(), arguments: fields, instruction: z.string() });
const view = z.looseObject({
  workId: z.string(),
  steps: z.array(z.looseObject({
    current: z.string().optional(),
    attempt: z.looseObject({
      id: z.string(),
      inputs: z.array(z.looseObject({ ref: z.string(), file: z.unknown().optional() })),
    }).optional(),
    submission: submission.optional(),
  })),
});
const page = z.looseObject({ submission });
const ticket = (kind: string) => kind + ":" + randomBytes(8).toString("hex");
type Values = Record<string, unknown>;
type Tool = Catalog["tools"][number];

// These are argument contracts, not tool grants. Lookup and format review
// share recallScope. Direct reads and unified search can also be unscoped.
const recall = new Set(["keelbay_individual_assets", "keelbay_individual_review", "keelbay_memory_search"]);
const scopeFields = ["workId", "attemptId"];
const scopeGuide = "For this assignment copy workId and attemptId from the current work_get submission.arguments.";
const optionalScope = new Set(["keelbay_read", "keelbay_unified_search"]);

// Native stdio is private to one dispatched attempt. These are spellings
// for exact arguments, not capabilities, evidence of reading, or defaults.
// No original bytes, approval, score, or resource declarations are cached.
export class WorkArguments {
  private readonly attempt = ticket("task");
  private readonly files = new Map<string, string>();
  private work?: string;
  private consumed?: { ticket: string; refs: string[] };

  constructor(private readonly assignment: string, readonly entries?: WorkEntries) {}

  // Advertise and validate the same lookup arguments. Text entries are an
  // alternate wire format only and are expanded before schema validation.
  inputSchema(tool: Tool): Tool["inputSchema"] {
    const { inputSchema } = tool;
    if (!recall.has(tool.name)) return inputSchema;
    const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
    return { ...inputSchema, required: [...new Set([...required, ...scopeFields])] };
  }

  project(tool: Tool): Tool {
    if (tool.name === "keelbay_work_submit" && this.entries) return this.entries.project(tool);
    if (!recall.has(tool.name)) return tool;
    return { ...tool, description: scopeGuide + " " + tool.description, inputSchema: this.inputSchema(tool) };
  }

  scopeError(name: string, error: z.ZodError) {
    if (recall.has(name) && error.issues.some(issue => scopeFields.some(field => issue.path[0] === field)))
      return new Error("turn_assignment_required: " + scopeGuide + " Do not substitute a different task.");
  }

  private present(s: z.infer<typeof submission>) {
    const a = s.arguments;
    if (a.workId !== this.work || a.attemptId !== this.assignment) return s;
    if (s.next === "keelbay_work_open") {
      const file = typeof a.ref === "string" && this.files.get(a.ref);
      if (!file) return s;
      return {
        ...s,
        arguments: { ...a, attemptId: this.attempt, ref: file },
        instruction: "For this attempt only, use openAs as ref in work_open. Keep the same ref for all pages. " + s.instruction,
      };
    }
    if (s.next !== "keelbay_work_submit") return s;
    if (this.entries) s = { ...s, instruction: this.entries.guide() + " " + s.instruction };
    if (!Array.isArray(a.consumed) ||
        !a.consumed.length || !a.consumed.every(ref => typeof ref === "string")) return s;
    // Issue the set only from the daemon's ready-to-submit response. A
    // partial page or a list of still outstanding refs cannot issue it.
    const refs = a.consumed;
    if (!this.consumed) this.consumed = { ticket: ticket("inputs"), refs };
    const issued = this.consumed;
    if (refs.length !== issued.refs.length || !refs.every((ref, i) => ref === issued.refs[i])) return s;
    return {
      ...s,
      arguments: { ...a, attemptId: this.attempt, consumed: [issued.ticket] },
      instruction: "The inputs: value declares this whole set. For selection, review or changes, use the original attempt.inputs[].ref. " + s.instruction,
    };
  }

  result(name: string, args: Values, result: unknown): unknown {
    if (name === "keelbay_work_open" && this.work && args.workId === this.work && args.attemptId === this.assignment) {
      const data = page.safeParse(result);
      return data.success ? { ...data.data, submission: this.present(data.data.submission) } : result;
    }
    if (name !== "keelbay_work_get") return result;
    const data = view.safeParse(result);
    // An empty request can only succeed on a bound Work dispatch. Pin the
    // response to this credential's assignment before issuing any spelling.
    if (!data.success || (Object.keys(args).length && data.data.workId !== args.workId) ||
        (this.work && this.work !== data.data.workId)) return result;
    const step = data.data.steps.find(s => s.current === this.assignment && s.attempt?.id === this.assignment);
    if (!step?.submission || !step.attempt || (!step.attempt.inputs.length && !this.entries)) return result;
    this.work = data.data.workId;
    for (const item of step.attempt.inputs) {
      if (!item.file) continue;
      if (!this.files.has(item.ref)) this.files.set(item.ref, ticket("file") + "-" + this.files.size);
      item.openAs = this.files.get(item.ref);
    }
    step.submission = this.present(step.submission);
    return data.data;
  }

  request(name: string, args: Values): Values {
    if (!this.work || args.workId !== this.work) return args;
    if (args.attemptId !== this.attempt && args.attemptId !== this.assignment) return args;
    // Translate an explicitly supplied ticket only. Never fill a missing
    // scope, change a resource ref or transfer the ticket to another work.
    if (recall.has(name) || optionalScope.has(name))
      return args.attemptId === this.attempt ? { ...args, attemptId: this.assignment } : args;
    if (name === "keelbay_work_open") {
      const ref = [...this.files].find(([, value]) => value === args.ref)?.[0];
      return { ...args, attemptId: this.assignment, ref: ref ?? args.ref };
    }
    if (name !== "keelbay_work_submit") return args;
    const consumed = args.consumed;
    return {
      ...args, attemptId: this.assignment,
      ...(this.consumed && Array.isArray(consumed) && consumed.length === 1 && consumed[0] === this.consumed.ticket
        ? { consumed: this.consumed.refs.slice() } : {}),
    };
  }
}
