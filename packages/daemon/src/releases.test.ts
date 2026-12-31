import { inspectVault } from "./vault.js";
import { sha } from "./modules/publications.js";
import { cpSync, copyFileSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, linkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { storeArtifact } from "./artifacts.js";
import { DatabaseSync } from "node:sqlite";
import { Publications } from "./modules/publications.js";

import {
  rt, home, originalRoom, roomId, builder, lead, reviewer, call, get, releaseList, key, start,
  submit, accept, approved, choice, publish, stop, restore, restart, replaceContract, directory, useReleaseFixture, required,
} from "../__tests__/fixtures/release-fixture.js";

useReleaseFixture();

it("publishes only the selected accepted original and authorizes an exact worker and coordinator", async () => {
  const w = await approved(),
    args = choice(w);
  expect(await releaseList()).toEqual([]);
  const before = rt.bus.deliveries.length;
  await expect(call("work_publish_preview", args, builder)).rejects.toMatchObject({ status: 403 });
  await expect(call("work_publish_preview", { ...args, acceptanceId: "someone-else" })).rejects.toThrow();
  const { preview } = await call("work_publish_preview", args);
  const cmd = { ...args, preview, idempotencyKey: key() };
  await expect(call("work_publish", { ...cmd, readers: [builder] })).rejects.toThrow("preview_changed");
  const { releaseId } = await call("work_publish", cmd);
  expect((await call("work_publish", cmd)).releaseId).toBe(releaseId);
  expect(rt.bus.deliveries.length).toBe(before);
  expect((await releaseList()).map(i => i.releaseId)).toEqual([releaseId]);
  expect(JSON.stringify(await releaseList())).not.toMatch(/private review|Check account|CNY/);
  await expect(get(w.workId, lead)).rejects.toThrow("unavailable");
  await expect(call("read", { ref: releaseId }, lead)).rejects.toThrow();
  expect(rt.store.reads.forWork(w.workId).filter((r) => r.actor === lead)).toEqual([]);
  await expect(start(builder, [{ releaseId }], roomId, lead)).rejects.toThrow("release_unavailable");
  await expect(start(reviewer, [{ releaseId }], originalRoom)).rejects.toThrow("release_unavailable");
  expect(rt.bus.deliveries.length).toBe(before);
  const second = await start(reviewer, [{ releaseId, check: { kind: "json" } }], roomId, lead);
  await expect(submit(second, reviewer, { text: "blind approval" }, [releaseId])).rejects.toThrow("original_not_read");
  const assigned = (await get(second.workId, reviewer)).steps[0].attempt;
  expect(required(assigned).inputs).toMatchObject([
    { ref: releaseId, text: '{"unit":"CNY","v":3}', contentHash: required(w.steps[0].attempt?.items)[0].contentHash },
  ]);
  expect(JSON.stringify(assigned)).not.toMatch(/private review|Check account/);
  await submit(second, reviewer, { text: "consumed v3" }, [releaseId]);
  const used = await accept(second.workId, lead);
  expect(used.state).toBe("completed");
  expect(used.accepted.bindingsSnapshot[0].inputs).toEqual([releaseId]);
  expect(used.accepted.bindingsSnapshot[0].consumed).toEqual([releaseId]);
  expect(required(used.verifications).some(v => v.rule.kind === "json" && v.outcome === "passed")).toBe(true);
  await restart();
  expect((await get(second.workId, lead)).state).toBe("completed");
  const oldPreview = await call("work_publish_preview", args);
  await call("work_withdraw", { releaseId });
  await call("work_withdraw", { releaseId });
  await expect(call("work_publish", { ...args, preview: oldPreview.preview, idempotencyKey: key() })).rejects.toThrow(
    "preview_changed",
  );
  expect(await releaseList()).toEqual([]);
  expect((await call("work_publish", cmd)).releaseId).toBe(releaseId);
  expect(await releaseList()).toEqual([]);
  expect((await get(second.workId)).acceptances[0].status).toBe("suspended");
  expect(required((await get(w.workId)).accepted).id).toBe(w.accepted.id);
  await expect(get(second.workId, lead)).rejects.toThrow("resource_withdrawn");
  await expect(
    call("work_open", { ref: releaseId, workId: second.workId, attemptId: second.attemptId }, lead),
  ).rejects.toThrow("unavailable");
});

it("presents usable room aliases only to authorized delegates and rechecks binding after rename and rejoin", async () => {
  const source = await approved();
  const { releaseId } = await publish(source);
  const before = rt.bus.deliveries.length;
  const active = () => releaseList().then((rows) => rows[0].availableReaders);
  expect(await active()).toEqual(["@lead", "@reviewer"]);
  expect((await call("work_releases", { workId: source.workId }))[0].availableReaders).toEqual([lead, reviewer]);
  expect(JSON.stringify(await releaseList())).not.toMatch(/s_builder|s_lead|s_reviewer|Check account|private review/);
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(originalRoom), roomId: originalRoom, sessionId: reviewer, delegate: true, auto: false, accept: false });
  await expect(releaseList(reviewer)).rejects.toMatchObject({ status: 403 });
  rt.bus.updateSession({ sessionId: reviewer, alias: "renamed" });
  expect(await active()).toEqual(["@lead", "@renamed"]);
  await expect(start("@reviewer", [{ releaseId }], roomId, lead)).rejects.toThrow("not_active_member");
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  expect(await active()).toEqual(["@lead"]);
  await expect(start("@renamed", [{ releaseId }], roomId, lead)).rejects.toThrow("release_unavailable");
  expect(rt.bus.deliveries.length).toBe(before);
});

