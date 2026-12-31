import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteSnapshotStore } from "@keelbay/core/node";
import { storeArtifact } from "./artifacts.js";
import { ownerKeyPath } from "./identity.js";
import { startServer } from "./server.js";
import {
  MAX_AUDIT_MARKDOWN_BYTES,
  MAX_AUDIT_MARKDOWN_LINES,
  redactAuditText,
  renderAuditProjectionMarkdown,
  type AuditProjection,
} from "./modules/audit-projection.js";
import { userWords } from "./modules/compaction.js";
import { RegressionRegistry } from "./modules/learning/gain-gate.js";
import { alphaForLook, verdictOf } from "./modules/learning/gain-stats.js";
import { type Registry } from "./modules/learning/registry.js";
import { type WorkService } from "./modules/work.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const MCP_LAUNCHER = resolve(REPO_ROOT, "packages/mcp/bin/keelbay-mcp.mjs");

const tempDirs: string[] = [];
const liveChildren: ChildProcess[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function realDotKeelbayStat(): { mtimeMs: number; size: number } | null {
  try {
    const s = statSync(join(homedir(), ".keelbay"));
    return { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

function initGitRepo(dir: string): string {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Wave3 Test",
    GIT_AUTHOR_EMAIL: "w3@local.test",
    GIT_COMMITTER_NAME: "Wave3 Test",
    GIT_COMMITTER_EMAIL: "w3@local.test",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, "README.md"), "# Wave 3 Isolation Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env: gitEnv });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

async function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error("child_exit_timeout")), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

class RawStdioMcpClient {
  private readonly child: ChildProcess;
  private nextId = 1;
  private buf = "";
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(daemonUrl: string, sessionId: string, homeDir: string) {
    this.child = spawn(process.execPath, [MCP_LAUNCHER, "--daemon", daemonUrl, "--session", sessionId], {
      cwd: tmpdir(),
      env: { ...process.env, KEELBAY_HOME: homeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    liveChildren.push(this.child);
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl = this.buf.indexOf("\n");
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === "number" && this.pending.has(msg.id)) {
              const p = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
              else p.resolve(msg.result);
            }
          } catch {
            // ignore non-JSON diagnostics
          }
        }
        nl = this.buf.indexOf("\n");
      }
    });
    this.child.once("exit", () => {
      for (const p of this.pending.values()) p.reject(new Error("mcp_process_exited"));
      this.pending.clear();
    });
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`mcp_timeout:${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveReq(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectReq(e);
        },
      });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "w3-stdio-probe", version: "1.0.0" },
    });
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
    try {
      const res = await this.request("tools/call", { name, arguments: args });
      const text = Array.isArray(res?.content) ? res.content.map((c: any) => String(c.text ?? "")).join("\n") : JSON.stringify(res);
      return { isError: Boolean(res?.isError), text };
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.stdin?.end();
      this.child.kill("SIGTERM");
      await waitForExit(this.child, 5_000).catch(() => {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      });
    }
  }
}

afterEach(async () => {
  while (liveChildren.length) {
    const c = liveChildren.pop()!;
    if (c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {
        // ignore
      }
      await waitForExit(c, 3_000).catch(() => {});
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("WAVE3-KEELBAY — Pre-H2 Terminal Extreme Adversarial Probes (chaos-check..P3)", () => {
  it("chaos-check: dual OS child process WriterLease race fails closed, SIGKILL mid-transaction recovers with 0 SQLite corruption, 0 orphaned worktree leases, and 0 duplicate deliveries on idempotent replay", async () => {
    const dotBefore = realDotKeelbayStat();
    const home = makeTemp("keelbay-w3-p1-home-");
    const repoDir = makeTemp("keelbay-w3-p1-repo-");
    const isoRoot = makeTemp("keelbay-w3-p1-wt-");
    const baseCommit = initGitRepo(repoDir);

    const serverEntry = resolve(REPO_ROOT, "packages/daemon/src/server.ts");
    const childCode = `
      import { startServer } from ${JSON.stringify(serverEntry)};
      const started = await startServer(0, { seedDemo: true, native: () => [] });
      console.log("READY:" + started.port + ":" + process.pid);
      await new Promise(() => {});
    `;

    // 1) Spawn Child A holding the exclusive WriterLease on `home`
    const childA = spawn(process.execPath, ["--import", "tsx", "-e", childCode], {
      cwd: REPO_ROOT,
      env: { ...process.env, KEELBAY_HOME: home, KEELBAY_DISABLE_LIVE_MODELS: "1", KEELBAY_LIVE_AUTH_CALLS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    liveChildren.push(childA);

    const childAPort = await new Promise<number>((resolvePort, rejectPort) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => rejectPort(new Error(`childA_ready_timeout stderr=${stderr}`)), 20_000);
      childA.stdout!.setEncoding("utf8");
      childA.stderr!.setEncoding("utf8");
      childA.stderr!.on("data", (d) => {
        stderr += d;
      });
      childA.stdout!.on("data", (d) => {
        stdout += d;
        const m = /READY:(\d+):(\d+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolvePort(Number(m[1]));
        }
      });
      childA.once("exit", (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`childA_exited_early code=${code} stderr=${stderr}`));
      });
    });

    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const authHeaders = {
      Authorization: `Bearer ${ownerKey}`,
      Host: `127.0.0.1:${childAPort}`,
      "Content-Type": "application/json",
    };

    // 2) Spawn Child B racing the EXACT same `KEELBAY_HOME` -> MUST fail closed with WriterLease error!
    const childB = spawn(process.execPath, ["--import", "tsx", "-e", childCode], {
      cwd: REPO_ROOT,
      env: { ...process.env, KEELBAY_HOME: home, KEELBAY_DISABLE_LIVE_MODELS: "1", KEELBAY_LIVE_AUTH_CALLS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    liveChildren.push(childB);
    let childBStderr = "";
    childB.stderr!.setEncoding("utf8");
    childB.stderr!.on("data", (d) => {
      childBStderr += d;
    });
    const childBExit = await waitForExit(childB, 15_000);
    expect(childBExit.code).not.toBe(0);
    expect(childBStderr).toContain("Cannot acquire exclusive Keelbay writer");

    // 3) Child A remains healthy; create a managed worktree + committed idempotent send, then SIGKILL mid-burst!
    const healthRes = await fetch(`http://127.0.0.1:${childAPort}/api/health`, { headers: { Host: `127.0.0.1:${childAPort}` } });
    expect(healthRes.status).toBe(200);

    const wtRes = await fetch(`http://127.0.0.1:${childAPort}/api/worktrees`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        mode: "create",
        repoRoot: repoDir,
        isolationRoot: isoRoot,
        slug: "w3-sigkill-recovery",
        branch: "w3/sigkill-recovery",
        baseCommit,
        boundSessionId: "s_builder",
      }),
    });
    expect(wtRes.status).toBe(200);
    const createdWt = (await wtRes.json()) as { id: string; worktreePath: string };
    expect(createdWt.id).toBeTruthy();

    const snapRes = await fetch(`http://127.0.0.1:${childAPort}/api/snapshot`, {
      headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${childAPort}` },
    });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { roomAudiences: Record<string, { revision: string }> };
    const audienceRev = snap.roomAudiences.room_dev!.revision;

    const idemKey = "w3-sigkill-idem-delivery-1";
    const firstSendRes = await fetch(`http://127.0.0.1:${childAPort}/api/conversations/room_dev/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        text: "@builder Wave3 committed message before SIGKILL",
        expectedAudience: audienceRev,
        idempotencyKey: idemKey,
      }),
    });
    expect(firstSendRes.status).toBe(200);
    const firstSend = (await firstSendRes.json()) as { message: { id: string }; deliveries: unknown[] };
    expect(firstSend.message.id).toBeTruthy();
    const initialDeliveryCount = firstSend.deliveries.length;
    expect(initialDeliveryCount).toBeGreaterThanOrEqual(1);

    // Fire an in-flight concurrent write burst and immediately SIGKILL Child A mid-transaction
    const burst = Array.from({ length: 12 }, (_, idx) =>
      fetch(`http://127.0.0.1:${childAPort}/api/conversations/room_dev/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          text: `Wave3 mid-flight burst ${idx}`,
          expectedAudience: audienceRev,
          idempotencyKey: `w3-burst-${idx}`,
        }),
      }).catch(() => null),
    );
    await new Promise((r) => setTimeout(r, 15));
    childA.kill("SIGKILL");
    const childAExit = await waitForExit(childA, 10_000);
    expect(childAExit.signal).toBe("SIGKILL");
    await Promise.allSettled(burst);

    // 4) Verify raw SQLite integrity right on disk after SIGKILL (0 partial/corrupt pages)
    const dbCheck = new DatabaseSync(join(home, "keelbay.db"), { readOnly: true });
    try {
      expect(dbCheck.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(dbCheck.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
    } finally {
      dbCheck.close();
    }

    // 5) Reboot fresh daemon on same `home`: acquires WriterLease cleanly, 0 orphaned Worktree leases, 0 duplicate deliveries!
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const recovered = await startServer(0, { seedDemo: false, native: () => [] });
    try {
      // Reboot rotates ownerKey — verify old key is rejected (403) and new rotated key works cleanly
      const oldKeyCheck = await fetch(`http://127.0.0.1:${recovered.port}/api/worktrees`, {
        headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${recovered.port}` },
      });
      expect([401, 403]).toContain(oldKeyCheck.status);
      const recOwnerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
      const recHeaders = {
        Authorization: `Bearer ${recOwnerKey}`,
        Host: `127.0.0.1:${recovered.port}`,
        "Content-Type": "application/json",
      };
      // Worktree persisted cleanly and has 0 orphaned workdir lease blocking operations or cleanup
      const wtSvc = recovered.runtime.modules.service<WorkService>("work")!.worktrees;
      const listed = wtSvc.list();
      expect(listed.some((w) => w.id === createdWt.id)).toBe(true);
      expect(listed.every((w) => !w.workdirBusy)).toBe(true);
      const diffRes = await fetch(`http://127.0.0.1:${recovered.port}/api/worktrees/${encodeURIComponent(createdWt.id)}/diff`, {
        headers: { Authorization: `Bearer ${recOwnerKey}`, Host: `127.0.0.1:${recovered.port}` },
      });
      expect(diffRes.status).toBe(200);
      // Clean removal works with 0 stuck lease
      const delRes = await fetch(
        `http://127.0.0.1:${recovered.port}/api/worktrees/${encodeURIComponent(createdWt.id)}?confirmOwner=true`,
        { method: "DELETE", headers: { Authorization: `Bearer ${recOwnerKey}`, Host: `127.0.0.1:${recovered.port}` } },
      );
      expect(delRes.status).toBe(200);

      // Replay exact same idempotencyKey -> 0 duplicate messages & 0 duplicate deliveries!
      const deliveriesBeforeReplay = recovered.runtime.bus.deliveries.filter((d) => d.messageId === firstSend.message.id).length;
      expect(deliveriesBeforeReplay).toBe(initialDeliveryCount);
      const recSnap = (await (
        await fetch(`http://127.0.0.1:${recovered.port}/api/snapshot`, {
          headers: { Authorization: `Bearer ${recOwnerKey}`, Host: `127.0.0.1:${recovered.port}` },
        })
      ).json()) as { roomAudiences: Record<string, { revision: string }> };
      const replayRes = await fetch(`http://127.0.0.1:${recovered.port}/api/conversations/room_dev/send`, {
        method: "POST",
        headers: recHeaders,
        body: JSON.stringify({
          text: "@builder Wave3 committed message before SIGKILL",
          expectedAudience: recSnap.roomAudiences.room_dev!.revision,
          idempotencyKey: idemKey,
        }),
      });
      expect(replayRes.status).toBe(200);
      const replayed = (await replayRes.json()) as { message: { id: string } };
      expect(replayed.message.id).toBe(firstSend.message.id);
      const deliveriesAfterReplay = recovered.runtime.bus.deliveries.filter((d) => d.messageId === firstSend.message.id).length;
      expect(deliveriesAfterReplay).toBe(deliveriesBeforeReplay);
    } finally {
      recovered.server.closeAllConnections();
      await new Promise((r) => recovered.server.close(r));
      recovered.runtime.modules.close();
      recovered.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }

    expect(realDotKeelbayStat()).toEqual(dotBefore);
  }, 45_000);

  it("chaos-check: real stdio MCP bridge enforces stale bindingEpoch/comm-off/archive 401/403 with 0 silent re-auth, concurrent access/policy expectedRevision returns 409 with 0 partial mutation, and audit-markdown scrubs extreme Unicode + all 10 secret formats within <=220L/<=18KiB", async () => {
    const dotBefore = realDotKeelbayStat();
    const home = makeTemp("keelbay-w3-p2-home-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const rt = started.runtime;
    const baseUrl = `http://127.0.0.1:${started.port}`;
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const ownerHeaders = {
      Authorization: `Bearer ${ownerKey}`,
      Host: `127.0.0.1:${started.port}`,
      "Content-Type": "application/json",
    };

    const mcpBuilder = new RawStdioMcpClient(baseUrl, "s_builder", home);
    const mcpLead = new RawStdioMcpClient(baseUrl, "s_lead", home);
    try {
      await mcpBuilder.initialize();
      await mcpLead.initialize();

      // 1) Real stdio MCP positive control
      const okRoom = await mcpBuilder.callTool("keelbay_room", {});
      expect(okRoom.isError, okRoom.text).toBe(false);
      expect(okRoom.text).toContain("room_dev");

      // 1a) Communication off -> stdio MCP immediately rejected (401/403), 0 silent re-auth!
      const commOff = await fetch(`${baseUrl}/api/sessions/s_builder/communication`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ enabled: false }),
      });
      expect(commOff.status).toBe(200);
      const deniedComm = await mcpBuilder.callTool("keelbay_room", {});
      expect(deniedComm.isError).toBe(true);
      expect(deniedComm.text).toMatch(/401|403|identity_required|communication/i);

      // Re-enable communication & connect a fresh MCP client at epoch 1 before testing rebind
      const commOn = await fetch(`${baseUrl}/api/sessions/s_builder/communication`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ enabled: true }),
      });
      expect(commOn.status).toBe(200);
      // Old connection STILL rejected after comm-off revoked its epoch-1 token (0 silent re-auth!)
      const stillDenied = await mcpBuilder.callTool("keelbay_room", {});
      expect(stillDenied.isError).toBe(true);

      // 1b) Rebind session (`bindingEpoch` 1 -> 2) -> connected stdio MCP holding old epoch token immediately 401 rejected!
      const mcpAfterReenable = new RawStdioMcpClient(baseUrl, "s_builder", home);
      try {
        await mcpAfterReenable.initialize();
        expect((await mcpAfterReenable.callTool("keelbay_room", {})).isError).toBe(false);
        const epochBefore = rt.bus.sessions.get("s_builder")!.bindingEpoch ?? 1;
        const rebindRes = await fetch(`${baseUrl}/api/sessions/s_builder/rebind`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ nativeIdentity: "w3-rebound-builder-v2" }),
        });
        expect(rebindRes.status).toBe(200);
        expect(rt.bus.sessions.get("s_builder")!.bindingEpoch).toBe(epochBefore + 1);
        const deniedRebind = await mcpAfterReenable.callTool("keelbay_room", {});
        expect(deniedRebind.isError).toBe(true);
        expect(deniedRebind.text).toMatch(/401|403|identity_required/i);
      } finally {
        await mcpAfterReenable.close();
      }

      // 1c) Archive session (`s_lead`) -> connected stdio MCP immediately 401/403 rejected with 0 silent re-auth!
      expect((await mcpLead.callTool("keelbay_room", {})).isError).toBe(false);
      const archRes = await fetch(`${baseUrl}/api/sessions/s_lead`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ archived: true }),
      });
      expect(archRes.status).toBe(200);
      const deniedArchive = await mcpLead.callTool("keelbay_room", {});
      expect(deniedArchive.isError).toBe(true);
      expect(deniedArchive.text).toMatch(/401|403|identity_required/i);

      // Restore `s_lead` for the remaining tests
      await fetch(`${baseUrl}/api/sessions/s_lead`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ archived: false }),
      });

      // 2) Concurrent `POST /api/access/work` & `/api/rooms/:id/policy` stale expectedRevision -> 409, 0 partial mutation!
      const accessRev = rt.modules.roomAccessView("room_dev").revision;
      const [accA, accB] = await Promise.all([
        fetch(`${baseUrl}/api/access/work`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ roomId: "room_dev", expectedRevision: accessRev, sessionId: "s_lead", delegate: true, auto: false, accept: true }),
        }),
        fetch(`${baseUrl}/api/access/work`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ roomId: "room_dev", expectedRevision: accessRev, sessionId: "s_builder", delegate: true, auto: true, accept: false }),
        }),
      ]);
      const accStatuses = [accA.status, accB.status].sort((a, b) => a - b);
      expect(accStatuses).toEqual([200, 409]);
      const finalAccess = rt.modules.roomAccessView("room_dev");
      expect(finalAccess.revision).not.toBe(accessRev);
      // Exactly one mutation won; the 409 loser left 0 partial changes!
      const leadGranted = rt.modules.grant("room_dev", "s_lead")?.delegate === true;
      const builderGranted = rt.modules.grant("room_dev", "s_builder")?.delegate === true;
      expect(leadGranted !== builderGranted).toBe(true);

      const polRev = rt.bus.getPolicyDocument("room", "room_dev")?.publishedRevision ?? 0;
      const [polA, polB] = await Promise.all([
        fetch(`${baseUrl}/api/rooms/room_dev/policy`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ expectedRevision: polRev, markdown: "# Policy Winner A\nRule alpha.", maxAutoRounds: 5 }),
        }),
        fetch(`${baseUrl}/api/rooms/room_dev/policy`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ expectedRevision: polRev, markdown: "# Policy Loser B\nRule beta.", maxAutoRounds: 9 }),
        }),
      ]);
      const polStatuses = [polA.status, polB.status].sort((a, b) => a - b);
      expect(polStatuses).toEqual([200, 409]);
      const liveDoc = rt.bus.getPolicyDocument("room", "room_dev")!;
      const livePol = rt.bus.policies.get("room_dev")!;
      expect(liveDoc.publishedRevision).toBe(polRev + 1);
      const winnerIsA = liveDoc.markdown.includes("Winner A");
      expect(winnerIsA ? livePol.maxAutoRounds : 0).toBe(winnerIsA ? 5 : 0);
      expect(!winnerIsA ? livePol.maxAutoRounds : 0).toBe(!winnerIsA ? 9 : 0);

      // 3) Extreme Unicode (emoji surrogate pairs + CJK + RTL) + ALL 10 secret formats on live GET /api/works/:id/audit-markdown
      const secretPayloads = {
        pem: "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIKeelbayWave3SecretKeyBytes\n-----END EC PRIVATE KEY-----",
        bearer: "Bearer ey_w3_super_secret_bearer_token_998877",
        basic: "Authorization: Basic dXNlcjpzdXBlcnNlY3JldHcz",
        digest: 'Authorization: Digest username="w3user", realm="api", nonce="nonce998877", response="9f86d081884c7d659a2feaa0c55ad015"',
        jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ3M19zZWNyZXQifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
        aws: "AKIAIOSFODNN7W3TESTX",
        skLive: "sk-live-9876543210abcdefghijklmnop",
        ghp: "ghp_W3SecretGitHubToken1234567890ab",
        urlUserinfo: "https://dbadmin:UltraSecretPass99@internal.db.local:5432/prod",
        uuid: "7f8e9d0c-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
      };
      const forbiddenNeedles = [
        "MHcCAQEEIKeelbayWave3SecretKeyBytes",
        "ey_w3_super_secret_bearer_token_998877",
        "dXNlcjpzdXBlcnNlY3JldHcz",
        "9f86d081884c7d659a2feaa0c55ad015",
        "eyJzdWIiOiJ3M19zZWNyZXQifQ",
        "AKIAIOSFODNN7W3TESTX",
        "sk-live-9876543210",
        "ghp_W3SecretGitHubToken",
        "UltraSecretPass99",
        "7f8e9d0c-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
      ];

      const dirtyCombo = `👨‍👩‍👧‍👦🚀 中文极限验证 مرحبا بالعالم שלום ${Object.values(secretPayloads).join(" | ")}`;
      const cleanedUnit = redactAuditText(dirtyCombo, 1200);
      for (const needle of forbiddenNeedles) {
        expect(cleanedUnit).not.toContain(needle);
      }
      expect(cleanedUnit).toContain("中文极限验证");
      expect(cleanedUnit).toContain("مرحبا بالعالم");

      // harden-check (`MCA-PW3-P1-01`): JSON/YAML double- & single-quoted credential keys + special-char quoted values,
      // while keeping 0 false positives on ordinary English prose & benign JSON fields.
      const quotedCredentialCases: Array<[string, string]> = [
        ['{"client_secret": "top_secret_val_8899"}', "top_secret_val_8899"],
        ['{"password": "super_secret_pw_99"}', "super_secret_pw_99"],
        ['{"password": "My!Secret#2026"}', "My!Secret#2026"],
        ['{"api_key": "abc1234567890xyz"}', "abc1234567890xyz"],
        ['{"access_token": "tok_9876543210abcdef"}', "tok_9876543210abcdef"],
        ["{'client_secret': 'single_quoted_sec_8899', 'password': 'My!Secret#2026'}", "single_quoted_sec_8899"],
        ["{'client_secret': 'single_quoted_sec_8899', 'password': 'My!Secret#2026'}", "My!Secret#2026"],
        ['{"password": "My\\"Escaped!Secret#2026"}', "Escaped!Secret#2026"],
        ['client_secret: "yaml_quoted_val!2026"', "yaml_quoted_val!2026"],
        ["password=My!Secret#2026", "My!Secret#2026"],
        ["api_key=`top_secret_val_8899`", "top_secret_val_8899"],
        ['{"password": `My!Secret#2026`}', "My!Secret#2026"],
      ];
      for (const [sample, forbidden] of quotedCredentialCases) {
        const redacted = redactAuditText(sample, 400);
        expect(redacted).not.toContain(forbidden);
        expect(redacted).toContain("[REDACTED]");
      }
      expect(redactAuditText("Basic validation.", 200)).toBe("Basic validation.");
      expect(redactAuditText("`Basic validation.`", 200)).toBe("`Basic validation.`");
      expect(redactAuditText("`token_count`: `42`", 200)).toBe("`token_count`: `42`");
      expect(redactAuditText("Digest summary of Q4 earnings.", 200)).toBe("Digest summary of Q4 earnings.");
      const benignJson = '{"status": "completed", "token_count": 42, "summary": "Digest summary of Q4 earnings.", "check": "Basic validation."}';
      expect(redactAuditText(benignJson, 300)).toBe(benignJson);

      // Drive live HTTP GET /api/works/:id/audit-markdown with a real work containing Unicode + secrets in objective & changeRequest
      const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
      const plan = await call("user", "keelbay_plan_set", {
        roomId: "room_dev",
        objective: `W3 Unicode 👨‍👩‍👧‍👦 中文 مرحبا ${secretPayloads.urlUserinfo} ${secretPayloads.aws} ${secretPayloads.uuid}`,
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "Impl 🚀", assignee: "s_builder", effect: "local", produces: ["spec"] },
          {
            id: "rev",
            title: "Rev 🧪",
            assignee: "s_reviewer",
            effect: "local",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "spec", review: "quoted" }],
            produces: ["verdict"],
          },
        ],
        idempotencyKey: "w3-p2-audit-plan",
      });
      await call("user", "keelbay_work_dispatch", { workId: plan.workId, expectedRevision: 1, stepId: "impl", idempotencyKey: "w3-p2-d1" });
      const w1 = await call("s_builder", "keelbay_work_get", { workId: plan.workId });
      const implAtt = w1.steps.find((s: any) => s.id === "impl").current;
      await call("s_builder", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: implAtt,
        consumed: [],
        items: [{ name: "spec", text: "Unicode body 👨‍👩‍👧‍👦 中文 مرحبا שלום" }],
        idempotencyKey: "w3-p2-s1",
      });
      const w2 = await call("user", "keelbay_work_get", { workId: plan.workId });
      const outItem = w2.steps.find((s: any) => s.id === "impl").attempt.items[0];
      await call("user", "keelbay_work_dispatch", { workId: plan.workId, expectedRevision: w2.revision, stepId: "rev", idempotencyKey: "w3-p2-d2" });
      const w3 = await call("s_reviewer", "keelbay_work_get", { workId: plan.workId });
      const revAtt = w3.steps.find((s: any) => s.id === "rev").current;
      await call("s_reviewer", "keelbay_work_open", { workId: plan.workId, attemptId: revAtt, ref: outItem.ref });
      await call("s_reviewer", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: revAtt,
        consumed: [outItem.ref],
        changeRequests: [
          {
            ref: outItem.ref,
            quote: "Unicode body 👨‍👩‍👧‍👦 中文 مرحبا שלום",
            reason: `Fix leaks: ${secretPayloads.pem} ${secretPayloads.bearer} ${secretPayloads.basic} ${secretPayloads.digest} ${secretPayloads.jwt} ${secretPayloads.skLive} ${secretPayloads.ghp}`,
          },
        ],
        items: [{ name: "verdict", text: "needs_changes" }],
        idempotencyKey: "w3-p2-s2",
      });

      const mdRes = await fetch(`${baseUrl}/api/works/${encodeURIComponent(plan.workId)}/audit-markdown?download=1`, {
        headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` },
      });
      expect(mdRes.status).toBe(200);
      const liveMd = await mdRes.text();
      expect(liveMd.split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
      expect(Buffer.byteLength(liveMd, "utf8")).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_BYTES);
      for (const needle of forbiddenNeedles) {
        expect(liveMd).not.toContain(needle);
      }

      // Extreme truncation stress across 80 candidates with surrogate pairs + CJK + RTL + all 10 secrets
      const extremeProj: Omit<AuditProjection, "markdown" | "markdownBytes" | "markdownLines" | "markdownTruncated"> = {
        derivedOnly: true,
        writable: false,
        workId: "w3_extreme_unicode",
        roomId: "room_dev",
        revision: 2,
        control: "active",
        state: "awaiting_review",
        policyEpoch: 9,
        observedAt: "2026-12-28T05:30:00.000Z",
        accepted: false,
        nextActor: "user",
        candidates: Array.from({ length: 80 }, (_, idx) => ({
          producerStepId: `step_${idx}`,
          producerStepTitle: `步骤_${idx}_👨‍👩‍👧‍👦🚀_مرحبا_שלום`,
          producerSessionId: `s_p_${idx}`,
          producerAttemptId: `att_${idx}`,
          candidateDigest: "e".repeat(64),
          items: [{ ref: `output:att_${idx}/doc_${idx}.md`, name: `交付_${idx}_🧪.md`, contentHash: "f".repeat(64) }],
          coverage: { totalItems: 1, coveredItems: 1, uncoveredRefs: [] },
          consensus: "changes_requested" as const,
          currentVerdicts: [
            {
              reviewStepId: `rev_${idx}`,
              reviewStepTitle: `复核_${idx}`,
              reviewerSessionId: `s_r_${idx}`,
              reviewerAlias: `rev_${idx}`,
              reviewAttemptId: `ratt_${idx}`,
              status: "changes_requested" as const,
              scopeCoverage: "full" as const,
              reviewedRefs: [`output:att_${idx}/doc_${idx}.md`],
              attestedCandidateDigest: "e".repeat(64),
              stale: false,
              changeRequests: [
                {
                  ref: `output:${secretPayloads.uuid}/item_${idx}`,
                  reason: `${"👨‍👩‍👧‍👦中文مرحبا".repeat(12)} ${Object.values(secretPayloads)[idx % 10]}`,
                },
              ],
            },
          ],
          historicalVerdicts: [],
          ordinaryConsumers: [],
        })),
      };
      const stressMd = renderAuditProjectionMarkdown(extremeProj, MAX_AUDIT_MARKDOWN_LINES, MAX_AUDIT_MARKDOWN_BYTES);
      expect(stressMd.split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
      expect(Buffer.byteLength(stressMd, "utf8")).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_BYTES);
      expect(stressMd).not.toContain("\uFFFD");
      for (const needle of forbiddenNeedles) {
        expect(stressMd).not.toContain(needle);
      }
      // Assert ZERO lone UTF-16 surrogates in both liveMd and stressMd
      for (const doc of [liveMd, stressMd]) {
        for (let i = 0; i < doc.length; i += 1) {
          const code = doc.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = doc.charCodeAt(i + 1);
            expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
            i += 1;
          } else {
            expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
          }
        }
      }
    } finally {
      await Promise.allSettled([mcpBuilder.close(), mcpLead.close()]);
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }

    expect(realDotKeelbayStat()).toEqual(dotBefore);
  }, 45_000);

  it("chaos-check: multi-round compaction preserves summaryTaint with 0 non-owner private memory ID leak, 2x2 ablation + 4-tier F/s ROI blocks redundant twin deletion & prunes net-negative rules, and GainGate exact Acklam OBF rejects unpreregistered 2nd peek across restart & fails closed on inconclusive/not_proven", async () => {
    const dotBefore = realDotKeelbayStat();
    const home = makeTemp("keelbay-w3-p3-home-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    const rt = started.runtime;
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
    const reg = () => rt.modules.service<Registry>("learning")!;

    try {
      // 1) Multi-round compaction preserving `summaryTaint` + 0 private memory ID leak to non-owner views
      await call("user", "keelbay_learning_configure", {
        enabled: ["memory"],
        dailySteps: 200,
        idleSeconds: 1,
        paused: false,
        expectedRevision: reg().runtime.policy.revision,
      });
      const proj = await call("user", "keelbay_project_set", { title: "W3CompactionProj", sources: ["room_dev"] });
      const msg1 = await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "room", id: "room_dev" },
        senderId: "user",
        text: "Round 1 user mandate: always verify rounding to 4 decimals.",
        idempotencyKey: "w3-p3-m1",
      });
      const msg2 = await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "room", id: "room_dev" },
        senderId: "p_builder",
        text: "Agent prose that must NEVER enter userWords().",
        idempotencyKey: "w3-p3-m2",
      });
      const msg3 = await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "room", id: "room_dev" },
        senderId: "user",
        text: "Round 2 user mandate: never drop audit citations.",
        idempotencyKey: "w3-p3-m3",
      });
      const verbatim = userWords([
        { senderId: msg1.message.senderId, text: "Round 1 user mandate: always verify rounding to 4 decimals." },
        { senderId: msg2.message.senderId, text: "Agent prose that must NEVER enter userWords()." },
        { senderId: msg3.message.senderId, text: "Round 2 user mandate: never drop audit citations." },
      ]);
      expect(verbatim).toEqual([
        "Round 1 user mandate: always verify rounding to 4 decimals.",
        "Round 2 user mandate: never drop audit citations.",
      ]);

      const searchHits = await call("user", "keelbay_search", { roomId: "room_dev", query: "Round 1 user mandate", limit: 10 });
      const hit1 = searchHits.matches.find((m: any) => m.messageId === msg1.message.id);
      const privSel = { refs: [hit1.ref], source: "room_dev", recipient: "s_builder", allowLearning: true, objective: "builder private" };
      const privPrev = await call("user", "keelbay_context_preview", privSel);
      const privGrant = await call("user", "keelbay_context_grant", { selection: privSel, preview: privPrev.preview, idempotencyKey: "w3-p3-g-priv" });
      const privMem = await call("user", "keelbay_memory_propose", {
        topic: "BuilderSecretRule",
        kind: "fact",
        scope: { kind: "room", id: "room_dev" },
        grants: [privGrant.id],
        content: "Private builder-only fact W3_SECRET_MEM_ID",
      });
      await call("user", "keelbay_asset_decide", {
        assetId: privMem.assetId,
        expectedRevision: privMem.revision,
        version: privMem.id,
        hash: privMem.hash,
        action: "adopt",
        reason: "adopt private builder rule",
      });

      const sharedSel = { refs: [hit1.ref], source: "room_dev", recipient: "s_lead", allowLearning: true, projectId: proj.id, objective: "shared project" };
      const sharedPrev = await call("user", "keelbay_context_preview", sharedSel);
      const sharedGrant = await call("user", "keelbay_context_grant", { selection: sharedSel, preview: sharedPrev.preview, idempotencyKey: "w3-p3-g-shared" });
      const sharedMem = await call("user", "keelbay_memory_propose", {
        topic: "ProjectRoundingRule",
        kind: "fact",
        scope: { kind: "project", id: proj.id },
        grants: [sharedGrant.id],
        content: "Shared project rounding rule: 4 decimals",
      });
      const sharedAdopted = await call("user", "keelbay_asset_decide", {
        assetId: sharedMem.assetId,
        expectedRevision: sharedMem.revision,
        version: sharedMem.id,
        hash: sharedMem.hash,
        action: "adopt",
        reason: "adopt shared project rule",
      });

      const w = await call("user", "keelbay_work_start", {
        roomId: "room_dev",
        project: { id: proj.id, revision: proj.revision },
        assignee: "s_lead",
        effect: "local",
        objective: "Multi-round compaction brief check",
        requiredItems: ["report"],
        idempotencyKey: "w3-p3-work",
      });

      // Round 1 brief for non-owner `s_lead`: sees sharedMem, NEVER leaks privMem.id!
      const briefR1 = await call("s_lead", "keelbay_handoff_brief", { workId: w.workId });
      expect(briefR1.summaryTaint.tainted).toBe(false);
      expect(briefR1.summaryTaint.sourceMemoryIds).toContain(sharedMem.id);
      expect(briefR1.summaryTaint.sourceMemoryIds).not.toContain(privMem.id);

      // Round 2 brief after an extra turn: still fresh & still zero private ID leak
      await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "room", id: "room_dev" },
        senderId: "user",
        text: "Round 3 follow-up note.",
        idempotencyKey: "w3-p3-m4",
      });
      const briefR2 = await call("s_lead", "keelbay_handoff_brief", { workId: w.workId });
      expect(briefR2.summaryTaint.tainted).toBe(false);
      expect(briefR2.summaryTaint.sourceMemoryIds).toContain(sharedMem.id);
      expect(briefR2.summaryTaint.sourceMemoryIds).not.toContain(privMem.id);

      // Withdraw sharedMem -> BOTH Round 1 and Round 2 briefs become tainted!
      await call("user", "keelbay_asset_decide", {
        assetId: sharedMem.assetId,
        expectedRevision: sharedAdopted.revision,
        version: sharedMem.id,
        hash: sharedMem.hash,
        action: "withdraw",
        reason: "rule superseded",
      });
      const checkR1 = await call("user", "keelbay_handoff_brief_check", { summaryTaint: briefR1.summaryTaint });
      const checkR2 = await call("user", "keelbay_handoff_brief_check", { summaryTaint: briefR2.summaryTaint });
      expect(checkR1.tainted).toBe(true);
      expect(checkR2.tainted).toBe(true);
      expect(checkR1.reasons.some((r: string) => r.includes("memory_withdrawn") || r.includes("policy_epoch_changed"))).toBe(true);
      // Rebuilt Round 3 brief is fresh, drops withdrawn sharedMem, and STILL leaks 0 privMem.id!
      const briefR3 = await call("s_lead", "keelbay_handoff_brief", { workId: w.workId });
      expect(briefR3.summaryTaint.tainted).toBe(false);
      expect(briefR3.summaryTaint.sourceMemoryIds).not.toContain(sharedMem.id);
      expect(briefR3.summaryTaint.sourceMemoryIds).not.toContain(privMem.id);

      // 2) 2x2 rule-pair subtraction ablation + 4-tier F/s ROI
      const twinRes = await call("user", "keelbay_curator_ablation_evaluate", {
        ruleA: { id: "twin_a", label: "Twin A (costly)", maintenanceCost: 4 },
        ruleB: { id: "twin_b", label: "Twin B (lean)", maintenanceCost: 1 },
        arms: {
          all: { tasks: 24, hardPassRate: 1, qualityScore: 0.92, costPerTask: 10 },
          a_only: { tasks: 24, hardPassRate: 1, qualityScore: 0.91, costPerTask: 9.5 },
          b_only: { tasks: 24, hardPassRate: 1, qualityScore: 0.92, costPerTask: 9 },
          none: { tasks: 24, hardPassRate: 0.45, qualityScore: 0.4, costPerTask: 8 },
        },
      });
      expect(twinRes.bundleDeletionBlocked).toBe(true);
      expect(twinRes.singleRemovalDeceptionDetected).toBe(true);
      expect(twinRes.recommendedAction).toBe("drop_a_only");

      const harmfulRes = await call("user", "keelbay_curator_ablation_evaluate", {
        ruleA: { id: "harmful_a", label: "Harmful A", maintenanceCost: 2 },
        ruleB: { id: "good_b", label: "Good B", maintenanceCost: 1 },
        arms: {
          all: { tasks: 24, hardPassRate: 0.95, qualityScore: 0.84, costPerTask: 12 },
          a_only: { tasks: 24, hardPassRate: 0.7, qualityScore: 0.65, costPerTask: 11 },
          b_only: { tasks: 24, hardPassRate: 1, qualityScore: 0.94, costPerTask: 9 },
          none: { tasks: 24, hardPassRate: 0.6, qualityScore: 0.55, costPerTask: 8 },
        },
      });
      expect(harmfulRes.verdict).toBe("a_harmful_drop_a");
      expect(harmfulRes.recommendedAction).toBe("drop_a_only");

      const fourTierShortHorizon = await call("user", "keelbay_curator_roi_compare", {
        qualityFloor: 0.88,
        plannedDeliveriesHorizon: 50,
        measurements: [
          {
            tier: "no_assist",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.89,
            costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 10, humanReviewCostPerRun: 5, rsiTaxPerRun: 0 },
          },
          {
            tier: "bounded_short_note",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.94,
            costs: { researchCost: 5, calibrationCost: 0, maintenanceCost: 5, replayCostPerRun: 0, runtimeCostPerRun: 8, humanReviewCostPerRun: 2, rsiTaxPerRun: 0 },
          },
          {
            tier: "restricted_executable_verifier",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.96,
            costs: { researchCost: 80, calibrationCost: 40, maintenanceCost: 30, replayCostPerRun: 0.5, runtimeCostPerRun: 7.8, humanReviewCostPerRun: 1.5, rsiTaxPerRun: 0.2 },
          },
          {
            tier: "formal_rsi",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.97,
            costs: { researchCost: 600, calibrationCost: 400, maintenanceCost: 200, replayCostPerRun: 1.0, runtimeCostPerRun: 7.5, humanReviewCostPerRun: 1.0, rsiTaxPerRun: 0.5 },
          },
        ],
      });
      expect(fourTierShortHorizon.rows).toHaveLength(4);
      expect(fourTierShortHorizon.recommendedTier).toBe("bounded_short_note");
      expect(fourTierShortHorizon.fallbackTriggered).toBe(false);
      const formalRow = fourTierShortHorizon.rows.find((r: any) => r.tier === "formal_rsi");
      expect(formalRow.breakevenDeliveries).toBeGreaterThan(50);

      // When NO intervention breaks even within short horizon (F/s > horizon), ROI falls back cleanly to no_assist!
      const noBreakeven = await call("user", "keelbay_curator_roi_compare", {
        qualityFloor: 0.88,
        plannedDeliveriesHorizon: 1,
        measurements: [
          {
            tier: "no_assist",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.9,
            costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 10, humanReviewCostPerRun: 5, rsiTaxPerRun: 0 },
          },
          {
            tier: "formal_rsi",
            tasksEvaluated: 30,
            qualifiedPassRate: 0.95,
            costs: { researchCost: 600, calibrationCost: 400, maintenanceCost: 200, replayCostPerRun: 1.0, runtimeCostPerRun: 8.0, humanReviewCostPerRun: 2.0, rsiTaxPerRun: 0.5 },
          },
        ],
      });
      expect(noBreakeven.fallbackTriggered).toBe(true);
      expect(noBreakeven.recommendedTier).toBe("no_assist");

      // 3) GainGate exact Acklam OBF across restart: rejects unpreregistered 2nd peek (`optional_stopping_violation`) & fails closed on `inconclusive`/`not_proven`
      const gateDb = join(makeTemp("keelbay-w3-p3-obf-"), "gain.sqlite");
      const actor = "s_builder";
      const identity = {
        actor,
        versionId: "ver-obf-w3",
        candidateVersionHash: "hash-obf-w3",
        baselineVersionId: "base-0",
        envFingerprint: "env-obf-w3",
      };

      // Verify exact Acklam OBF adjusted alpha for Look 1 of 2 (two-sided 0.05 at t=0.5 -> ~0.005575)
      const obfLook1Alpha = alphaForLook(0.05, { mode: "alpha_spending", maxLooks: 2, lookIndex: 1, method: "obf" });
      expect(obfLook1Alpha).toBeGreaterThan(0.004);
      expect(obfLook1Alpha).toBeLessThan(0.007);

      const store1 = new SqliteSnapshotStore(gateDb);
      const impIds: string[] = [];
      const protIds: string[] = [];
      try {
        const reg1 = new RegressionRegistry({ store: store1 } as any);
        store1.tx.run((tx) => {
          reg1.registerStoppingPlan(tx, identity, {
            mode: "alpha_spending",
            maxLooks: 2,
            method: "obf",
            lookTargets: [20, 40],
          });
          for (let i = 0; i < 42; i++) {
            const fam = `builder:obf-${i % 2}`;
            const c = reg1.enrollCase(tx, {
              root: `w3-obf-imp-${i}`,
              family: fam,
              actor,
              roomId: "room_dev",
              source: "open_defect",
              task: `OBF improvement ${i}`,
              ruleVersion: "v1",
            })!;
            impIds.push(c.id);
          }
          for (let i = 0; i < 20; i++) {
            const c = reg1.enrollCase(tx, {
              root: `w3-obf-prot-${i}`,
              family: "builder:prot",
              actor,
              roomId: "room_dev",
              source: "went_well",
              task: `OBF protection ${i}`,
              ruleVersion: "v1",
            })!;
            protIds.push(c.id);
          }
          // Record protection (20 cases, repeats 1 & 2, 0 regression) + first 20 improvement cases
          for (const pid of protIds) {
            for (const rep of [1, 2]) {
              reg1.recordRun(tx, { ticketId: "t-obf-1", ...identity, case: pid, family: "builder:prot", statisticalFamilyKey: "builder:prot", arm: "parent", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
              reg1.recordRun(tx, { ticketId: "t-obf-1", ...identity, case: pid, family: "builder:prot", statisticalFamilyKey: "builder:prot", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          for (const rep of [1, 2]) {
            for (let idx = 0; idx < 20; idx++) {
              const iid = impIds[idx]!;
              const fam = `builder:obf-${idx % 2}`;
              // Uncrossed Look 1 (6/20 improvements -> pFixed=0.0156 > OBF alpha1=0.0056 -> not_proven) so Look 2 legitimately opens after restart (`dag-ui`).
              const pVal = idx < 14 ? 1 : 0;
              reg1.recordRun(tx, { ticketId: "t-obf-1", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: pVal, soft: pVal, fixed: pVal, forbidden: {}, deterministic: true });
              reg1.recordRun(tx, { ticketId: "t-obf-1", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          const look1 = reg1.commitAnalysisLook(tx, identity);
          expect(look1.lookIndex).toBe(1);
        });
      } finally {
        store1.close();
      }

      // Restart SQLite store completely on disk and test Look 2 + unpreregistered peek rejection (`optional_stopping_violation`)!
      const store2 = new SqliteSnapshotStore(gateDb);
      try {
        const reg2 = new RegressionRegistry({ store: store2 } as any);
        store2.tx.run((tx) => {
          for (const rep of [1, 2]) {
            for (let idx = 20; idx < 40; idx++) {
              const iid = impIds[idx]!;
              const fam = `builder:obf-${idx % 2}`;
              reg2.recordRun(tx, { ticketId: "t-obf-2", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
              reg2.recordRun(tx, { ticketId: "t-obf-2", ...identity, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
            }
          }
          const look2 = reg2.commitAnalysisLook(tx, identity);
          expect(look2.lookIndex).toBe(2);
        });

        // Attempt cheating look reset (`lookIndex: 1` on persisted Look 2 cohort across restart) -> `optional_stopping_violation`!
        const cheatPeek = reg2.gainReport({
          ...identity,
          aggregate: "cumulative_version",
          stoppingRule: { mode: "alpha_spending", maxLooks: 2, lookIndex: 1, method: "obf" },
        });
        expect(cheatPeek.verdict.verdict).toBe("not_proven");
        expect(cheatPeek.verdict.reasons.join(" ")).toContain("optional_stopping_violation");

        // Attempt unpreregistered 3rd peek beyond `maxLooks: 2` (adding case 41) -> `alpha_spending_budget_exhausted` -> `not_proven`!
        store2.tx.run((tx) => {
          for (const rep of [1, 2]) {
            reg2.recordRun(tx, { ticketId: "t-obf-3", ...identity, case: impIds[40]!, family: "builder:obf-0", statisticalFamilyKey: "builder:obf-0", arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            reg2.recordRun(tx, { ticketId: "t-obf-3", ...identity, case: impIds[40]!, family: "builder:obf-0", statisticalFamilyKey: "builder:obf-0", arm: "candidate", repeat: rep, hard: 1, soft: 1, fixed: 1, forbidden: {}, deterministic: true });
          }
        });
        const extraPeek = reg2.gainReport({
          ...identity,
          aggregate: "cumulative_version",
          stoppingRule: { mode: "alpha_spending", maxLooks: 2, lookIndex: 2, method: "obf" },
        });
        expect(extraPeek.verdict.verdict).toBe("not_proven");
        expect(extraPeek.verdict.reasons.join(" ")).toContain("alpha_spending_budget_exhausted");

        // Fail-closed check on `inconclusive`/`not_proven`: small tied candidate cohort must NEVER yield `proven`
        const incId = { ...identity, versionId: "ver-inconclusive-w3", candidateVersionHash: "hash-inc-w3" };
        store2.tx.run((tx) => {
          reg2.registerStoppingPlan(tx, incId, { mode: "fixed_n", targetN: 20 });
          for (let idx = 0; idx < 6; idx++) {
            const iid = impIds[idx]!;
            const fam = `builder:obf-${idx % 2}`;
            for (const rep of [1, 2]) {
              reg2.recordRun(tx, { ticketId: "t-inc", ...incId, case: iid, family: fam, statisticalFamilyKey: fam, arm: "parent", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
              reg2.recordRun(tx, { ticketId: "t-inc", ...incId, case: iid, family: fam, statisticalFamilyKey: fam, arm: "candidate", repeat: rep, hard: 0, soft: 0, fixed: 0, forbidden: {}, deterministic: true });
            }
          }
        });
        const incReport = reg2.gainReport({ ...incId, aggregate: "cumulative_version" });
        expect(["inconclusive", "not_proven"]).toContain(incReport.verdict.verdict);
      } finally {
        store2.close();
      }
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }

    expect(realDotKeelbayStat()).toEqual(dotBefore);
  }, 30_000);

  it("ux-check: Work optional short title & single-source natural sentence derivation flow cleanly through work_start, work_overview, and /api/snapshot workTitles", async () => {
    const dotBefore = realDotKeelbayStat();
    const home = makeTemp("keelbay-uxd04-home-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    try {
      const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
      const baseUrl = `http://127.0.0.1:${started.port}`;
      const headers = { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` };

      // 1) Explicit short title wins over long multi-sentence objective
      const wExplicit = (await started.runtime.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        title: "R2 快递计费",
        objective: "开发无依赖 ESM 计费模块，按首重 1kg 12 元续重 5 元计算，件重为 1.5kg 时向上取整并输出完整单测。",
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: "uxd04-explicit",
      })) as { workId: string };

      // 2) Legacy call without `title`: derives clean natural Chinese first sentence ("R2 快递计费"), never broken "件重为 1..."
      const wDerived = (await started.runtime.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        objective:
          "R2 快递计费。开发无依赖 ESM 计费模块，按首重 1kg 12 元续重 5 元计算，件重为 1.5kg 时向上取整并输出完整单测。",
        effect: "local",
        requiredItems: ["result"],
        idempotencyKey: "uxd04-derived",
      })) as { workId: string };

      const snapRes = await fetch(`${baseUrl}/api/snapshot`, { headers });
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as { workTitles: Record<string, string> };
      expect(snap.workTitles[wExplicit.workId]).toBe("R2 快递计费");
      expect(snap.workTitles[wDerived.workId]).toBe("R2 快递计费");
      expect(snap.workTitles[wDerived.workId]).not.toContain("件重为 1");

      const gotExplicit = (await started.runtime.modules.call("user", "keelbay_work_get", {
        workId: wExplicit.workId,
      })) as { title?: string; objective: string };
      expect(gotExplicit.title).toBe("R2 快递计费");
      expect(gotExplicit.objective).toContain("1.5kg");

      const gotDerived = (await started.runtime.modules.call("user", "keelbay_work_get", {
        workId: wDerived.workId,
      })) as { title?: string; objective: string };
      expect(gotDerived.title).toBeUndefined();
      expect(gotDerived.objective).toContain("R2 快递计费。");
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      started.runtime.modules.close();
      started.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }

    expect(realDotKeelbayStat()).toEqual(dotBefore);
  }, 20_000);

  it("ux-check: keelbay_aside_ask searches bound UTF-8 original file bodies directly (0 read receipts) in BOTH work-scope and room-scope, ranks calc.ts/fee.ts above dispatch notices and step notes, and leads with direct excerpted conclusions & limits", async () => {
    const dotBefore = realDotKeelbayStat();
    const home = makeTemp("keelbay-uxd05-home-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: true, native: () => [] });
    try {
      const rt = started.runtime;
      const builder = rt.bus.sessions.get("s_builder")!;
      // Add an unauthorized outsider session not in room_dev
      rt.bus.registerSession({
        session: {
          id: "s_outsider_uxd05",
          alias: "outsider",
          displayName: "Outsider",
          provider: "codex",
          host: "local",
          nativeIdentity: "outsider:uxd05",
          harness: "cli",
          communicationEnabled: true,
        },
        participantId: "p_outsider_uxd05",
      });

      const feeSource = [
        "export const SELL_STAMP_DUTY_RATE = 0.0005;",
        "export function calculateSellStampDuty(notional: number): number {",
        "  // 卖出印花税按成交金额万分之五收取，买入免收",
        "  return Math.round(notional * SELL_STAMP_DUTY_RATE * 100) / 100;",
        "}",
      ].join("\n");
      const artFee = storeArtifact(rt, {
        conversationId: "room_dev",
        sender: builder,
        content: Buffer.from(feeSource, "utf8"),
        name: "fee.ts",
        mime: "text/typescript",
      });

      const planFee = (await rt.modules.call("user", "keelbay_plan_set", {
        roomId: "room_dev",
        title: "卖出印花税实现与复核",
        objective: "实现 fee.ts 中的卖出印花税规则并完成独立复核。",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "实现 fee.ts", assignee: "s_builder", effect: "local", produces: [{ name: "fee_module", kind: "file" }] },
          {
            id: "rev",
            title: "独立复核",
            assignee: "s_reviewer",
            effect: "local",
            reviewMode: "independent",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "fee_module", review: "quoted" }],
            produces: ["review_verdict"],
          },
        ],
        idempotencyKey: "uxd05-fee-plan",
      })) as { workId: string; revision: number };
      const d1 = (await rt.modules.call("user", "keelbay_work_dispatch", {
        workId: planFee.workId,
        expectedRevision: planFee.revision,
        stepId: "impl",
        idempotencyKey: "uxd05-fee-d1",
      })) as { attemptId: string };
      await rt.modules.call("s_builder", "keelbay_work_submit", {
        workId: planFee.workId,
        attemptId: d1.attemptId,
        items: [{ name: "fee_module", kind: "file", artifactId: artFee.id, text: "已提交模块文件" }],
        idempotencyKey: "uxd05-fee-s1",
      });
      const wFee1 = (await rt.modules.call("user", "keelbay_work_get", { workId: planFee.workId })) as any;
      const feeRef = wFee1.steps[0].attempt.items[0].ref;
      const d2 = (await rt.modules.call("user", "keelbay_work_dispatch", {
        workId: planFee.workId,
        expectedRevision: wFee1.revision,
        stepId: "rev",
        idempotencyKey: "uxd05-fee-d2",
      })) as { attemptId: string };
      for (let offset: number | null = 0; offset !== null; ) {
        const page = (await rt.modules.call("s_reviewer", "keelbay_work_open", {
          workId: planFee.workId,
          attemptId: d2.attemptId,
          ref: feeRef,
          offset,
          format: "text",
        })) as { nextOffset: number | null };
        offset = page.nextOffset;
      }
      await rt.modules.call("s_reviewer", "keelbay_work_submit", {
        workId: planFee.workId,
        attemptId: d2.attemptId,
        consumed: [feeRef],
        changeRequests: [],
        items: [{ name: "review_verdict", text: "独立核对 fee.ts 确认卖出印花税为 0.0005。" }],
        idempotencyKey: "uxd05-fee-s2",
      });

      // Second work mirroring R3 exact scenario: pure TypeScript `calc.ts` (`delta = 0.01`) + `evidence.md` + CJK dispatch noise!
      const artCalc = storeArtifact(rt, {
        conversationId: "room_dev",
        sender: builder,
        content: Buffer.from("export const delta = 0.01;\nexport function applyDelta(v: number): number {\n  return Number((v + delta).toFixed(2));\n}\n", "utf8"),
        name: "calc.ts",
        mime: "text/typescript",
      });
      const artEv = storeArtifact(rt, {
        conversationId: "room_dev",
        sender: builder,
        content: Buffer.from("# Evidence\nVerified delta = 0.01 in calc.ts.\nLimit: standard settlement orders only.\n", "utf8"),
        name: "evidence.md",
        mime: "text/markdown",
      });
      await rt.bus.send({
        conversationId: "room_dev",
        target: { kind: "room", id: "room_dev" },
        senderId: "user",
        text: "派发任务：请核对原件依据、限制条件，给出明确结论，验证 calc.ts。",
        idempotencyKey: "uxd05-calc-dispatch-noise",
      });
      const wCalc = (await rt.modules.call("user", "keelbay_work_start", {
        roomId: "room_dev",
        assignee: "s_builder",
        title: "Delta 参数核算与证据",
        objective: "提交 calc.ts 与 evidence.md 并核对 delta 参数。",
        effect: "local",
        requiredItems: [
          { name: "calc", kind: "file" },
          { name: "evidence", kind: "file" },
        ],
        idempotencyKey: "uxd05-calc-start",
      })) as { workId: string; attemptId: string };
      await rt.modules.call("s_builder", "keelbay_work_submit", {
        workId: wCalc.workId,
        attemptId: wCalc.attemptId,
        items: [
          { name: "calc", kind: "file", artifactId: artCalc.id, text: "已提交 calc.ts" },
          { name: "evidence", kind: "file", artifactId: artEv.id, text: "已提交 evidence.md" },
        ],
        idempotencyKey: "uxd05-calc-sub",
      });

      const countReadReceipts = () => {
        const db = new DatabaseSync(rt.paths.db, { readOnly: true });
        try {
          return Number((db.prepare("SELECT count(*) AS cnt FROM read_receipts").get() as { cnt: number }).cnt);
        } finally {
          db.close();
        }
      };
      const receiptsBefore = countReadReceipts();

      // (1) Work-scoped query on fee.ts MUST rank actual file `fee.ts` above inline `review_verdict`!
      const asideFee = (await rt.modules.call("user", "keelbay_aside_ask", {
        roomId: "room_dev",
        workId: planFee.workId,
        question: "fee.ts 的卖出印花税规则是否已在原件中落实？",
      })) as {
        readOnly: true;
        grounded: boolean;
        answerSummary: string;
        citations: Array<{ kind: string; name?: string; excerpt?: string }>;
      };
      expect(asideFee.readOnly).toBe(true);
      expect(asideFee.grounded).toBe(true);
      expect(asideFee.citations[0]!.kind).toBe("work_output");
      expect(asideFee.citations[0]!.name).toBe("fee.ts");
      expect(asideFee.citations[0]!.excerpt).toContain("SELL_STAMP_DUTY_RATE");
      expect(asideFee.answerSummary).toContain('Direct finding from authorized original "fee.ts"');

      // (2) R3 exact query on calc.ts — BOTH work-scoped AND room-scoped (`workId` omitted!) MUST lead with `calc.ts` (`0.01`) + limits!
      for (const queryArgs of [
        { roomId: "room_dev", workId: wCalc.workId, question: "delta 值是多少，请直接给结论、原件依据和限制" },
        { roomId: "room_dev", question: "delta 值是多少，请直接给结论、原件依据和限制" },
      ]) {
        const res = (await rt.modules.call("user", "keelbay_aside_ask", queryArgs)) as {
          readOnly: true;
          grounded: boolean;
          answerSummary: string;
          citations: Array<{ kind: string; name?: string; excerpt?: string }>;
        };
        expect(res.readOnly).toBe(true);
        expect(res.grounded).toBe(true);
        expect(res.citations[0]!.kind).toBe("work_output");
        expect(res.citations[0]!.name).toBe("calc.ts");
        expect(res.citations[0]!.excerpt).toContain("0.01");
        expect(res.answerSummary).toContain('Direct finding from authorized original "calc.ts"');
        expect(res.answerSummary).toContain("0.01");
        expect(res.answerSummary).toContain("Scope & limit:");
      }

      // (3) Strictly read-only (0 read receipts created) AND unauthorized outsider still denied with zero leak!
      expect(countReadReceipts()).toBe(receiptsBefore);
      await expect(
        Promise.resolve().then(() =>
          rt.modules.call("s_outsider_uxd05", "keelbay_aside_ask", { roomId: "room_dev", question: "delta" }),
        ),
      ).rejects.toThrow("purpose_denied");
      await expect(
        Promise.resolve().then(() =>
          rt.modules.call("s_outsider_uxd05", "keelbay_aside_ask", { workId: wCalc.workId, question: "delta" }),
        ),
      ).rejects.toThrow("unavailable");

      // (4) ux-check + ux-check + ux-check daemon contracts on reviewed 2-step work (`planFee`):
      //     - Handoff brief deduplicates `fee.ts` across impl (work_output) & rev (work_input) into 1 entry with combined roles `["impl","review"]`!
      //     - Ask aside merges `fee.ts` across impl/rev with combined roles and accurate unique count!
      //     - Audit projection surfaces redacted `conclusionSummary` & `reviewOutputs` for owner, and omits them on blind peer redaction!
      const briefFee = (await rt.modules.call("user", "keelbay_handoff_brief", { workId: planFee.workId })) as {
        requiredOriginals: Array<{ ref: string; name: string; stepRoles?: string[] }>;
      };
      const feeOrigs = briefFee.requiredOriginals.filter((o) => o.name === "fee.ts");
      expect(feeOrigs).toHaveLength(1);
      expect(feeOrigs[0]!.stepRoles).toEqual(["impl", "review"]);
      expect(briefFee.requiredOriginals).toHaveLength(2); // fee.ts + review_verdict (NOT 3!)

      const asideFeeRoles = asideFee as unknown as {
        citations: Array<{ kind: string; ref: string; name?: string; roles?: Array<{ stepId: string; role: string }> }>;
      };
      const feeCites = asideFeeRoles.citations.filter((c) => c.name === "fee.ts");
      expect(feeCites).toHaveLength(1);
      expect(feeCites[0]!.roles?.map((r) => r.role)).toEqual(["impl", "review"]);

      const auditFee = (await rt.modules.call("user", "keelbay_audit_projection", { workId: planFee.workId })) as {
        candidates: Array<{
          currentVerdicts: Array<{ conclusionSummary?: string; reviewOutputs?: Array<{ name: string }> }>;
        }>;
      };
      const feeVerdict = auditFee.candidates[0]!.currentVerdicts[0]!;
      expect(feeVerdict.conclusionSummary).toContain("0.0005");
      expect(feeVerdict.reviewOutputs?.map((o) => o.name)).toContain("review_verdict");

      // Blind seat isolation (`ux-check` privacy check): concealed blind seat NEVER leaks conclusionSummary or reviewOutputs!
      const blindPort = rt.modules.service<any>("blind-drafts");
      const blindOpenSpy = vi.spyOn(blindPort, "open").mockImplementation((_w: any, step: any) =>
        step.blindDraftId === "uxd11_blind_a" || step.blindDraftId === "uxd11_blind_b"
          ? {
              digest: "b".repeat(64),
              at: new Date().toISOString(),
              text: "sealed blind draft",
              route: { provider: "codex", model: "gpt-5" },
              jobId: `job_${step.id}`,
            }
          : undefined,
      );
      const blindBindSpy = vi.spyOn(blindPort, "bind").mockImplementation(() => {});
      try {
        const blindPlan = (await rt.modules.call("user", "keelbay_plan_set", {
          roomId: "room_dev",
          title: "Blind conclusion privacy check",
          objective: "Verify blind reviewer conclusionSummary stays concealed from non-owner peer seats.",
          completionPolicy: "owner_acceptance",
          autoDispatch: false,
          steps: [
            { id: "impl", title: "Build", assignee: "s_builder", effect: "local", produces: ["artifact"] },
            {
              id: "rev_a",
              title: "Blind seat A",
              assignee: "s_reviewer",
              effect: "local",
              reviewMode: "blind",
              blindDraftId: "uxd11_blind_a",
              requireInputReview: true,
              dependsOn: ["impl"],
              inputs: [{ stepId: "impl", item: "artifact", review: "quoted" }],
              produces: ["review_a"],
            },
            {
              id: "rev_b",
              title: "Blind seat B",
              assignee: "s_lead",
              effect: "local",
              reviewMode: "blind",
              blindDraftId: "uxd11_blind_b",
              requireInputReview: true,
              dependsOn: ["impl"],
              inputs: [{ stepId: "impl", item: "artifact", review: "quoted" }],
              produces: ["review_b"],
            },
          ],
          idempotencyKey: "uxd11-blind-plan",
        })) as { workId: string; revision: number };
        const bd1 = (await rt.modules.call("user", "keelbay_work_dispatch", {
          workId: blindPlan.workId,
          expectedRevision: blindPlan.revision,
          stepId: "impl",
          idempotencyKey: "uxd11-blind-d1",
        })) as { attemptId: string };
        await rt.modules.call("s_builder", "keelbay_work_submit", {
          workId: blindPlan.workId,
          attemptId: bd1.attemptId,
          items: [{ name: "artifact", text: "candidate payload" }],
          idempotencyKey: "uxd11-blind-s1",
        });
        const bw1 = (await rt.modules.call("user", "keelbay_work_get", { workId: blindPlan.workId })) as any;
        const bArtRef = bw1.steps[0].attempt.items[0].ref;
        const bdA = (await rt.modules.call("user", "keelbay_work_dispatch", {
          workId: blindPlan.workId,
          expectedRevision: bw1.revision,
          stepId: "rev_a",
          idempotencyKey: "uxd11-blind-da",
        })) as { attemptId: string };
        const bw2 = (await rt.modules.call("user", "keelbay_work_get", { workId: blindPlan.workId })) as any;
        await rt.modules.call("user", "keelbay_work_dispatch", {
          workId: blindPlan.workId,
          expectedRevision: bw2.revision,
          stepId: "rev_b",
          idempotencyKey: "uxd11-blind-db",
        });
        await rt.modules.call("s_reviewer", "keelbay_work_open", {
          workId: blindPlan.workId,
          attemptId: bdA.attemptId,
          ref: bArtRef,
          offset: 0,
          format: "text",
        });
        await rt.modules.call("s_reviewer", "keelbay_work_submit", {
          workId: blindPlan.workId,
          attemptId: bdA.attemptId,
          blindDigest: "b".repeat(64),
          consumed: [bArtRef],
          changeRequests: [],
          items: [{ name: "review_a", text: "BLIND_SECRET_CONCLUSION_XYZ999" }],
          idempotencyKey: "uxd11-blind-sa",
        });
        const peerAudit = (await rt.modules.call("s_lead", "keelbay_audit_projection", { workId: blindPlan.workId })) as {
          candidates: Array<{
            currentVerdicts: Array<{ reviewStepId: string; blindRedacted?: boolean; conclusionSummary?: string; reviewOutputs?: unknown[] }>;
          }>;
        };
        const peerSeatA = peerAudit.candidates[0]!.currentVerdicts.find((v) => v.reviewStepId === "rev_a")!;
        expect(peerSeatA.blindRedacted).toBe(true);
        expect(peerSeatA.conclusionSummary).toBeUndefined();
        expect(peerSeatA.reviewOutputs).toBeUndefined();
        expect(JSON.stringify(peerAudit)).not.toContain("BLIND_SECRET_CONCLUSION_XYZ999");
        const ownerAudit = (await rt.modules.call("user", "keelbay_audit_projection", { workId: blindPlan.workId })) as {
          candidates: Array<{
            currentVerdicts: Array<{ reviewStepId: string; conclusionSummary?: string }>;
          }>;
        };
        const ownerSeatA = ownerAudit.candidates[0]!.currentVerdicts.find((v) => v.reviewStepId === "rev_a")!;
        expect(ownerSeatA.conclusionSummary).toContain("BLIND_SECRET_CONCLUSION_XYZ999");
      } finally {
        blindOpenSpy.mockRestore();
        blindBindSpy.mockRestore();
      }

      // (5) QA-R2-REAL-007: GainGate returns structured `judge_not_calibrated` without raw English `Calibration.report().qualified`!
      const uncal = verdictOf([], undefined, false, undefined, undefined, { deterministicOnly: false });
      expect(uncal.verdict).toBe("inconclusive");
      expect(uncal.reasons).toEqual(["judge_not_calibrated"]);
      expect(uncal.reasons.join(" ")).not.toContain("Calibration.report");
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      started.runtime.modules.close();
      started.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }

    expect(realDotKeelbayStat()).toEqual(dotBefore);
  }, 20_000);
});
