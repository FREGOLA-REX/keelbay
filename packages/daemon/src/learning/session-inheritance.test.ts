import { expect, it } from "vitest";
import {
  builder,
  call,
  configure,
  decide,
  def,
  grant,
  overview,
  propose,
  query,
  roomId,
  rt,
} from "../../__tests__/fixtures/learning.js";

it("sessionInheritance grants same-room controlled original citation refs (incl. partialQuote) while blocking cross-room room_archive leaks on promoted workspace rules", async () => {
  await configure({ sessionInheritance: true, enabled: ["memory", "individual"] });

  // Create a private archive room + project where ONLY builder is a member
  const archiveRoom = rt.bus.createRoom({
    id: "room_archive",
    title: "Private Archive",
    createdBy: "user",
    wakeMode: "swarm",
  }).id;
  await rt.bus.joinRoom({ conversationId: archiveRoom, participantId: "p_builder" });
  const archiveProject = await call("project_set", { title: "Archive Vault", sources: [archiveRoom] });

  // Register a new same-room session in room_dev (`s_peer`) and an outsider in room_other (`s_outsider`)
  rt.bus.registerSession({
    session: {
      id: "s_peer",
      provider: "antigravity",
      harness: "cli",
      host: "local",
      nativeIdentity: "peer-w4",
      displayName: "Peer",
      alias: "peer",
      communicationEnabled: true,
    },
    participantId: "p_peer",
  });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_peer" });

  rt.bus.registerSession({
    session: {
      id: "s_outsider",
      provider: "antigravity",
      harness: "cli",
      host: "local",
      nativeIdentity: "outsider-w4",
      displayName: "Outsider",
      alias: "outsider",
      communicationEnabled: true,
    },
    participantId: "p_outsider",
  });
  const otherRoom = rt.bus.createRoom({ id: "room_other", title: "Other Room", createdBy: "user", wakeMode: "swarm" }).id;
  await rt.bus.joinRoom({ conversationId: otherRoom, participantId: "p_outsider" });
  await rt.bus.joinRoom({ conversationId: otherRoom, participantId: "p_builder" });

  // 1) Long room manual (>1500 chars) in room_dev -> partialQuote memory inherited by s_peer with controlled roomReference!
  const longManual =
    "SLA-404\nStandard response SLA is 4 hours.\n" +
    "Background policy details. ".repeat(90) +
    "\nBURIED-EXCEPTION-77: Enterprise tier requires 30 minute paging.\n" +
    "Closing notes. ".repeat(90) +
    "\nEnd of SLA-404.";
  const longMsg = await def(longManual);
  const longGrant = await grant(longMsg, builder);
  await call("memory_curate", { grants: [longGrant], immediate: true });
  await rt.modules.tick();
  const excerptVer = (await overview()).versions.find((v: any) => v.partialQuote);
  expect(excerptVer).toBeTruthy();

  // Owner reads full original so partialQuote qualifies, adopts, and shares to room_dev (or room scope)
  for (let offset: number | null = 0; offset !== null; ) {
    const page: any = await call("learning_source", { grantId: longGrant, offset });
    offset = page.nextOffset;
  }
  // Create a room-scoped partialQuote memory directly for builder via share or propose with partialQuote
  await decide(excerptVer.id);
  const peerGrantForShare = await grant(longMsg, "s_peer");
  const roomCopy = await call("memory_share", {
    version: excerptVer.id,
    hash: excerptVer.hash,
    roomId,
    grants: [longGrant, peerGrantForShare],
  });
  await decide(roomCopy.id);

  // Add a third session `s_newcomer` in room_dev who has NO explicit grant — only room membership (historyScope !== "none")!
  rt.bus.registerSession({
    session: {
      id: "s_newcomer",
      provider: "antigravity",
      harness: "cli",
      host: "local",
      nativeIdentity: "newcomer-w4",
      displayName: "Newcomer",
      alias: "newcomer",
      communicationEnabled: true,
    },
    participantId: "p_newcomer",
  });
  await rt.bus.joinRoom({ conversationId: roomId, participantId: "p_newcomer" });

  // s_newcomer inherits roomCopy (partialQuote!) AND gets a valid controlled roomReference to read the full manual!
  const newcomerHits = await query("s_newcomer", { roomId, query: "SLA-404" });
  expect(newcomerHits.map((h: any) => h.version)).toEqual([roomCopy.id]);
  expect(newcomerHits[0].refs).toHaveLength(1);
  expect(newcomerHits[0].refs[0]).not.toContain(longGrant);
  expect(newcomerHits[0].refs[0]).not.toContain(peerGrantForShare);
  const readBack = await call("read", { ref: newcomerHits[0].refs[0] }, "s_newcomer");
  expect(readBack.text).toContain("BURIED-EXCEPTION-77");

  // Also test partialQuote inside work_get for s_newcomer (workOriginal quote handle + full read gate!)
  const w = await call("work_start", {
    roomId,
    assignee: "s_newcomer",
    effect: "local",
    objective: "Check SLA-404 enterprise paging SLA",
    requiredItems: ["answer"],
    idempotencyKey: "w4-partial-inherit",
  });
  const step = (await call("work_get", { workId: w.workId }, "s_newcomer")).steps[0];
  const res = step.resources.find((r: any) => r.version === roomCopy.id);
  expect(res).toBeTruthy();
  expect(res.refs[0]).toMatch(/^quote:[a-f0-9]{64}$/);
  // Must read full original before submitting with usedResources=[roomCopy.id]
  await expect(
    call(
      "work_submit",
      {
        workId: w.workId,
        attemptId: w.attemptId,
        items: [{ name: "answer", text: "guessed" }],
        usedResources: [roomCopy.id],
        idempotencyKey: "w4-sub-fail",
      },
      "s_newcomer",
    ),
  ).rejects.toThrow("incomplete_original");
  const fullWorkOrig = await call("read", { ref: res.refs[0] }, "s_newcomer");
  expect(fullWorkOrig.text).toContain("BURIED-EXCEPTION-77");
  await call(
    "work_submit",
    {
      workId: w.workId,
      attemptId: w.attemptId,
      items: [{ name: "answer", text: "Enterprise tier requires 30 minute paging." }],
      usedResources: [roomCopy.id],
      idempotencyKey: "w4-sub-ok",
    },
    "s_newcomer",
  );

  // 2) HARD SECURITY RED LINE: project memory from room_archive promoted to workspace
  //    MUST NEVER grant cross-room room_archive original refs to s_outsider OR even builder in room_other!
  const archiveText = "In Archive Vault, always include SHA-256 checksum on exports. SECRET_ARCHIVE_ONLY_LINE=99182.";
  const archiveMsg = (
    await rt.bus.send({
      conversationId: archiveRoom,
      senderId: "user",
      target: { kind: "room", id: archiveRoom },
      text: archiveText,
      idempotencyKey: "w4-archive-msg",
    })
  ).message;
  const archiveSearch = await call("search", { roomId: archiveRoom, query: "SECRET_ARCHIVE_ONLY_LINE" });
  const archiveRef = archiveSearch.matches.find((m: any) => m.messageId === archiveMsg.id)!.ref;
  const sel = {
    refs: [archiveRef],
    recipient: builder,
    allowLearning: true,
    projectId: archiveProject.id,
    objective: "Archive export rule",
  };
  const pv = await call("context_preview", sel);
  const archiveGrant = (await call("context_grant", { selection: sel, preview: pv.preview, idempotencyKey: "w4-arch-g" })).id;
  const projMem = await propose([archiveGrant], {
    scope: { kind: "project", id: archiveProject.id },
    topic: "export-checksum",
    content: "In Archive Vault, always include SHA-256 checksum on exports.",
  });
  await decide(projMem.id);
  const projAdopted = (await overview()).versions.find((v: any) => v.id === projMem.id);
  await call("memory_promote", {
    pin: {
      assetId: projAdopted.assetId,
      version: projAdopted.id,
      hash: projAdopted.hash,
      expectedRevision: projAdopted.revision,
    },
    topic: "export-checksum-global",
    content: "Always include SHA-256 checksum on exports.",
    reason: "Applies globally after stripping project details",
    confirmGeneral: true,
  });

  // s_outsider in room_other sees generalized workspace text ONLY, with refs: [] (ZERO room_archive access!)
  const outsiderHits = await query("s_outsider", { roomId: otherRoom, query: "export-checksum-global" });
  expect(outsiderHits).toHaveLength(1);
  expect(outsiderHits[0].content).toBe("Always include SHA-256 checksum on exports.");
  expect(outsiderHits[0].refs).toEqual([]);
  await expect(call("read", { ref: archiveRef }, "s_outsider")).rejects.toThrow();

  // Even original reader `builder` querying in `room_other` receives refs: [] on promoted workspace memory!
  const builderOtherHits = await query(builder, { roomId: otherRoom, query: "export-checksum-global" });
  expect(builderOtherHits).toHaveLength(1);
  expect(builderOtherHits[0].refs).toEqual([]);
});