it("checks the whole readership before routing an upstream result to a reviewer", async () => {
  const { releaseId } = await publish(await approved(), [lead, builder]);
  const extra = await publish(await approved(), [lead, reviewer]);
  const before = rt.bus.deliveries.length;
  const items = await releaseList();
  const aliases = (id: string) => required(items.find(i => i.releaseId === id)).availableReaders;
  expect(aliases(extra.releaseId)).toEqual(["@lead", "@reviewer"]);
  expect(aliases(releaseId)).toEqual(["@builder", "@lead"]);
  await expect(
    call(
      "plan_set",
      {
        roomId,
        objective: "Check both",
        autoDispatch: true,
        idempotencyKey: key(),
        steps: [
          {
            id: "count",
            title: "Prepare",
            assignee: "@builder",
            effect: "local",
            produces: ["draft"],
            sources: [{ releaseId }],
          },
          {
            id: "check",
            title: "Review",
            assignee: "@reviewer",
            effect: "local",
            produces: ["answer"],
            sources: [{ releaseId: extra.releaseId }],
            inputs: [{ stepId: "count", item: "draft" }],
          },
        ],
      },
      lead,
    ),
  ).rejects.toThrow("release_audience_denied");
  expect(await call("work_list", { roomId }, lead)).toEqual([]);
  expect(rt.bus.deliveries.length).toBe(before);
});

it("distinguishes original refs from guidance without losing inherited release restrictions", async () => {
  const work = await approved();
  const { releaseId } = await publish(work);
  const target = await start(reviewer, [{ releaseId }], roomId, lead);
  const step = (await get(target.workId, reviewer)).steps[0];
  expect(required(step.attempt).inputs[0].ref).toBe(releaseId);
  expect(required(step.attempt).inputs[0].resources).toBeUndefined();
  expect(step.resources).toBeUndefined();
  expect(required(step.submission).arguments.consumed).toEqual([releaseId]);
  expect(required(step.submission).instruction).toMatch(/consumed.*usedResources/);
  expect(required(step.submission).instruction).toContain("sharedVersion.workRevision");
  expect(required(step.submission).instruction).not.toContain(releaseId);
  const args = { ...required(step.submission).arguments, items: [{ name: "contract", text: "Derived conclusion" }] };
  await expect(call("work_submit", { ...args, usedResources: [releaseId] }, reviewer)).rejects.toThrow(
    "resource_not_supplied",
  );
  const pending = (await get(target.workId, reviewer)).steps[0];
  expect(required(pending.submission).arguments).toEqual(required(step.submission).arguments);
  expect(required(pending.attempt).consumption).toBeUndefined();
  await call("work_submit", args, reviewer);
  const accepted = await accept(target.workId, lead);
  const result = required(accepted.steps[0].attempt);
  expect(required(result.consumption).refs).toEqual([releaseId]);
  expect(required(result.consumption).resources).toBeUndefined();
  expect(required(result).inputs[0].resources).toContain(releaseId);
  expect(required(result.items)[0].resources).toContain(releaseId);
  await restart();
  await call("work_withdraw", { releaseId });
  expect(required((await get(target.workId)).acceptances.at(-1)).status).toBe("suspended");
});

it("does not serve instructions, originals or additional guidance for a dispatched current-only input after replacement", async () => {
  await call("learning_configure", {
    expectedRevision: 0,
    enabled: ["memory"],
    dailySteps: 5,
    idleSeconds: 1,
    paused: false,
  });
  const source = await approved({ text: "only-for-this-version" });
  const first = await publish(source, undefined, true);
  const current = await start(reviewer, [{ releaseId: first.releaseId }]);
  const { workId, attemptId } = current;
  const memory = () => call("memory_search", { workId, attemptId, query: "invoice" }, reviewer);
  expect((await memory()).entries).toEqual([]);
  await replaceContract(source);
  await restart();
  const before = rt.store.reads.forWork(workId);
  const view = await get(workId, reviewer);
  expect(view.steps[0].status).toBe("needs_recheck");
  expect(view.steps[0].submission).toBeUndefined();
  expect(view.steps[0].attempt).toBeUndefined();
  expect(JSON.stringify(view)).not.toContain("only-for-this-version");
  await expect(memory()).rejects.toThrow("stale_attempt");
  await expect(call("work_open", { workId, attemptId, ref: first.releaseId }, reviewer)).rejects.toThrow("unavailable");
  await expect(submit(current, reviewer, { text: "late" }, [first.releaseId])).rejects.toThrow();
  expect(rt.store.reads.forWork(workId)).toEqual(before);
});

it("pins both sides independently through a third work, even if the comparison itself allows historical use", async () => {
  const source = await approved();
  const published = await publish(source, undefined, true);
  const branch = async (requireCurrent: boolean) => {
    const input = { releaseId: published.releaseId, requireCurrent };
    const comparison = await start(reviewer, [input]);
    const [assigned] = (await get(comparison.workId, reviewer)).steps;
    await call(
      "work_submit",
      {
        ...required(assigned.submission).arguments,
        items: [{ name: "contract", text: "verified" }],
      },
      reviewer,
    );
    const checked = await accept(comparison.workId);
    const next = await publish(checked, undefined, true);
    const result = await start(lead, [{ releaseId: next.releaseId, requireCurrent: false }]);
    const [last] = (await get(result.workId, lead)).steps;
    expect(required(last.attempt).inputs[0]).toMatchObject({ ref: next.releaseId, text: "verified" });
    expect(required(last.attempt).inputs[0].resources).toEqual([published.releaseId]);
    await call(
      "work_submit",
      {
        ...required(last.submission).arguments,
        items: [{ name: "contract", text: "based on verification" }],
      },
      lead,
    );
    return [checked, await accept(result.workId)];
  };
  const pinned = await branch(false);
  const dependent = await branch(true);
  const replacement = await replaceContract(source);
  const count = rt.bus.deliveries.length;
  await restart();
  for (const w of pinned) expect(required((await get(w.workId)).accepted).id).toBe(w.accepted.id);
  for (const w of dependent) {
    const current = await get(w.workId);
    expect(current.state).toBe("blocked");
    expect(current.acceptances).toMatchObject([{ id: w.accepted.id, status: "suspended" }]);
    expect(required(current.steps[0].attempt).inputs[0].text).not.toContain('"v":4');
  }
  const { affected } = await call("work_withdraw", { releaseId: published.releaseId });
  expect(new Set(affected.map(row => row.workId))).toEqual(
    new Set([...pinned, ...dependent].map((w) => w.workId)),
  );
  await restart();
  for (const w of [...pinned, ...dependent]) expect((await get(w.workId)).state).toBe("blocked");
  expect(required((await get(source.workId)).accepted).id).toBe(replacement.accepted.id);
  expect(rt.bus.deliveries.length).toBe(count);
});

