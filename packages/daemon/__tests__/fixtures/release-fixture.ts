import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, vi } from "vitest";
import type { Delivery, WorkOverview, WorkQuestion } from "@keelbay/core";
import type { Attempt, Evidence, Step, Verification, Work } from "../../src/modules/model.js";
import type { WorkService } from "../../src/modules/work.js";
import type { WorkResults } from "../../src/modules/work-results.js";
import type { Publications } from "../../src/modules/publications.js";
import { createRuntime, seedDemoRoom, type DaemonRuntime } from "../../src/runtime.js";

let rt: DaemonRuntime,
  home: string,
  n = 0;
const originalRoom = "room_dev",
  roomId = "compat",
  builder = "s_builder",
  lead = "s_lead",
  reviewer = "s_reviewer";
// The dynamic module dispatcher returns unknown. Keep the projected fields
// used by these fixtures at its boundary, and derive domain data from Work.
type Assignment = { workId: string; attemptId: string };
type Original = Evidence & { sharedVersion?: { status: string }; reviewSource?: object };
type Selection = { workId: string; expectedRevision: number; selection: string };
type Decision = ReturnType<WorkService["acceptance"]["history"]>[number];
type Page = Awaited<ReturnType<WorkResults["list"]>>;
type ResultRow = Page["results"][number] & { releaseId?: string; acceptanceId?: string; availableReaders?: string[] };
type Detail = Pick<Work, "workId" | "revision" | "objective" | "attempts"> & {
  state: string; progressStamp?: string; verifications?: Verification[]; accepted?: Decision; acceptances: Decision[];
  steps: (Step & {
    status: string; attempt?: Omit<Attempt, "inputs"> & { inputs: Original[] };
    release?: { inputs: Original[]; digest: string }; pendingReports?: Original[];
    resources?: unknown[]; delivery?: Delivery; verification?: Verification[];
    submission?: { arguments: { consumed: string[] }; instruction: string };
  })[];
  actions?: { arguments: object }[]; askUser?: Selection; selection?: string;
  userDecision?: string; clarification?: WorkQuestion; questions?: WorkQuestion[];
};
type Responses = {
  work_get: Detail;
  work_start: Assignment & { delivery?: Delivery; state?: string; guidance?: string };
  work_dispatch: Assignment;
  plan_set: { workId: string };
  work_overview: WorkOverview;
  work_answer: { replayed: boolean; dispatchPending?: boolean };
  work_ask: { replayed: boolean };
  work_publish_preview: { preview: string };
  work_publish: { releaseId: string };
  work_withdraw: { affected: {workId: string; stepId: string}[] };
  work_releases: { releaseId: string; binding: { releaseId: string; requireCurrent: boolean }; availableReaders: string[] }[];
  work_open: Extract<ReturnType<Publications["open"]>, { nextOffset: number | null }>;
  work_results: Omit<Page, "results"> & {results: ResultRow[]};
  project_set: { id: string; revision: number };
  access_history: { workCount: number; recipients: {actor: string; reads: number; lastIndirectAt?: string}[]; works: {state: string}[] };
  memory_search: { entries: unknown[] };
  search: { matches: unknown[] };
};
type Reply<K extends string> = K extends keyof Responses ? Responses[K] : unknown;
export function required<T>(value: T | null | undefined): T {
  if (value == null) throw Error("Expected a value in the fixture response");
  return value;
}

const call = async <K extends string>(name: K, body: object, actor = "user") =>
  await rt.modules.call(actor, "keelbay_" + name, body) as Reply<K>;
const get = (workId: string, actor = "user") => call("work_get", { workId }, actor);
const releaseList = (actor = lead) => call("work_releases", { roomId }, actor);
const key = () => "test" + ++n;
const start = (assignee: string, inputs: object[] = [], room = roomId, actor = "user") =>
  call(
    "work_start",
    {
      roomId: room,
      assignee,
      objective: "Check account " + key(),
      effect: "local",
      requiredItems: ["contract"],
      inputs,
      idempotencyKey: key(),
    },
    actor,
  );
const submit = (w: Assignment, actor: string, item: object, consumed: string[] = []) =>
  call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      consumed,
      items: [{ name: "contract", ...item }],
      idempotencyKey: key(),
    },
    actor,
  );
async function accept(workId: string, actor = "user") {
  const w = await get(workId, actor);
  await call(
    "work_accept",
    {
      workId,
      expectedRevision: w.revision,
      attemptIds: w.steps.map(s => s.current),
      note: "private review notes",
      idempotencyKey: key(),
    },
    actor,
  );
  const result = await get(workId, actor);
  if (!result.accepted) throw Error("Expected a recorded acceptance");
  return { ...result, accepted: result.accepted };
}
const approved = async (item: object = { text: '{"unit":"CNY","v":3}' }) => {
  const w = await start(builder, [], originalRoom);
  await submit(w, builder, item);
  return accept(w.workId);
};
const choice = (w: Detail, readers = [lead, reviewer], supportPrevious = false) => ({
  workId: w.workId,
  acceptanceId: required(w.accepted).id,
  ref: required(w.steps[0].attempt?.items)[0].ref,
  roomId,
  readers,
  supportPrevious,
});
async function publish(w: Detail, readers?: string[], support = false) {
  const selection = choice(w, readers, support);
  const { preview } = await call("work_publish_preview", selection);
  return call("work_publish", { ...selection, preview, idempotencyKey: key() });
}
function stop() {
  rt.modules.close();
  rt.store.close();
}
async function restart() {
  stop();
  restore();
  await rt.modules.tick();
}
function restore() {
  rt = createRuntime({ native: () => [], hydrate: true });
}

async function replaceContract(w: Pick<Work, "workId">) {
  await call("work_revise", {
    workId: w.workId,
    expectedRevision: 1,
    objective: "Interface revision 4",
    step: { id: "s1", assignee: builder, title: "v4", produces: ["contract"], effect: "local" },
    idempotencyKey: key(),
  });
  const revision = await call("work_dispatch", {
    workId: w.workId,
    stepId: "s1",
    expectedRevision: 2,
    idempotencyKey: key(),
  });
  await submit(revision, builder, { text: '{"v":4}' });
  return accept(w.workId);
}

const directory = (query: object = {}) => call("work_results", query);

export function useReleaseFixture() {
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "keelbay-releases-"));
    vi.stubEnv("KEELBAY_HOME", home);
    rt = createRuntime({ native: () => [] });
    await seedDemoRoom(rt);
    rt.bus.createRoom({ id: roomId, title: "Compatibility", createdBy: "user" });
    for (const id of [lead, builder, reviewer])
      await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_" + id.slice(2) });
    rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(roomId), roomId, sessionId: lead, delegate: true, auto: true, accept: true });
    rt.persist();
  });
  afterEach(() => {
    stop();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
}

export { rt, home, originalRoom, roomId, builder, lead, reviewer, call, get, releaseList, key, start,
  submit, accept, approved, choice, publish, stop, restart, restore, replaceContract, directory };
