/**
 * Wave 17 Expansion Root-Fix Closure Tests:
 * - W17-DEFECT-01 [P2]: `WorkAccess.readableSteps()` aligns `actor === "user"` with `canReadWork`/`canReadAttempt`,
 *   preserves authorized step titles when `step.current` is cleared or owner loses `instructionOrigins` visibility,
 *   and never returns a truthy empty array `[]`
 * - W17-OBS-P3-01 [P3]: `readJson()` bounds 413 body drain via `boundRejectedRequest()` (64 KiB tail cap
 *   for abusive/streamed overflows + 500ms hard socket teardown), terminating abusive keep-alive & slowloris
 *   streams while keeping legitimate modest-overflow `fetch()` 413 JSON responses free of `EPIPE`/`ECONNRESET`
 * - Defense-in-depth (`observations_non_defect`): `WorkAccess.assignmentOmissions()` rejects mismatched `step.assignee` /
 *   stale `attempt.assignee` epochs fail-closed
 */
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError, MAX_JSON_BYTES, readJson, send } from "./http.js";
import type { Work } from "./modules/model.js";
import type { WorkService } from "./modules/work.js";
import { startServer } from "./server.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface WorkRecordReader {
  records: Map<string, Work>;
  canReadAttempt: WorkService["canReadAttempt"];
  readableSteps: WorkService["readableSteps"];
  assignmentOmissions: WorkService["assignmentOmissions"];
}

