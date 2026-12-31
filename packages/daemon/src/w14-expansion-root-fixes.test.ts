import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireGitRefLock, withGitRefLock } from "@keelbay/adapters";
import { credentialPath } from "../../mcp/src/local.js";
import type { Registry } from "./modules/learning/registry.js";
import { startServer } from "./server.js";

const dirs: string[] = [];
const makeTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

async function bootIsolated() {
  const home = makeTmp("keelbay-w14-fix-");
  const prevHome = process.env.KEELBAY_HOME;
  process.env.KEELBAY_HOME = home;
  const started = await startServer(0, { seedDemo: false, native: () => [] });
  const base = `http://127.0.0.1:${started.port}`;
  const ownerKey = readFileSync(join(home, "control", "owner.key"), "utf8").trim();
  const rt = started.runtime;
  const call = (actor: string, tool: string, args: object = {}): Promise<any> =>
    Promise.resolve(rt.modules.call(actor, `keelbay_${tool}`, args));
  const agentKey = (sid: string) => {
    const raw = readFileSync(credentialPath(home, base, sid)!, "utf8").trim();
    return raw.startsWith("{") ? (JSON.parse(raw) as { token: string }).token : raw;
  };
  const regSess = async (opts: { provider: string; nativeIdentity: string; displayName: string; alias: string }) => {
    const res = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ harness: "cli", host: "local", ...opts }),
    });
    const j = (await res.json()) as any;
    expect(res.ok).toBe(true);
    return j;
  };
  const close = async () => {
    started.server.closeAllConnections();
    await new Promise<void>((r) => started.server.close(() => r()));
    rt.modules.close();
    rt.store.close();
    if (prevHome === undefined) delete process.env.KEELBAY_HOME;
    else process.env.KEELBAY_HOME = prevHome;
  };
  return { home, base, ownerKey, rt, server: started.server, call, agentKey, regSess, close };
}