it("prioritizes a withdrawn input over an earlier historical input regardless of order", async () => {
  const source = await approved();
  const a = { releaseId: (await publish(source, undefined, true)).releaseId };
  const b = { releaseId: (await publish(await approved())).releaseId };
  const targets = [await start(reviewer, [a, b]), await start(reviewer, [b, a])];
  await replaceContract(source);
  await call("work_withdraw", b);
  for (const { workId } of targets) {
    expect((await get(workId)).steps[0].status).toBe("stale");
    expect((await get(workId, reviewer)).steps[0].attempt).toBeUndefined();
  }
  const before = await get(targets[0].workId);
  expect(required(before.steps[0].attempt).inputs.map(i => required(i.sharedVersion).status)).toEqual(["supported", "unavailable"]);
  await call("work_withdraw", a);
  const after = await get(targets[0].workId);
  expect(after.steps[0].status).toBe(before.steps[0].status);
  expect(after.progressStamp).not.toBe(before.progressStamp);
  expect(required(after.steps[0].attempt).inputs.map(i => required(i.sharedVersion).status)).toEqual(["unavailable", "unavailable"]);
});

it("distinguishes same-named current and pinned originals in the assigned and owner views", async () => {
  const source = await approved();
  const first = await publish(source, undefined, true);
  const next = await publish(await replaceContract(source));
  const target = await start(
    reviewer,
    [{ releaseId: next.releaseId }, { releaseId: first.releaseId, requireCurrent: false }],
    roomId,
    lead,
  );
  await restart();
  const before = rt.store.reads.forWork(target.workId);
  for (const actor of [reviewer, lead, "user"]) {
    const rows = await call("work_list", { roomId }, actor);
    expect(rows).toMatchObject([
      { workId: target.workId, state: "working", steps: [{ id: "s1", status: "assignment_sent" }] },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/sharedVersion|release:|CNY|contract|attemptId/);
  }
  expect(rt.store.reads.forWork(target.workId)).toEqual(before);
  for (const actor of [reviewer, lead, "user"]) {
    const job = await get(target.workId, actor);
    const inputs = required(job.steps[0].attempt).inputs;
    expect(inputs).toMatchObject([
      {
        name: "contract",
        ref: next.releaseId,
        sharedVersion: { workRevision: 2, status: "current", requireCurrent: true },
      },
      {
        name: "contract",
        ref: first.releaseId,
        sharedVersion: { workRevision: 1, status: "supported", requireCurrent: false },
      },
    ]);
    expect(JSON.stringify(inputs)).not.toContain(source.workId);
    expect(JSON.stringify(inputs)).not.toMatch(/Interface revision|private review|Check account/);
  }
  await submit(target, reviewer, { text: "compared both" }, [next.releaseId, first.releaseId]);
  const result = await accept(target.workId, lead);
  expect(result.accepted.bindingsSnapshot[0].consumed).toEqual([next.releaseId, first.releaseId]);
  expect(JSON.stringify((await get(target.workId)).attempts)).not.toContain("sharedVersion");
});

it("pins an explicitly supported version across replacement but a current-only consumer must recheck", async () => {
  const w = await approved(),
    { releaseId } = await publish(w, undefined, true);
  const pinned = await start(reviewer, [{ releaseId, requireCurrent: false }]);
  const current = await start(lead, [{ releaseId }]);
  for (const [work, actor] of [
    [pinned, reviewer],
    [current, lead],
  ] as const) {
    await get(work.workId, actor);
    await submit(work, actor, { text: "checked v3" }, [releaseId]);
    await accept(work.workId);
  }
  await replaceContract(w);
  await restart();
  const [older] = (await directory({ status: "supported" })).results;
  expect(older).toMatchObject({ releaseId, workRevision: 1, objective: w.objective });
  expect((await directory({ query: "revision 4" })).results).toEqual([]);
  const { workId, attemptId, ref } = older;
  expect((await call("work_open", { workId, attemptId, ref, releaseId, format: "text" })).text).toContain('"v":3');
  const retained = await get(pinned.workId);
  expect(retained.state).toBe("completed");
  expect(required(retained.steps[0].attempt).inputs[0].text).toContain('"v":3');
  expect((await get(current.workId)).steps[0].status).toBe("needs_recheck");
  expect((await get(current.workId)).accepted).toBeUndefined();
  await expect(start(reviewer, [{ releaseId }])).rejects.toThrow();
  await call("work_withdraw", { releaseId });
  expect((await get(pinned.workId)).state).toBe("blocked");
});

it("refuses cycles and propagation beyond the original audience and suspends dependent work transitively", async () => {
  const w = await approved(),
    a = await publish(w, undefined, true);
  async function consume(releaseId: string, actor: string) {
    const work = await start(actor, [{ releaseId, requireCurrent: false }]);
    await get(work.workId, actor);
    await submit(work, actor, { text: "derived" }, [releaseId]);
    return accept(work.workId);
  }
  const second = await consume(a.releaseId, reviewer);
  await expect(publish(second, [builder])).rejects.toThrow("release_audience_denied");
  const b = await publish(second, undefined, true);
  const third = await consume(b.releaseId, lead);
  await expect(
    call("work_revise", {
      workId: second.workId,
      expectedRevision: 1,
      objective: "Cycle",
      step: {
        id: "s1",
        assignee: reviewer,
        title: "Loop",
        produces: ["contract"],
        effect: "local",
        sources: [{ releaseId: b.releaseId }],
      },
      idempotencyKey: key(),
    }),
  ).rejects.toThrow("release_cycle");
  const independent = await approved({ text: "unrelated" });
  await restart();
  const impact = await call("work_withdraw", { releaseId: a.releaseId });
  expect(new Set(impact.affected.map(x => x.workId))).toEqual(new Set([second.workId, third.workId]));
  await restart();
  for (const work of [second, third]) expect((await get(work.workId)).state).toBe("blocked");
  expect(required((await get(independent.workId)).accepted).id).toBe(independent.accepted.id);
  expect(await releaseList()).toEqual([]);
});

it("requires fresh reader bindings even after rejoin and rolls back an interrupted publish", async () => {
  const w = await approved(),
    selection = choice(w);
  const { preview } = await call("work_publish_preview", selection);
  const cmd = { ...selection, preview, idempotencyKey: key() };
  const db = new DatabaseSync(rt.paths.db);
  try {
    db.exec(
      "CREATE TRIGGER reject_publish BEFORE INSERT ON module_records WHEN NEW.scope='work.releases' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    await expect(call("work_publish", cmd)).rejects.toThrow("interrupted");
    expect(await releaseList()).toEqual([]);
    db.exec("DROP TRIGGER reject_publish");
  } finally {
    db.close();
  }
  const { releaseId } = await call("work_publish", cmd);
  const w2 = await start(reviewer, [{ releaseId }]);
  await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_reviewer" });
  await expect(call("work_publish", { ...cmd, idempotencyKey: key() })).rejects.toThrow("preview_changed");
  await expect(start(reviewer, [{ releaseId }])).rejects.toThrow("release_unavailable");
  expect((await get(w2.workId)).state).toBe("blocked");
});

it.each([false, true])("keeps cross-room reads bound to the exact attempt and verified file (restore after first page: %s)", async relocate => {
  const bytes = Buffer.from("核算".repeat(15000) + "end");
  const file = storeArtifact(rt, {
    content: bytes,
    name: "v3.txt",
    mime: "text/plain",
    sender: rt.bus.sessions.get(builder)!,
    conversationId: originalRoom,
  });
  const w = await start(builder, [], originalRoom);
  await submit(w, builder, { kind: "file", artifactId: file.id, text: "version 3" });
  const ref = required((await get(w.workId)).steps[0].attempt?.items)[0].ref;
  const open = (workId: string, attemptId: string, ref: string, offset: number, actor = "user") =>
    call("work_open", { workId, attemptId, ref, offset }, actor);
  let page = await open(w.workId, w.attemptId, ref, 0);
  await open(w.workId, w.attemptId, ref, required(page.nextOffset));
  const { releaseId } = await publish(await accept(w.workId));
  const target = await start(reviewer, [{ releaseId }]);
  await get(target.workId, reviewer);
  expect(rt.modules.artifactAccess(reviewer, file.id)).toBeUndefined();
  expect(rt.store.provenance.prior(reviewer, 1)).toContain(releaseId);
  expect(rt.store.reads.forWork(target.workId).filter((v) => v.actor === reviewer)).toHaveLength(0);
  page = await open(target.workId, target.attemptId, releaseId, 0, reviewer);
  if (relocate) {
    const saved = rt.paths;
    stop();
    const copy = join(home, "restored");
    mkdirSync(copy);
    copyFileSync(saved.db, join(copy, "keelbay.db"));
    cpSync(saved.artifacts, join(copy, "artifacts"), { recursive: true });
    vi.stubEnv("KEELBAY_HOME", copy);
    restore();
    await rt.modules.tick();
    expect(rt.modules.artifactAccess(reviewer, file.id)).toBeUndefined();
    expect(rt.bus.artifacts.get(file.id)!.storageKey).toEqual(join(rt.paths.artifacts, file.hash));
    expect(rt.store.reads.forWork(target.workId).filter((v) => v.actor === reviewer)).toHaveLength(1);
  }
  await expect(submit(target, reviewer, { text: "partial" }, [releaseId])).rejects.toThrow("original_not_read");
  const end = await open(target.workId, target.attemptId, releaseId, required(page.nextOffset), reviewer);
  expect(Buffer.concat([page, end].map((p) => Buffer.from(required(p.contentBase64), "base64")))).toEqual(bytes);
  const current = rt.bus.artifacts.get(file.id)!.storageKey;
  writeFileSync(current, "corrupt");
  await expect(open(target.workId, target.attemptId, releaseId, 0, reviewer)).rejects.toThrow("artifact_changed");
  await expect(submit(target, reviewer, { text: "bad" }, [releaseId])).rejects.toThrow("artifact_changed");
  writeFileSync(current, bytes);
  await submit(target, reviewer, { text: "reviewed" }, [releaseId]);
  expect((await accept(target.workId)).state).toBe("completed");
  await call("work_withdraw", { releaseId });
  expect(readFileSync(current)).toEqual(bytes);
  if (relocate) {
    await restart();
    expect((await get(target.workId)).state).toBe("blocked");
    await expect(open(target.workId, target.attemptId, releaseId, 0, reviewer)).rejects.toThrow();
    expect(readFileSync(file.storageKey)).toEqual(bytes);
  }
});

it("keeps display versions outside the approved input digest and rechecks currency before dispatch", async () => {
  const source = await approved();
  const { releaseId } = await publish(source, undefined, true);
  const pending = async (requireCurrent: boolean) => {
    const { workId } = await call("work_start", {
      roomId,
      assignee: reviewer,
      effect: "external",
      objective: "Approval check",
      requiredItems: ["result"],
      inputs: [{ releaseId, requireCurrent }],
      idempotencyKey: key(),
    });
    const [s] = (await get(workId)).steps;
    expect(required(s.release).inputs[0].sharedVersion).toEqual({ workRevision: 1, status: "current", requireCurrent });
    return {
      workId,
      stepId: s.id,
      expectedRevision: 1,
      reviewedInputDigest: required(s.release).digest,
      idempotencyKey: key(),
      reason: "Approved the exact archived bytes",
    };
  };
  const pinned = await pending(false);
  const latest = await pending(true);
  await replaceContract(source);
  const before = rt.bus.deliveries.length;
  expect((await get(latest.workId)).steps[0].release).toBeUndefined();
  await expect(call("work_dispatch", latest)).rejects.toThrow();
  expect(rt.bus.deliveries.length).toBe(before);
  const [step] = (await get(pinned.workId)).steps;
  expect(required(step.release?.inputs[0].sharedVersion).status).toBe("supported");
  expect(required(step.release).digest).toBe(pinned.reviewedInputDigest);
  await call("work_dispatch", pinned);
  expect(rt.bus.deliveries.length).toBe(before + 1);
  const [worker] = (await get(pinned.workId, reviewer)).steps;
  expect(required(worker.attempt).inputs[0].sharedVersion).toEqual({
    workRevision: 1,
    status: "supported",
    requireCurrent: false,
  });
});

it("applies consumer verification to released build logs before automatic dispatch without allowing a downgrade", async () => {
  const check = { kind: "build_passed", checker: "ci", testedVersion: "v3", environment: "mac" };
  for (const outcome of ["failed", "passed"]) {
    const source = await approved({
      text: "check",
      kind: "report",
      report: {
        outcome,
        checker: "ci",
        testedVersion: "v3",
        environment: "mac",
        checkerVersion: "1",
        log: "build " + outcome,
      },
    });
    const { releaseId } = await publish(source);
    const result = await call("plan_set", {
      roomId,
      objective: "Ship",
      idempotencyKey: key(),
      autoDispatch: true,
      steps: [
        {
          id: "diagnose",
          assignee: reviewer,
          produces: ["reason"],
          title: "Read log",
          effect: "local",
          sources: [{ releaseId, check: { kind: "report" } }],
        },
        {
          id: "publish",
          assignee: lead,
          produces: ["status"],
          title: "Release",
          effect: "external",
          sources: [{ releaseId, check }],
        },
        {
          id: "bypass",
          assignee: lead,
          produces: ["status"],
          title: "Release without contract",
          effect: "external",
          sources: [{ releaseId }],
        },
      ],
    });
    const work = await get(result.workId);
    expect(work.steps.map(s => s.status)).toEqual([
      "assignment_sent",
      "verification_blocked",
      "verification_blocked",
    ]);
    const report = required(work.steps[1].pendingReports)[0];
    expect(report.sharedVersion).toEqual({ workRevision: 1, status: "current", requireCurrent: true });
    const cmd = {
      workId: work.workId,
      expectedRevision: 1,
      ref: report.ref,
      hash: report.contentHash,
      note: "independently verified",
      idempotencyKey: key(),
    };
    if (outcome === "failed") await expect(call("work_verify", cmd)).rejects.toThrow("cannot_verify_report");
    else {
      await call("work_verify", cmd);
      const ready = await get(work.workId);
      expect(ready.steps[1].status).toBe("awaiting_release");
      expect(ready.steps[2].status).toBe("verification_blocked");
      const before = rt.bus.deliveries.length;
      await call("work_withdraw", { releaseId });
      await expect(
        call("work_dispatch", {
          workId: work.workId,
          stepId: "publish",
          expectedRevision: 1,
          reviewedInputDigest: required(ready.steps[1].release).digest,
          reason: "old approval",
          idempotencyKey: key(),
        }),
      ).rejects.toThrow();
      expect(rt.bus.deliveries).toHaveLength(before);
    }
  }
});

it("limits lineage traversal to one resolution per upstream grant and rechecks withdrawal on a new request", async () => {
  let w = await approved();
  const releases = [];
  for (let i = 0; i < 6; i++) {
    const { releaseId } = await publish(w);
    releases.push(releaseId);
    const worker = i % 2 ? lead : reviewer;
    const work = await start(worker, [{ releaseId }]);
    await get(work.workId, worker);
    await submit(work, worker, { text: "checked " + i }, [releaseId]);
    w = await accept(work.workId);
  }
  const probe = vi.spyOn(rt.store.acceptances, "history");
  expect((await get(w.workId)).state).toBe("completed");
  expect(probe.mock.calls.length).toBeLessThanOrEqual(7);
  probe.mockRestore();
  await call("work_withdraw", { releaseId: releases[0] });
  expect((await get(w.workId)).state).toBe("blocked");
});

it("reclaims only proved orphan blobs under an offline lease, preserving bound originals, aliases and user files", async () => {
  const bytes = Buffer.from("retained source");
  const file = storeArtifact(rt, {
    content: bytes,
    name: "release.txt",
    mime: "text/plain",
    sender: rt.bus.sessions.get(builder)!,
    conversationId: originalRoom,
  });
  const w = await start(builder, [], originalRoom);
  await submit(w, builder, { kind: "file", artifactId: file.id, text: "source" });
  const ref = required((await get(w.workId)).steps[0].attempt?.items)[0].ref;
  await call("work_open", { workId: w.workId, attemptId: w.attemptId, ref });
  const { releaseId } = await publish(await accept(w.workId));
  const target = await start(reviewer, [{ releaseId }]);
  const paths = rt.paths;
  expect(() => inspectVault(paths)).toThrow("exclusive Keelbay writer");
  const put = (data: string) => {
    const name = "h" + sha(data);
    writeFileSync(join(paths.artifacts, name), data);
    return name;
  };
  const orphan = put("orphan");
  const extra = join(home, "not-owned.txt");
  writeFileSync(extra, "not owned");
  symlinkSync(extra, join(paths.artifacts, "h" + sha("not owned")));
  const linked = put("linked");
  linkSync(join(paths.artifacts, linked), join(home, "linked"));
  writeFileSync(join(paths.artifacts, "notes.txt"), "keep");
  stop();
  try {
    const candidate = inspectVault(paths);
    expect(candidate.files).toEqual([orphan]);
    const later = put("newer orphan");
    expect(() => inspectVault(paths, candidate.preview)).toThrow("storage_preview_changed");
    expect(existsSync(join(paths.artifacts, orphan))).toBe(true);
    const preview = inspectVault(paths);
    expect(new Set(preview.files)).toEqual(new Set([orphan, later]));
    expect(inspectVault(paths, preview.preview).reclaimed).toBe(true);
    expect(inspectVault(paths).files).toEqual([]);
    expect(readFileSync(file.storageKey)).toEqual(bytes);
    expect(readFileSync(join(paths.artifacts, "notes.txt"), "utf8")).toBe("keep");
    expect(readFileSync(extra, "utf8")).toBe("not owned");
    expect(existsSync(join(paths.artifacts, linked))).toBe(true);
  } finally {
    restore();
  }
  expect(
    (
      await call(
        "work_open",
        { workId: target.workId, attemptId: target.attemptId, ref: releaseId, format: "text" },
        reviewer,
      )
    ).text,
  ).toBe(bytes.toString());
});

it("does not route a released result through a downstream reader lacking access or disclose an indirect reply", async () => {
  const source = await approved();
  const { releaseId } = await publish(source);
  const step = {
    id: "use",
    effect: "local",
    title: "check",
    produces: ["answer"],
    assignee: reviewer,
    sources: [{ releaseId }],
  };
  const final = {
    id: "final",
    effect: "local",
    title: "final",
    produces: ["report"],
    assignee: builder,
    inputs: [{ stepId: "use", item: "answer" }],
  };
  const plan = (steps: object[]) =>
    call("plan_set", { roomId, steps, idempotencyKey: key(), objective: "Verify", autoDispatch: true });
  const before = rt.bus.deliveries.length;
  await expect(plan([step, final])).rejects.toThrow("release_audience_denied");
  expect(rt.bus.deliveries).toHaveLength(before);
  const independent = {
    id: "independent",
    title: "unrelated",
    assignee: builder,
    effect: "local",
    produces: ["other"],
  };
  const { workId } = await plan([step, independent]);
  const first = await get(workId, reviewer);
  expect(required(first.steps[0].attempt).inputs[0].ref).toBe(releaseId);
  const unrelated = (await get(workId, builder)).steps[0].attempt;
  await rt.bus.send({
    conversationId: roomId,
    target: { kind: "room", id: roomId },
    senderId: "p_reviewer",
    text: "Sensitive derived number",
    idempotencyKey: key(),
    source: "agent",
  });
  const search = async (actor: string) => (await call("search", { roomId, query: "Sensitive derived" }, actor)).matches;
  expect(await search(lead)).toHaveLength(1);
  expect(await search(builder)).toEqual([]);
  await call("work_withdraw", { releaseId });
  expect(await search(lead)).toEqual([]);
  const after = await get(workId);
  expect(after.steps.map(s => s.status)).toEqual(["stale", "assignment_sent"]);
  expect(after.steps[1].current).toBe(required(unrelated).id);
  await call(
    "work_submit",
    { workId, attemptId: required(unrelated).id, idempotencyKey: key(), items: [{ name: "other", text: "unaffected" }] },
    builder,
  );
  expect((await get(workId)).steps[1].status).toBe("delivered");
});

it("guards queued assignments and rechecks authority after asynchronous preparation", async () => {
  const { releaseId } = await publish(await approved());
  await rt.bus.reportExecution(reviewer, "running");
  const queued = await start(reviewer, [{ releaseId }]);
  expect(required(queued.delivery).state).toBe("queued");
  const other = await start(lead, [{ releaseId }]);
  await get(other.workId, lead);
  const original = Publications.prototype.prepare;
  const race = vi.spyOn(Publications.prototype, "prepare").mockImplementationOnce(async function (
    this: Publications,
    ...args
  ) {
    const items = await original.apply(this, args);
    await call("work_withdraw", { releaseId });
    return items;
  });
  try {
    await expect(submit(other, lead, { text: "too late" }, [releaseId])).rejects.toThrow("stale_input");
  } finally {
    race.mockRestore();
  }
  await rt.bus.markSessionReady(reviewer);
  expect(required((await get(queued.workId)).steps[0].delivery).state).toBe("held");
  expect((await get(other.workId)).attempts[0].items).toBeUndefined();
  await restart();
  expect((await get(other.workId)).attempts[0].consumption).toBeUndefined();
  expect(required((await get(queued.workId)).steps[0].delivery).submissionId).toBeUndefined();
});

it("rejects a cross-work loop through an intermediate grant, not only self-reference", async () => {
  const a = await approved();
  const aRelease = await publish(a, [lead, reviewer, builder], true);
  const b = await start(reviewer, [{ releaseId: aRelease.releaseId }]);
  await get(b.workId, reviewer);
  await submit(b, reviewer, { text: "B" }, [aRelease.releaseId]);
  const bRelease = await publish(await accept(b.workId), [lead, reviewer, builder], true);
  const c = await start(builder, [{ releaseId: bRelease.releaseId }]);
  await get(c.workId, builder);
  await submit(c, builder, { text: "C" }, [bRelease.releaseId]);
  const cRelease = await publish(await accept(c.workId));
  await expect(
    call("work_revise", {
      workId: b.workId,
      expectedRevision: 1,
      idempotencyKey: key(),
      objective: "Back edge",
      step: {
        id: "s1",
        title: "back",
        effect: "local",
        assignee: reviewer,
        produces: ["contract"],
        sources: [{ releaseId: cRelease.releaseId }],
      },
    }),
  ).rejects.toThrow("release_cycle");
  expect((await get(b.workId)).state).toBe("completed");
});

it("keeps the share disconnected after the originating message is corrected, including after restart", async () => {
  const { message } = await rt.bus.send({
    conversationId: originalRoom,
    senderId: "user",
    target: { kind: "participant", id: "user" },
    text: "Contract A",
    idempotencyKey: key(),
  });
  const src = await start(builder, [{ messageId: message.id, revision: 1 }], originalRoom);
  const original = await get(src.workId, builder);
  await submit(src, builder, { text: "original terms" }, [required(original.steps[0].attempt).inputs[0].ref]);
  const { releaseId } = await publish(await accept(src.workId), undefined, true);
  const consumer = await start(reviewer, [{ releaseId, requireCurrent: false }]);
  await get(consumer.workId, reviewer);
  await submit(consumer, reviewer, { text: "A" }, [releaseId]);
  await accept(consumer.workId);
  await rt.bus.reviseMessage({ messageId: message.id, text: "Contract B", actorId: "user" });
  await restart();
  expect(await releaseList()).toEqual([]);
  expect((await get(consumer.workId)).acceptances[0].status).toBe("suspended");
  expect((await get(src.workId)).acceptances[0].status).toBe("invalidated");
});

it("Access history: records only observed recipients, survives result withdrawal without reopening any work", async () => {
  const w = await approved(),
    { releaseId } = await publish(w);
  const input = { type: "release", id: releaseId };
  const history = () => call("access_history", input);
  await expect(call("access_history", input, lead)).rejects.toMatchObject({ status: 403 });
  expect((await history()).recipients).toEqual([]);
  const second = await start(reviewer, [{ releaseId }]);
  const before = await history();
  expect(before.workCount).toBe(1);
  expect(before.recipients.every(r => r.reads === 0)).toBe(true);
  await get(second.workId, reviewer);
  const result = await history();
  const observed = result.recipients.find(r => r.actor === reviewer);
  expect(observed).toMatchObject({ reads: 1, supplies: 0 });
  expect(required(observed).lastIndirectAt).toBeTruthy();
  expect(JSON.stringify(result)).not.toContain("CNY");
  await call("work_withdraw", { releaseId });
  await restart();
  expect(result.works[0].state).toBe("working");
  expect(await history()).toEqual({ ...result, works: [{ ...result.works[0], state: "blocked" }] });
});

async function agentPublication(item: { kind: "file"; artifactId: string; text: string }) {
  rt.modules.authorize({ expectedRevision: rt.modules.roomRevision(originalRoom), roomId: originalRoom, sessionId: lead, delegate: true, auto: true, accept: true });
  const source = await start(builder, [], originalRoom, lead);
  await submit(source, builder, item);
  const produced = required((await get(source.workId, lead)).steps[0].attempt?.items)[0];
  let offset: number | null = 0;
  do {
    offset = (await call("work_open", { ...sourceIds(source), ref: produced.ref, offset }, lead)).nextOffset;
  } while (offset !== null);
  const approved = await accept(source.workId, lead);
  const userReads = () => rt.store.reads.forWork(source.workId).filter((r) => r.actor === "user");
  expect(userReads()).toEqual([]);
  await expect(publish(approved)).rejects.toThrow("original_not_read");
  const page = (offset: number) => call("work_open", { ...sourceIds(source), ref: produced.ref, offset });
  const first = await page(0);
  await expect(publish(approved)).rejects.toThrow("original_not_read");
  await page(required(first.nextOffset));
  const { releaseId } = await publish(approved, [lead, reviewer], true);
  expect(userReads()).toHaveLength(2);
  return { releaseId, produced, userReads, source };
}
function sourceIds(source: { workId: string; attemptId: string }) {
  return { workId: source.workId, attemptId: source.attemptId };
}

it.each(["approve", "withdraw", "reader", "supersede"])(
  "reads an agent-accepted original before the first external attempt (%s)",
  async (mode) => {
    const bytes = Buffer.from("原件,12.50\r\n".repeat(5300));
    const file = storeArtifact(rt, {
      content: bytes,
      name: "ledger.csv",
      mime: "text/csv",
      sender: rt.bus.sessions.get(builder)!,
      conversationId: originalRoom,
    });
    const { releaseId, produced, userReads, source } = await agentPublication({
      kind: "file",
      artifactId: file.id,
      text: "Ledger",
    });
    const { workId } = await call("work_start", {
      roomId,
      assignee: reviewer,
      effect: "external",
      objective: "Check the export before sending",
      requiredItems: ["result"],
      inputs: [{ releaseId, requireCurrent: mode !== "supersede" }],
      idempotencyKey: key(),
    });
    const before = rt.bus.deliveries.length;
    const view = await get(workId);
    const [step] = view.steps;
    expect(view.attempts).toEqual([]);
    expect(step.status).toBe("awaiting_release");
    expect(userReads()).toHaveLength(2);
    const cmd = {
      workId,
      stepId: step.id,
      expectedRevision: 1,
      reviewedInputDigest: required(step.release).digest,
      idempotencyKey: key(),
      reason: "Checked the ledger",
    };
    const request = required(step.release?.inputs[0].reviewSource);
    expect(request).toEqual({ ...sourceIds(source), ref: produced.ref, releaseId });
    expect(required(step.release).inputs[0].ref).toBe(releaseId);
    await expect(get(workId, reviewer)).rejects.toThrow("unavailable");
    for (const who of [lead, reviewer]) await expect(call("work_open", request, who)).rejects.toThrow();
    for (const patch of [{ ref: releaseId }, { workId }, { releaseId: "other" }])
      await expect(call("work_open", { ...request, ...patch })).rejects.toThrow();
    const first = await call("work_open", request);
    expect(first).toMatchObject({
      ref: produced.ref,
      offset: 0,
      nextOffset: 49152,
      total: bytes.length,
      contentHash: sha(bytes),
    });
    expect(userReads().slice(2)).toMatchObject([
      { ...sourceIds(source), ref: produced.ref, via: "work_open", start: 0, end: first.nextOffset },
    ]);
    expect(rt.store.reads.forWork(workId)).toEqual([]);
    await restart();
    const last = { ...request, offset: first.nextOffset };
    if (mode === "approve" || mode === "supersede") {
      if (mode === "supersede") {
        await call(
          "work_revise",
          {
            workId: source.workId,
            expectedRevision: 1,
            objective: "New work",
            step: { id: "s1", assignee: builder, title: "new", produces: ["contract"], effect: "local" },
            idempotencyKey: key(),
          },
          lead,
        );
        const refreshed = (await get(workId)).steps[0].release;
        expect(required(refreshed).digest).toBe(cmd.reviewedInputDigest);
        expect(required(refreshed?.inputs[0].sharedVersion).status).toBe("supported");
        expect(required(refreshed).inputs[0].reviewSource).toEqual(request);
      }
      const end = await call("work_open", last);
      expect(end.nextOffset).toBeNull();
      expect(Buffer.concat([first, end].map((p) => Buffer.from(required(p.contentBase64), "base64")))).toEqual(bytes);
      expect(rt.bus.deliveries).toHaveLength(before);
      await call("work_dispatch", cmd);
      expect(rt.bus.deliveries).toHaveLength(before + 1);
      const input = required((await get(workId, reviewer)).steps[0].attempt);
      expect(input.inputs[0].ref).toBe(releaseId);
      expect(input.inputs[0].reviewSource).toBeUndefined();
      expect(required(input.clearance).digest).toBe(cmd.reviewedInputDigest);
      expect(rt.store.reads.forWork(workId)).toEqual([]);
      await expect(
        submit({ workId, attemptId: input.id }, reviewer, { name: "result", text: "blind" }, [releaseId]),
      ).rejects.toThrow("original_not_read");
    } else {
      if (mode === "withdraw") await call("work_withdraw", { releaseId });
      if (mode === "reader") await rt.bus.leaveRoom({ conversationId: roomId, participantId: "p_reviewer" });
      expect((await get(workId)).steps[0].release).toBeUndefined();
      if (mode === "withdraw") await expect(call("work_open", last)).rejects.toThrow();
      await expect(call("work_dispatch", cmd)).rejects.toThrow();
      expect(rt.bus.deliveries).toHaveLength(before);
      expect(userReads()).toHaveLength(3);
      if (mode === "reader") expect((await releaseList())[0].availableReaders).toEqual(["@lead"]);
    }
  },
);

it("supplies exact version bindings and never upgrades a stale current-only choice behind the caller's back", async () => {
  const source = await approved();
  const original = await publish(source, undefined, true);
  const [whenCurrent] = await releaseList();
  expect(whenCurrent.binding).toEqual({ releaseId: original.releaseId, requireCurrent: true });
  const replacement = await publish(await replaceContract(source), undefined, true);
  const wakes = rt.bus.deliveries.length;
  const [latest, historical] = await releaseList();
  expect(latest.binding).toEqual({ releaseId: replacement.releaseId, requireCurrent: true });
  expect(historical.binding).toEqual({ releaseId: original.releaseId, requireCurrent: false });
  await expect(start(reviewer, [whenCurrent.binding], roomId, lead)).rejects.toThrow("release_unavailable");
  await expect(start(builder, [historical.binding], roomId, lead)).rejects.toThrow("release_unavailable");
  expect(rt.bus.deliveries.length).toBe(wakes);
  expect(rt.store.reads.forWork(source.workId).filter(r => r.actor === lead)).toEqual([]);
  const { workId } = await call("plan_set", {
    roomId, objective: "Compare exactly two versions", idempotencyKey: key(), autoDispatch: true,
    steps: [{ id: "audit", title: "Version check", produces: ["comparison"], assignee: "@reviewer",
      effect: "local", sources: [historical.binding, latest.binding] }],
  }, lead);
  const actual = required((await get(workId, reviewer)).steps[0].attempt).inputs;
  expect(actual).toMatchObject([
    { ref: original.releaseId, sharedVersion: { status: "supported", requireCurrent: false } },
    { ref: replacement.releaseId, sharedVersion: { status: "current", requireCurrent: true } },
  ]);
  expect(rt.bus.deliveries.length).toBe(wakes + 1);
  await restart();
  await call("work_withdraw", { releaseId: original.releaseId });
  expect((await releaseList()).map(r => r.binding)).toEqual([latest.binding]);
  await expect(start(reviewer, [historical.binding], roomId, lead)).rejects.toThrow("release_unavailable");
  expect(rt.bus.deliveries.length).toBe(wakes + 1);
});