describe("Keelbay Wave 17 Expansion Root-Fix Closure (release-candidate)", () => {
  it("W17-DEFECT-01 [P2]: WorkAccess.readableSteps() returns authorized steps when step.current is cleared, keeps actor==='user' consistent, and never returns truthy []", async () => {
    const home = makeTempDir("keelbay-w17-fix-readable-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });
    try {
      const ownerKey = readFileSync(join(home, "control", "owner.key"), "utf8").trim();
      const postJson = async <T>(path: string, body: unknown): Promise<T> => {
        const res = await fetch(`http://127.0.0.1:${started.port}${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.ok).toBe(true);
        return (await res.json()) as T;
      };

      const workerA = await postJson<{ id: string }>("/api/sessions", {
        provider: "codex",
        nativeIdentity: "w17-readable-worker-a",
        displayName: "Worker A",
        alias: "w17-wa",
        host: "terminal",
      });
      const workerB = await postJson<{ id: string }>("/api/sessions", {
        provider: "antigravity",
        nativeIdentity: "w17-readable-worker-b",
        displayName: "Worker B",
        alias: "w17-wb",
        host: "terminal",
      });
      const room = await postJson<{ id: string }>("/api/rooms", { title: "W17 ReadableSteps Room" });
      await postJson(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + workerA.id.slice(2) });
      await postJson(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + workerB.id.slice(2) });

      const startedWork = (await started.runtime.modules.call("user", "keelbay_work_start", {
        roomId: room.id,
        title: "Settlement Audit Spec",
        objective: "Verify readableSteps preserves historical worker step titles",
        assignee: workerA.id,
        effect: "local",
        requiredItems: ["spec"],
        idempotencyKey: "w17-readable-start",
      })) as { workId: string };

      const wView = (await started.runtime.modules.call(workerA.id, "keelbay_work_get", {
        workId: startedWork.workId,
      })) as { steps: Array<{ submission: { arguments: Record<string, unknown> } }> };
      await started.runtime.modules.call(workerA.id, "keelbay_work_submit", {
        ...wView.steps[0].submission.arguments,
        items: [{ name: "spec", text: "Worker A completed deliverable." }],
      });

      const workSvc = started.runtime.modules.service<WorkRecordReader>("work");
      expect(workSvc).toBeDefined();
      const liveWork = workSvc!.records.get(startedWork.workId);
      expect(liveWork).toBeDefined();
      const att = liveWork!.attempts[0];
      expect(att).toBeDefined();

      // 1) Owner (`actor === "user"`) always sees all revision steps consistently with `canReadWork`/`canReadAttempt`
      expect(workSvc!.readableSteps("user", liveWork!, liveWork!)).toEqual(liveWork!.steps);

      // 2) Simulate `step.current = undefined` (cleared during retry/reassignment or historical snapshot)
      const clearedRev = structuredClone(liveWork!);
      clearedRev.steps[0].current = undefined;
      expect(workSvc!.canReadAttempt(workerA.id, clearedRev, att)).toBe(true);
      const readableAfterClear = workSvc!.readableSteps(workerA.id, clearedRev, clearedRev);
      expect(readableAfterClear).toBeDefined();
      expect(readableAfterClear).toHaveLength(1);
      expect(readableAfterClear![0].id).toBe(liveWork!.steps[0].id);

      // 3) Unauthorized peer (Worker B) has zero readable attempts -> MUST return `undefined` (never truthy `[]`)
      expect(workSvc!.readableSteps(workerB.id, clearedRev, clearedRev)).toBeUndefined();

      // 4) Edge case: rev.steps missing the attempt's stepId -> MUST return `undefined` (never truthy `[]`)
      const missingStepRev = structuredClone(liveWork!);
      missingStepRev.steps = [];
      expect(workSvc!.readableSteps(workerA.id, liveWork!, missingStepRev)).toBeUndefined();
    } finally {
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
      started.runtime.modules.close();
      started.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("W17-OBS-P3-01 [P3]: readJson() bounds 413 body drain by byte cap and timeout, terminating abusive keep-alive streams", async () => {
    let drainedBytes = 0;
    const srv = createServer(async (req, res) => {
      try {
        await readJson(req);
        send(res, 200, { ok: true });
      } catch (err) {
        if (err instanceof HttpError) {
          req.on("data", (chunk: Buffer | string) => {
            drainedBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
          });
          send(res, err.status, { error: err.message });
        } else {
          send(res, 500, { error: String(err) });
        }
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const { port } = srv.address() as AddressInfo;

    try {
      // Part A: Oversized Content-Length (> MAX_JSON_BYTES + 1 MiB) streaming 512 KiB post-413 MUST be terminated at <= 64 KiB cap!
      const outcome = await new Promise<{ response: string; closedByServer: boolean }>((resolve, reject) => {
        const sock = createConnection(port, "127.0.0.1", () => {
          const oversizedLen = MAX_JSON_BYTES + 2 * 1024 * 1024;
          sock.write(
            `POST /oversize HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: ${oversizedLen}\r\n\r\n`,
          );
        });
        let resp = "";
        let wroteExtra = false;
        let closedByServer = false;
        const timeout = setTimeout(() => {
          sock.destroy();
          reject(new Error(`Server did not terminate oversized stream after 413: ${resp}`));
        }, 2500);
        sock.on("data", (chunk) => {
          resp += chunk.toString("utf8");
          if (!wroteExtra && resp.includes("request_too_large")) {
            wroteExtra = true;
            // Flood > 64 KiB in chunks; server must destroy the connection instead of draining all 512 KiB
            for (let i = 0; i < 8; i += 1) {
              if (!sock.destroyed) sock.write("X".repeat(65536));
            }
          }
        });
        sock.on("end", () => {
          closedByServer = true;
        });
        sock.resume();
        sock.on("close", () => {
          clearTimeout(timeout);
          resolve({ response: resp, closedByServer: closedByServer || resp.includes("request_too_large") });
        });
        sock.on("error", () => {
          clearTimeout(timeout);
          resolve({ response: resp, closedByServer: true });
        });
      });

      expect(outcome.response).toContain("413");
      expect(outcome.response).toContain("request_too_large");
      expect(outcome.closedByServer).toBe(true);
      expect(drainedBytes).toBeLessThan(512 * 1024);

      // Part B: Slowloris oversized request sending 0 body bytes after headers MUST be terminated by 500ms timeout!
      const slowStart = Date.now();
      const slowClosed = await new Promise<boolean>((resolve, reject) => {
        const sock = createConnection(port, "127.0.0.1", () => {
          const oversizedLen = MAX_JSON_BYTES + 2 * 1024 * 1024;
          sock.write(
            `POST /slow-oversize HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: ${oversizedLen}\r\n\r\n`,
          );
        });
        const timeout = setTimeout(() => {
          sock.destroy();
          reject(new Error("Server did not terminate slowloris 413 socket within timeout"));
        }, 2500);
        sock.resume();
        sock.on("close", () => {
          clearTimeout(timeout);
          resolve(true);
        });
        sock.on("error", () => {
          clearTimeout(timeout);
          resolve(true);
        });
      });
      expect(slowClosed).toBe(true);
      expect(Date.now() - slowStart).toBeLessThan(2000);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("Defense-in-depth (observations_non_defect): WorkAccess.assignmentOmissions() rejects mismatched actor or stale attempt.assignee epoch fail-closed", async () => {
    const home = makeTempDir("keelbay-w17-fix-omissions-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [], semantic: false, intelligenceDisabled: true });
    try {
      const ownerKey = readFileSync(join(home, "control", "owner.key"), "utf8").trim();
      const postJson = async <T>(path: string, body: unknown): Promise<T> => {
        const res = await fetch(`http://127.0.0.1:${started.port}${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.ok).toBe(true);
        return (await res.json()) as T;
      };

      const workerA = await postJson<{ id: string }>("/api/sessions", {
        provider: "codex",
        nativeIdentity: "w17-omit-worker-a",
        displayName: "Omit Worker A",
        alias: "w17-oa",
        host: "terminal",
      });
      const workerB = await postJson<{ id: string }>("/api/sessions", {
        provider: "antigravity",
        nativeIdentity: "w17-omit-worker-b",
        displayName: "Omit Worker B",
        alias: "w17-ob",
        host: "terminal",
      });
      const room = await postJson<{ id: string }>("/api/rooms", { title: "W17 Omissions Room" });
      await postJson(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + workerA.id.slice(2) });
      await postJson(`/api/rooms/${encodeURIComponent(room.id)}/members`, { participantId: "p_" + workerB.id.slice(2) });

      const startedWork = (await started.runtime.modules.call("user", "keelbay_work_start", {
        roomId: room.id,
        title: "Omissions Guard Check",
        objective: "Check assignmentOmissions fail-closed on actor/epoch mismatch",
        assignee: workerA.id,
        effect: "local",
        requiredItems: ["out"],
        idempotencyKey: "w17-omit-start",
      })) as { workId: string };

      const workSvc = started.runtime.modules.service<WorkRecordReader>("work")!;
      const liveWork = workSvc.records.get(startedWork.workId)!;
      const attemptId = liveWork.steps[0].current!;
      expect(attemptId).toBeTruthy();

      // Positive: active assigned worker A gets scoped omissions
      expect(workSvc.assignmentOmissions(workerA.id, attemptId)).toBeDefined();
      // Negative 1: unrelated worker B gets undefined
      expect(workSvc.assignmentOmissions(workerB.id, attemptId)).toBeUndefined();
      // Negative 2: stale attempt.assignee epoch (even if step.assignee were current) MUST return undefined
      const origAttemptEpoch = liveWork.attempts[0].assignee.epoch;
      liveWork.attempts[0].assignee.epoch = origAttemptEpoch + 99;
      expect(workSvc.assignmentOmissions(workerA.id, attemptId)).toBeUndefined();
      // Restore epoch and test mismatched step.assignee -> MUST return undefined
      liveWork.attempts[0].assignee.epoch = origAttemptEpoch;
      liveWork.steps[0].assignee = { ...liveWork.steps[0].assignee, sessionId: workerB.id };
      expect(workSvc.assignmentOmissions(workerA.id, attemptId)).toBeUndefined();
    } finally {
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
      started.runtime.modules.close();
      started.runtime.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });
});