function initTempGitRepo(root: string) {
  const repoDir = join(root, "repo");
  const isoRoot = join(root, "iso");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(isoRoot, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.name", "W14-Fix");
  git("config", "user.email", "w14-fix@example.invalid");
  writeFileSync(join(repoDir, "a.ts"), "export const v = 1;\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  return { repoDir, isoRoot };
}

describe("Wave 14 Expansion Root Fixes (release-candidate)", () => {
  it("W14-DEFECT-01: TraceGraph intersects projectId & roomId across graph edges, explicit workId, traceId, and hybrid fallback", async () => {
    const env = await bootIsolated();
    try {
      const sAlice = await env.regSess({ provider: "codex", nativeIdentity: "v17-alice", displayName: "Alice", alias: "alice" });
      const roomA = env.rt.bus.createRoom({ id: "room_v17_a", title: "ProjA Room", createdBy: "user" });
      const roomB = env.rt.bus.createRoom({ id: "room_v17_b", title: "Outside RoomB", createdBy: "user" });
      await env.rt.bus.joinRoom({ conversationId: roomA.id, participantId: "p_" + sAlice.id.slice(2) });
      await env.rt.bus.joinRoom({ conversationId: roomB.id, participantId: "p_" + sAlice.id.slice(2) });
      const projA = await env.call("user", "project_set", { title: "Project Alpha", sources: [roomA.id] });

      const workA = await env.call("user", "work_start", {
        roomId: roomA.id,
        title: "Inside ProjA Work",
        objective: "Authorized deliverable inside Project Alpha",
        assignee: sAlice.id,
        effect: "local",
        requiredItems: ["note_a"],
        idempotencyKey: "v17-d01-wa",
      });
      const workB = await env.call("user", "work_start", {
        roomId: roomB.id,
        title: "Outside RoomB Work",
        objective: "Confidential RoomB deliverable outside Project Alpha",
        assignee: sAlice.id,
        effect: "local",
        requiredItems: ["note_b"],
        idempotencyKey: "v17-d01-wb",
      });
      const msgBRes = await fetch(`${env.base}/api/agent/${encodeURIComponent(sAlice.id)}/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.agentKey(sAlice.id)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ roomId: roomB.id, text: "UNIQUE_ROOM_B_CANARY_TOKEN_4491", notify: false }),
      });
      const msgB = (await msgBRes.json()) as any;
      const msgBTraceId = msgB.traceId ?? msgB.message?.traceId;

      // Negative: { projectId: projA, roomId: roomB } MUST return ZERO RoomB works/messages/fallback hits!
      const userCross = await env.call("user", "trace_resolve", { projectId: projA.id, roomId: roomB.id });
      expect(userCross.items).toEqual([]);
      expect(userCross.resolutionPath).toBe("empty");

      const aliceTrace = await env.call(sAlice.id, "trace_resolve", {
        projectId: projA.id,
        roomId: roomB.id,
        traceId: msgBTraceId,
      });
      expect(aliceTrace.items).toEqual([]);

      const fallbackCross = await env.call(sAlice.id, "trace_resolve", {
        projectId: projA.id,
        roomId: roomB.id,
        query: "UNIQUE_ROOM_B_CANARY_TOKEN_4491",
      });
      expect(fallbackCross.items).toEqual([]);
      expect(fallbackCross.resolutionPath).toBe("empty");

      const explicitWorkCross = await env.call("user", "trace_resolve", {
        projectId: projA.id,
        roomId: roomB.id,
        workId: workB.workId,
      });
      expect(explicitWorkCross.items).toHaveLength(1);
      expect(explicitWorkCross.items[0].status).toBe("missing");

      // Positive: { projectId: projA, roomId: roomA } still resolves RoomA's work cleanly!
      const validInProj = await env.call(sAlice.id, "trace_resolve", { projectId: projA.id, roomId: roomA.id });
      expect(validInProj.items.some((i: any) => i.workId === workA.workId)).toBe(true);
      expect(validInProj.items.some((i: any) => i.workId === workB.workId)).toBe(false);
    } finally {
      await env.close();
    }
  });

  it("W14-DEFECT-02: linkedByInput enforces attempt visibility, message readability, and allowedRooms (blocks pre-join traceId oracle)", async () => {
    const env = await bootIsolated();
    try {
      const sPeerA = await env.regSess({ provider: "codex", nativeIdentity: "v17-pa", displayName: "PeerA", alias: "peera" });
      const sPeerB = await env.regSess({ provider: "antigravity", nativeIdentity: "v17-pb", displayName: "PeerB", alias: "peerb" });
      const roomC = env.rt.bus.createRoom({ id: "room_v17_c", title: "History Room", createdBy: "user" });
      await env.rt.bus.joinRoom({ conversationId: roomC.id, participantId: "p_" + sPeerA.id.slice(2), historyScope: "full" });

      const artRes = await fetch(`${env.base}/api/artifacts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.ownerKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: roomC.id,
          name: "secret-prejoin.txt",
          mime: "text/plain",
          contentBase64: Buffer.from("PREJOIN SECRET").toString("base64"),
        }),
      });
      const art = (await artRes.json()) as any;
      const artId = art.artifactId ?? art.id;
      const snap = (await (await fetch(`${env.base}/api/snapshot`, { headers: { Authorization: `Bearer ${env.ownerKey}` } })).json()) as any;
      const secretMsg = (await (
        await fetch(`${env.base}/api/conversations/${encodeURIComponent(roomC.id)}/send`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.ownerKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Pre-join confidential attachment",
            artifactIds: [artId],
            expectedAudience: snap.roomAudiences?.[roomC.id]?.revision,
            idempotencyKey: "v17-d02-prejoin",
          }),
        })
      ).json()) as any;
      const secretTraceId = secretMsg.message.traceId;

      await env.rt.bus.joinRoom({ conversationId: roomC.id, participantId: "p_" + sPeerB.id.slice(2), historyScope: "since_join" });
      expect(env.rt.modules.canReadMessage(sPeerB.id, env.rt.bus.getMessage(secretMsg.message.id)!)).toBe(false);

      const plan = await env.call("user", "plan_set", {
        roomId: roomC.id,
        objective: "Two-seat work with private Step A input",
        autoDispatch: true,
        steps: [
          {
            id: "step_a",
            title: "Step A",
            assignee: sPeerA.id,
            effect: "local",
            produces: ["out_a"],
            sources: [{ messageId: secretMsg.message.id, revision: secretMsg.message.revision, artifactId: artId }],
          },
          { id: "step_b", title: "Step B", assignee: sPeerB.id, effect: "local", produces: ["out_b"] },
        ],
        idempotencyKey: "v17-d02-plan",
      });

      // Negative: sPeerB CANNOT link `plan.workId` via `secretTraceId` (neither global nor explicit workId)!
      const bGlobal = await env.call(sPeerB.id, "trace_resolve", { traceId: secretTraceId });
      expect(bGlobal.items).toEqual([]);
      const bWork = await env.call(sPeerB.id, "trace_resolve", { workId: plan.workId, traceId: secretTraceId });
      expect(bWork.items).toHaveLength(1);
      expect(bWork.items[0].status).toBe("missing");

      // Positive: sPeerA & owner ("user") CAN still resolve via `secretTraceId`!
      const aGlobal = await env.call(sPeerA.id, "trace_resolve", { traceId: secretTraceId });
      expect(aGlobal.items.some((i: any) => i.workId === plan.workId)).toBe(true);
      const userGlobal = await env.call("user", "trace_resolve", { traceId: secretTraceId });
      expect(userGlobal.items.some((i: any) => i.workId === plan.workId)).toBe(true);
    } finally {
      await env.close();
    }
  });

  it("W14-DEFECT-03 & W14-DEFECT-04: Worktree hardens synthetic untracked diff against parent-dir symlink TOCTOU and re-validates inside gitRefLock across diff, diffSlice, create, and register", async () => {
    const env = await bootIsolated();
    const gitTmp = makeTmp("keelbay-w14-fix-git-");
    try {
      const { repoDir, isoRoot } = initTempGitRepo(gitTmp);
      const outsideDir = join(gitTmp, "outside");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "secret.txt"), "HOST_OUTSIDE_SECRET_V17\n", "utf8");

      // 1) W14-DEFECT-03: Parent-dir symlink & direct symlink omitted; normal nested UTF-8 file included; source enforces (dev,ino) + fail-closed O_NOFOLLOW!
      const wtSafe = await env.call("user", "worktree_create", { repoRoot: repoDir, isolationRoot: isoRoot, slug: "safe-wt" });
      mkdirSync(join(wtSafe.worktreePath, "docs"), { recursive: true });
      writeFileSync(join(wtSafe.worktreePath, "docs", "note.md"), "SAFE_NESTED_UTF8_内容\n", "utf8");
      symlinkSync(outsideDir, join(wtSafe.worktreePath, "escape_parent"));
      symlinkSync(join(outsideDir, "secret.txt"), join(wtSafe.worktreePath, "escape_leaf.txt"));

      const safeDiff = await env.call("user", "worktree_diff", { worktreeId: wtSafe.id, includePatch: true });
      expect(safeDiff.diff).toContain("SAFE_NESTED_UTF8_内容");
      expect(safeDiff.diff).not.toContain("HOST_OUTSIDE_SECRET_V17");

      const wtSrc = readFileSync(new URL("./modules/worktree.ts", import.meta.url), "utf8");
      expect(wtSrc).toContain("fst.dev !== leafStat.dev || fst.ino !== leafStat.ino");
      expect(wtSrc).not.toContain('typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0');

      // 2) W14-DEFECT-04 (a) & W14-TEST-RACE-OBS-01: Mathematically deterministic handoff (zero `setTimeout(20)` race!):
      //    Hold `gitRefLock` while `pDiffHttp` & `pDiffMcp` pass the pre-lock check on the active worktree and park
      //    on `acquireGitRefLock`. Then release `lease.close()` and invoke `worktree_remove` in the SAME synchronous
      //    JS turn so `removeWorktree`'s synchronous `tryAcquireGitRefLock()` ALWAYS acquires the lock ahead of any
      //    20ms poller -> 100% deterministic 409 `worktree_archived` even under extreme CPU load!
      const wtRem = await env.call("user", "worktree_create", { repoRoot: repoDir, isolationRoot: isoRoot, slug: "rem-wt" });
      let pRemove!: Promise<any>;
      let pDiffHttp!: Promise<{ status: number; body: string }>;
      let pDiffMcp!: Promise<{ ok: boolean; status?: number; msg?: string }>;
      const lease = await acquireGitRefLock(wtRem.commonGitDir);
      let leaseReleased = false;
      try {
        const diffReqSeen = new Promise<void>((resolve) => {
          const onReq = (req: { url?: string }) => {
            if (req.url?.includes(`/api/worktrees/${encodeURIComponent(wtRem.id)}/diff`)) {
              env.server.off("request", onReq);
              resolve();
            }
          };
          env.server.on("request", onReq);
        });
        pDiffHttp = fetch(`${env.base}/api/worktrees/${encodeURIComponent(wtRem.id)}/diff`, {
          headers: { Authorization: `Bearer ${env.ownerKey}` },
        }).then(async (r) => ({ status: r.status, body: await r.text() }));
        pDiffMcp = env.call("user", "worktree_diff", { worktreeId: wtRem.id, includePatch: true }).then(
          () => ({ ok: true }),
          (e: any) => ({ ok: false, status: e?.status, msg: e?.message ?? String(e) }),
        );
        await diffReqSeen;
        await new Promise((r) => setImmediate(r));
        // Same-tick synchronous handoff: release OS lock and let `removeWorktree` claim `tryAcquireGitRefLock` immediately!
        lease.close();
        leaseReleased = true;
        pRemove = env.call("user", "worktree_remove", { worktreeId: wtRem.id, confirmOwner: true });
      } finally {
        if (!leaseReleased) lease.close();
      }
      expect((await pRemove).status).toBe("archived");
      const httpRes = await pDiffHttp;
      expect(httpRes.status).toBe(409);
      expect(httpRes.body).toContain("worktree_archived");
      const mcpRes = await pDiffMcp;
      expect(mcpRes.ok).toBe(false);
      expect(mcpRes.status).toBe(409);
      expect(mcpRes.msg).toContain("worktree_archived");

      // 3) W14-DEFECT-04 (b): Queued diff() & diffSlice() against root symlink swap MUST fail closed with 403 symlink_escape!
      const wtSym = await env.call("user", "worktree_create", { repoRoot: repoDir, isolationRoot: isoRoot, slug: "sym-wt" });
      const movedPath = join(gitTmp, "moved-sym-wt");
      let pSymHttp!: Promise<{ status: number; body: string }>;
      let pSymMcp!: Promise<{ ok: boolean; status?: number; msg?: string }>;
      await withGitRefLock(wtSym.commonGitDir, async () => {
        const symReqSeen = new Promise<void>((resolve) => {
          const onReq = (req: { url?: string }) => {
            if (req.url?.includes(`/api/worktrees/${encodeURIComponent(wtSym.id)}/diff`)) {
              env.server.off("request", onReq);
              resolve();
            }
          };
          env.server.on("request", onReq);
        });
        pSymHttp = fetch(`${env.base}/api/worktrees/${encodeURIComponent(wtSym.id)}/diff`, {
          headers: { Authorization: `Bearer ${env.ownerKey}` },
        }).then(async (r) => ({ status: r.status, body: await r.text() }));
        pSymMcp = env.call("user", "worktree_diff", { worktreeId: wtSym.id, includePatch: true }).then(
          () => ({ ok: true }),
          (e: any) => ({ ok: false, status: e?.status, msg: e?.message ?? String(e) }),
        );
        await symReqSeen;
        renameSync(wtSym.worktreePath, movedPath);
        symlinkSync(movedPath, wtSym.worktreePath);
      });
      const symHttp = await pSymHttp;
      expect(symHttp.status).toBe(403);
      expect(symHttp.body).toContain("symlink_escape");
      const symMcp = await pSymMcp;
      expect(symMcp.ok).toBe(false);
      expect(symMcp.status).toBe(403);
      expect(symMcp.msg).toContain("symlink_escape");

      // 4) W14-DEFECT-04 (c) sweep: createWorktree queued behind gitRefLock rejects targetPath created while queued!
      let pCreateRace!: Promise<{ ok: boolean; status?: number; msg?: string }>;
      const targetRace = join(isoRoot, "race-create-wt");
      await withGitRefLock(wtSafe.commonGitDir, async () => {
        pCreateRace = env.call("user", "worktree_create", { repoRoot: repoDir, isolationRoot: isoRoot, slug: "race-create-wt" }).then(
          () => ({ ok: true }),
          (e: any) => ({ ok: false, status: e?.status, msg: e?.message ?? String(e) }),
        );
        await new Promise((r) => setTimeout(r, 25));
        mkdirSync(targetRace, { recursive: true });
      });
      const createRaceRes = await pCreateRace;
      expect(createRaceRes.ok).toBe(false);
      expect(createRaceRes.status).toBe(409);
      expect(createRaceRes.msg).toContain("worktree_path_exists");
    } finally {
      await env.close();
    }
  });

  it("W14-DEFECT-05: MechanismLedger guards markStudying, finishRound, and clearActiveRound against stale rounds and resolved resurrection", async () => {
    const env = await bootIsolated();
    try {
      const reg = env.rt.modules.service<Registry>("learning")!;
      const ledger = reg.curator.research.ledger;
      const m = env.rt.store.command(env.rt.bus, (tx) =>
        ledger.recordAssessment(tx, {
          layer: "individual",
          actor: "s_v17_mech",
          scopeKey: "room:r_v17_m",
          cause: "practice",
          mechanism: "v17-mech-guard",
          finding: "guard test",
          root: "root-v17",
          assessmentKey: "ak-v17",
          hard: 1,
          align: 0,
          eff: 0,
          proc: 0,
          opensAtOnce: true,
        }),
      )!;
      const round1: any = {
        studyKey: "study_v17_r1",
        setId: "set_v17_r1",
        trainKeys: ["ak-v17"],
        unseenRoots: ["root-u1"],
        joint: false,
        startedAt: new Date().toISOString(),
      };

      // 1) markStudying omitting activeRound MUST clear any stale prior activeRound!
      env.rt.store.command(env.rt.bus, (tx) => ledger.markStudying(tx, m.id, round1));
      env.rt.store.command(env.rt.bus, (tx) => ledger.markStudying(tx, m.id));
      const afterOmit = ledger.listMechanisms().find((x) => x.id === m.id)!;
      expect(afterOmit.status).toBe("studying");
      expect(afterOmit.activeRound).toBeUndefined();

      // 2) finishRound with NO activeRound MUST be a no-op (never records bogus completedRounds or mutates status)!
      env.rt.store.command(env.rt.bus, (tx) => ledger.finishRound(tx, m.id, "terminal_failed", "resting"));
      const afterNoRoundFinish = ledger.listMechanisms().find((x) => x.id === m.id)!;
      expect(afterNoRoundFinish.status).toBe("studying");
      expect(afterNoRoundFinish.completedRounds ?? []).toHaveLength(0);

      // 3) Illegal nextStatus="resolved" on finishRound falls back to readyOrPooling (never skips resolve path)!
      env.rt.store.command(env.rt.bus, (tx) => ledger.markStudying(tx, m.id, round1));
      env.rt.store.command(env.rt.bus, (tx) => ledger.finishRound(tx, m.id, "abstain", "resolved"));
      const afterBadNext = ledger.listMechanisms().find((x) => x.id === m.id)!;
      expect(afterBadNext.status).toBe("ready");
      expect(afterBadNext.completedRounds).toHaveLength(1);
      expect(afterBadNext.activeRound).toBeUndefined();

      // 4) Resolve via markProposed -> finishRound, clearActiveRound, AND markStudying MUST ALL refuse to resurrect `resolved`!
      env.rt.store.command(env.rt.bus, (tx) => {
        ledger.markStudying(tx, m.id, { ...round1, studyKey: "study_v17_r2" });
        ledger.markProposed(tx, ["ak-v17"]);
      });
      expect(ledger.listMechanisms().find((x) => x.id === m.id)!.status).toBe("resolved");

      env.rt.store.command(env.rt.bus, (tx) => ledger.finishRound(tx, m.id, "abstain", "resting"));
      expect(ledger.listMechanisms().find((x) => x.id === m.id)!.status).toBe("resolved");

      env.rt.store.command(env.rt.bus, (tx) => ledger.clearActiveRound(tx, m.id));
      expect(ledger.listMechanisms().find((x) => x.id === m.id)!.status).toBe("resolved");

      env.rt.store.command(env.rt.bus, (tx) => ledger.markStudying(tx, m.id, { ...round1, studyKey: "study_v17_r3" }));
      expect(ledger.listMechanisms().find((x) => x.id === m.id)!.status).toBe("resolved");
    } finally {
      await env.close();
    }
  });

  it("W14-OBS-P3-01/02/03: TraceGraph gates owner release & acceptanceStatus on readable and matches dispatch refs strictly without substring collision", async () => {
    const env = await bootIsolated();
    try {
      const sWorker = await env.regSess({ provider: "codex", nativeIdentity: "v17-p3w", displayName: "Worker", alias: "p3w" });
      const roomSrc = env.rt.bus.createRoom({ id: "room_v17_p3_src", title: "P3 Src", createdBy: "user" });
      const roomDst = env.rt.bus.createRoom({ id: "room_v17_p3_dst", title: "P3 Dst", createdBy: "user" });
      await env.rt.bus.joinRoom({ conversationId: roomSrc.id, participantId: "p_" + sWorker.id.slice(2) });
      await env.rt.bus.joinRoom({ conversationId: roomDst.id, participantId: "p_" + sWorker.id.slice(2) });

      const w = await env.call("user", "work_start", {
        roomId: roomSrc.id,
        title: "P3 Output Release",
        objective: "Verify P3-01 readable gating and P3-03 exact dispatch ref",
        assignee: sWorker.id,
        effect: "local",
        requiredItems: [{ name: "spec_file", kind: "file" }],
        idempotencyKey: "v17-p3-w1",
      });
      const wView = await env.call(sWorker.id, "work_get", { workId: w.workId });
      const attId = wView.steps[0].current;
      const up = (await (
        await fetch(`${env.base}/api/agent/${encodeURIComponent(sWorker.id)}/artifacts/put`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.agentKey(sWorker.id)}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: roomSrc.id,
            name: "spec.md",
            mime: "text/markdown",
            contentBase64: Buffer.from("# Spec v17").toString("base64"),
          }),
        })
      ).json()) as any;
      const artId = up.artifactId ?? up.id;
      await env.call(sWorker.id, "work_submit", {
        ...wView.steps[0].submission.arguments,
        items: [{ name: "spec_file", kind: "file", artifactId: artId, text: "Spec file summary" }],
      });
      const wPre = await env.call("user", "work_get", { workId: w.workId });
      const outItem = wPre.steps[0].attempt.items[0];
      await env.call("user", "work_open", { workId: w.workId, attemptId: attId, ref: outItem.ref });
      const wReady = await env.call("user", "work_get", { workId: w.workId });
      const acc = await env.call("user", "work_accept", {
        workId: w.workId,
        expectedRevision: wReady.revision,
        selection: wReady.selection,
        note: "Accepted",
      });
      const accId = acc.accepted?.id ?? acc.acceptanceId ?? acc.id;
      const relPrev = await env.call("user", "work_publish_preview", {
        workId: w.workId,
        acceptanceId: accId,
        ref: outItem.ref,
        roomId: roomDst.id,
        readers: [sWorker.id],
      });
      await env.call("user", "work_publish", {
        workId: w.workId,
        acceptanceId: accId,
        ref: outItem.ref,
        roomId: roomDst.id,
        readers: [sWorker.id],
        preview: relPrev.preview,
        idempotencyKey: "v17-p3-pub",
      });

      // Before corruption: owner sees kind="release", releaseId, acceptanceStatus="active"
      const ownerBefore = await env.call("user", "trace_resolve", { workId: w.workId });
      const nodeBefore = ownerBefore.items.find((i: any) => i.ref === outItem.ref);
      expect(nodeBefore.kind).toBe("release");
      expect(nodeBefore.releaseId).toBeTruthy();
      expect(nodeBefore.acceptanceStatus).toBe("active");

      // W14-OBS-P3-01: Remove backing artifact entry -> `publications.available(item) === false` ->
      // owner node MUST NOT emit `kind: "release"`, `releaseId`, or `acceptanceStatus`!
      (env.rt.bus.artifacts as Map<string, unknown>).delete(artId);
      const ownerAfter = await env.call("user", "trace_resolve", { workId: w.workId });
      const nodeAfter = ownerAfter.items.find((i: any) => i.ref === outItem.ref);
      expect(nodeAfter.kind).toBe("output");
      expect(nodeAfter.status).toBe("missing");
      expect(nodeAfter.releaseId).toBeUndefined();
      expect(nodeAfter.acceptanceStatus).toBeUndefined();
      expect(nodeAfter.summary).toBe("revoked_or_unavailable");

      // W14-OBS-P3-03: Verify trace-graph.ts uses exact `matchesWorkDispatchRef` (not `.includes(a.id)`)
      // and W14-OBS-P3-02: drops `?? active(w, ds.step)` fallback!
      const tgSrc = readFileSync(new URL("./modules/trace-graph.ts", import.meta.url), "utf8");
      expect(tgSrc).toContain("matchesWorkDispatchRef");
      expect(tgSrc).not.toContain("msg.dispatch!.ref.includes(a.id)");
      expect(tgSrc).not.toContain("ds.attempt ?? active(w, ds.step)");
    } finally {
      await env.close();
    }
  });
});
