import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "./server.js";
import { ownerKeyPath } from "./identity.js";
import {
  MAX_AUDIT_MARKDOWN_BYTES,
  MAX_AUDIT_MARKDOWN_LINES,
  redactAuditText,
  renderAuditProjectionMarkdown,
  type AuditProjection,
} from "./modules/audit-projection.js";

const tempDirs: string[] = [];
function makeTemp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Audit Export: Read-Only Audit Projection Markdown Snapshot Export (<=220 lines / <=18 KiB, SEC-01=0)", () => {
  it("enforces BOTH <=220 lines AND <=18 KiB UTF-8 bytes with zero U+FFFD or orphan surrogates under extreme CJK/multi-candidate load", () => {
    const hugeCandidates = Array.from({ length: 80 }, (_, idx) => ({
      producerStepId: `step_${idx}`,
      producerStepTitle: `构建步骤_${idx}_包含中文和表情🚀`,
      producerSessionId: `s_prod_${idx}`,
      producerAttemptId: `att_${idx}`,
      candidateDigest: "a".repeat(64),
      items: [{ ref: `output:att_${idx}/deliverable_${idx}.md`, name: `交付物_${idx}_文档.md`, contentHash: "b".repeat(64) }],
      coverage: { totalItems: 1, coveredItems: 0, uncoveredRefs: [`output:att_${idx}/deliverable_${idx}.md`] },
      consensus: "changes_requested" as const,
      currentVerdicts: [
        {
          reviewStepId: `rev_${idx}`,
          reviewStepTitle: `独立审核_${idx}`,
          reviewerSessionId: `s_rev_${idx}`,
          reviewerAlias: `reviewer_${idx}`,
          reviewAttemptId: `rev_att_${idx}`,
          status: "changes_requested" as const,
          scopeCoverage: "full" as const,
          reviewedRefs: [`output:att_${idx}/deliverable_${idx}.md`],
          attestedCandidateDigest: "a".repeat(64),
          stale: false,
          changeRequests: [
            {
              ref: `output:att_${idx}/deliverable_${idx}.md`,
              reason: `需要修复边界条件与中文编码核验_${"测".repeat(90)}`,
            },
          ],
        },
      ],
      historicalVerdicts: [],
      ordinaryConsumers: [],
    }));

    const projection: Omit<AuditProjection, "markdown" | "markdownBytes" | "markdownLines" | "markdownTruncated"> = {
      derivedOnly: true,
      writable: false,
      workId: "work_extreme_cjk",
      roomId: "room_c2",
      revision: 3,
      control: "active",
      state: "awaiting_review",
      policyEpoch: 42,
      observedAt: "2026-12-27T06:50:00.000Z",
      accepted: false,
      nextActor: "user",
      candidates: hugeCandidates,
      traceSummary: {
        roomId: "room_c2",
        workId: "work_extreme_cjk",
        revision: 3,
        traceIds: ["trace_c2_01"],
        workStatus: "dispatched",
        activeReleaseCount: 0,
        withdrawnReleaseCount: 0,
      },
    };

    const md = renderAuditProjectionMarkdown(projection, MAX_AUDIT_MARKDOWN_LINES, MAX_AUDIT_MARKDOWN_BYTES);
    const lines = md.split("\n");
    const bytes = Buffer.byteLength(md, "utf8");
    expect(lines.length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
    expect(bytes).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_BYTES);
    expect(md).toContain("... [truncated:");
    expect(md).not.toContain("\uFFFD");
    // Verify zero orphan UTF-16 surrogates
    for (let i = 0; i < md.length; i += 1) {
      const code = md.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = md.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });

  it("enforces SEC-01=0 by redacting secrets, bare KV tokens, Basic auth, JWTs, AWS keys, ownerKey, cr.ref UUIDs, protocol headers, and internal access refs", () => {
    const fakeUuid = "550e8400-e29b-41d4-a716-446655440000";
    const fakeOwnerKey = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const rawJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const dirty = [
      `[Original message · v1 · msg_module_abc123]`,
      `Work ${fakeUuid} · Fix auth bug`,
      `Bearer ${fakeOwnerKey}`,
      `Authorization: Basic dXNlcjpzZWNyZXRwYXNz`,
      rawJwt,
      `sk-proj-abcdefghijklmnopqrstuvwxyz123456`,
      `ghp_1234567890abcdefghijklmnop`,
      `AKIAIOSFODNN7EXAMPLE ASIA1234567890ABCDEF`,
      `api_key=super_secret_value_999`,
      `token=bare_token_val_12345`,
      `secret:bare_secret_val_67890`,
      `owner_key=${fakeOwnerKey}`,
      `private_key=priv_key_val_abc123`,
      `client_secret=client_sec_val_def456`,
      `refresh_token=ref_tok_val_ghi789`,
      `session_token=sess_tok_val_jkl012`,
      `grant:${fakeUuid}`,
      `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`,
      `保留正常业务结论 Work order #12`,
    ].join(" ");
    const clean = redactAuditText(dirty, 800);
    for (const forbidden of [
      "[Original message",
      "msg_module_abc123",
      fakeUuid,
      fakeOwnerKey,
      "dXNlcjpzZWNyZXRwYXNz",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "sk-proj-",
      "ghp_1234567890",
      "AKIAIOSFODNN7EXAMPLE",
      "ASIA1234567890ABCDEF",
      "super_secret_value_999",
      "bare_token_val_12345",
      "bare_secret_val_67890",
      "priv_key_val_abc123",
      "client_sec_val_def456",
      "ref_tok_val_ghi789",
      "sess_tok_val_jkl012",
      "MIIEowIBAAKCAQEA",
    ]) {
      expect(clean).not.toContain(forbidden);
    }
    expect(clean).toContain("[REDACTED]");
    expect(clean).toContain("保留正常业务结论 Work order #12");

    // MCA-PG-C2V2-01 + ARCH-PG-C2V3-01 / MCA-PG-C2V3-01 / AQR-PC2V3-01:
    // preserve ALL ordinary English prose containing "Basic ..." (punctuation, hyphens, PascalCase, slash phrases)
    // while still redacting RFC 7617 Basic Base64 credentials (incl. trailing punctuation preservation),
    // synthetic alphanumeric/padded tokens, and unconditional Authorization: Basic headers!
    expect(redactAuditText("Basic validation failed on Rule 3", 200)).toBe("Basic validation failed on Rule 3");
    expect(redactAuditText("Basic Requirements review passed", 200)).toBe("Basic Requirements review passed");
    expect(redactAuditText("Please run Basic validation.", 200)).toBe("Please run Basic validation.");
    expect(redactAuditText("Basic multi-host review passed.", 200)).toBe("Basic multi-host review passed.");
    expect(redactAuditText("Basic checks-only", 200)).toBe("Basic checks-only");
    expect(redactAuditText("Basic TypeScript check passed.", 200)).toBe("Basic TypeScript check passed.");
    expect(redactAuditText("Basic JavaScript/TypeScript check", 200)).toBe("Basic JavaScript/TypeScript check");
    expect(redactAuditText("Basic read/write check", 200)).toBe("Basic read/write check");
    expect(redactAuditText("Basic dXNlcjpwYXNz", 200)).toBe("Basic [REDACTED]");
    expect(redactAuditText("Basic dXNlcjpwYXNz.", 200)).toBe("Basic [REDACTED].");
    expect(redactAuditText("Basic c2VjcmV0OnBhc3M=", 200)).toBe("Basic [REDACTED]");
    expect(redactAuditText("Basic dXNlcjphP2I/", 200)).toBe("Basic [REDACTED]");
    expect(redactAuditText("Basic abc123456789", 200)).toBe("Basic [REDACTED]");
    expect(redactAuditText("Basic YWJjZGVmZ2g=", 200)).toBe("Basic [REDACTED]");
    expect(redactAuditText("Authorization: Basic validation", 200)).toBe("Authorization: Basic [REDACTED]");

    // Verify Markdown rendering scrubs `cr.ref` attempt UUIDs and secret-like names
    const attUuid = "123e4567-e89b-12d3-a456-426614174000";
    const proj: Omit<AuditProjection, "markdown" | "markdownBytes" | "markdownLines" | "markdownTruncated"> = {
      derivedOnly: true,
      writable: false,
      workId: "work_sec01_cr",
      roomId: "room_c2",
      revision: 1,
      control: "active",
      state: "awaiting_review",
      policyEpoch: 1,
      observedAt: "2026-12-27T07:40:00.000Z",
      accepted: false,
      nextActor: "user",
      candidates: [
        {
          producerStepId: "impl",
          producerStepTitle: "Impl",
          producerSessionId: "s_w",
          producerAttemptId: "att_1",
          candidateDigest: "c".repeat(64),
          items: [{ ref: `output:${attUuid}/spec`, name: "spec", contentHash: "d".repeat(64) }],
          coverage: { totalItems: 1, coveredItems: 1, uncoveredRefs: [] },
          consensus: "changes_requested",
          currentVerdicts: [
            {
              reviewStepId: "rev",
              reviewStepTitle: "Rev",
              reviewerSessionId: "s_r",
              reviewerAlias: "rev",
              reviewAttemptId: "rev_1",
              status: "changes_requested",
              scopeCoverage: "full",
              reviewedRefs: [`output:${attUuid}/spec`],
              attestedCandidateDigest: "c".repeat(64),
              stale: false,
              changeRequests: [
                {
                  ref: `output:${attUuid}/spec_token=secret_leak_9999`,
                  reason: `Bad owner_key=${fakeOwnerKey}`,
                },
              ],
            },
          ],
          historicalVerdicts: [],
          ordinaryConsumers: [],
        },
      ],
    };
    const md = renderAuditProjectionMarkdown(proj);
    expect(md).not.toContain(attUuid);
    expect(md).not.toContain("secret_leak_9999");
    expect(md).not.toContain(fakeOwnerKey);
    expect(md).toContain("changeRequest `item:spec_token=[REDACTED]`");
  });

  it("exports authoritative Work + Acceptance + Release + TraceGraph Markdown via GET /api/works/:id/audit-markdown with read-only headers and cross-room release privacy", async () => {
    const home = makeTemp("keelbay-c2-audit-md-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const rt = started.runtime;
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
    try {
      for (const [id, alias, provider] of [
        ["s_worker", "worker", "codex"],
        ["s_rev", "reviewer", "antigravity"],
        ["s_ext_target", "target_member", "claude"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider,
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }
      rt.bus.createRoom({ id: "room_src", title: "Source Room", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_rel_target", title: "Release Target Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_worker" });
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_rev" });
      await rt.bus.joinRoom({ conversationId: "room_rel_target", participantId: "p_s_ext_target" });

      const plan = await call("user", "keelbay_plan_set", {
        roomId: "room_src",
        objective: "Ship C2 audit snapshot export",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "Implement", assignee: "s_worker", effect: "local", produces: ["spec"] },
          {
            id: "audit",
            title: "Audit",
            assignee: "s_rev",
            effect: "local",
            requireInputReview: true,
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "spec", review: "quoted" }],
            produces: ["verdict"],
          },
        ],
        idempotencyKey: "c2_md_plan_1",
      });
      await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: 1,
        stepId: "impl",
        idempotencyKey: "c2_md_d_impl",
      });
      const wImpl = await call("s_worker", "keelbay_work_get", { workId: plan.workId });
      const implAtt = wImpl.steps.find((s: any) => s.id === "impl").current;
      await call("s_worker", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: implAtt,
        consumed: [],
        items: [{ name: "spec", text: "Settlement fee rate is 0.05% on sell orders." }],
        idempotencyKey: "c2_md_sub_impl",
      });
      const wAfterImpl = await call("user", "keelbay_work_get", { workId: plan.workId });
      const outItem = wAfterImpl.steps.find((s: any) => s.id === "impl").attempt.items[0];
      await call("user", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: wAfterImpl.revision,
        stepId: "audit",
        idempotencyKey: "c2_md_d_audit",
      });
      const wAudit = await call("s_rev", "keelbay_work_get", { workId: plan.workId });
      const auditAtt = wAudit.steps.find((s: any) => s.id === "audit").current;
      await call("s_rev", "keelbay_work_open", { workId: plan.workId, attemptId: auditAtt, ref: outItem.ref });
      await call("s_rev", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: auditAtt,
        consumed: [outItem.ref],
        attestations: [{ ref: outItem.ref, contentHash: outItem.contentHash, verdict: "confirmed", note: "Verified exact fee rate" }],
        items: [{ name: "verdict", text: "PASS" }],
        idempotencyKey: "c2_md_sub_audit",
      });
      // Owner opens required output + accepts + releases to `room_rel_target`
      await call("user", "keelbay_work_open", { workId: plan.workId, attemptId: implAtt, ref: outItem.ref });
      const wReady = await call("user", "keelbay_work_get", { workId: plan.workId });
      const verdictItem = wReady.steps.find((s: any) => s.id === "audit").attempt.items[0];
      await call("user", "keelbay_work_open", { workId: plan.workId, attemptId: auditAtt, ref: verdictItem.ref });
      const acc = await call("user", "keelbay_work_accept", {
        workId: plan.workId,
        expectedRevision: wReady.revision,
        selection: wReady.selection,
        note: "All checks verified",
      });
      const acceptanceId = acc.accepted?.id ?? acc.acceptanceId ?? acc.id;
      await call("user", "keelbay_work_get", { workId: plan.workId });
      const relPrev = await call("user", "keelbay_work_publish_preview", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_rel_target",
        readers: ["s_ext_target"],
      });
      await call("user", "keelbay_work_publish", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_rel_target",
        readers: ["s_ext_target"],
        preview: relPrev.preview,
        idempotencyKey: "c2_md_rel_1",
      });

      // Owner HTTP GET /api/works/:id/audit-markdown?download=1 returns bounded Markdown with Work+Acceptance+Release+TraceGraph!
      const res = await fetch(`http://127.0.0.1:${started.port}/api/works/${encodeURIComponent(plan.workId)}/audit-markdown?download=1`, {
        headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/markdown");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-keelbay-derived-only")).toBe("true");
      expect(res.headers.get("content-disposition")).toContain("attachment;");
      const md = await res.text();
      expect(md.split("\n").length).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_LINES);
      expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(MAX_AUDIT_MARKDOWN_BYTES);
      expect(md).toContain("SEC-01=0");
      expect(md).toContain("**accepted**: `true`");
      expect(md).toContain("**traceGraph**: status=`accepted`");
      expect(md).toContain("releases=1 active / 0 withdrawn");
      expect(md).toContain("room_rel_target");
      expect(md).toContain("consensus: `passed`");

      // Strictly read-only: POST to /api/works/:id/audit-markdown MUST fail!
      const postRes = await fetch(`http://127.0.0.1:${started.port}/api/works/${encodeURIComponent(plan.workId)}/audit-markdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect([404, 405]).toContain(postRes.status);

      // Cross-room release privacy: `s_worker` (NOT in `room_rel_target`) MUST NOT see `room_rel_target` release
      // in EITHER `keelbay_audit_projection` OR `keelbay_trace_resolve`!
      const workerProj = await call("s_worker", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(workerProj.releases).toBeUndefined();
      expect(workerProj.markdown).not.toContain("room_rel_target");
      expect(workerProj.traceSummary.activeReleaseCount).toBe(0);
      const workerTrace = await call("s_worker", "keelbay_trace_resolve", { workId: plan.workId });
      expect(workerTrace.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("enforces single-source release authorization across AuditProjectionService and TraceGraphService (delegated owner, same-room non-reader, stale-epoch rejoin, withdrawn privacy)", async () => {
    const home = makeTemp("keelbay-c2-rel-auth-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const rt = started.runtime;
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
    try {
      for (const [id, alias, provider] of [
        ["s_lead", "lead", "codex"],
        ["s_worker", "worker", "claude"],
        ["s_reader", "reader", "antigravity"],
        ["s_nonreader", "nonreader", "codex"],
      ] as const) {
        rt.bus.registerSession({
          session: {
            id,
            provider,
            harness: "cli",
            host: "terminal",
            nativeIdentity: `nat_${id}`,
            displayName: alias,
            alias,
            communicationEnabled: true,
          },
          participantId: `p_${id}`,
        });
      }
      rt.bus.createRoom({ id: "room_src", title: "Source Room", createdBy: "user", wakeMode: "swarm" });
      rt.bus.createRoom({ id: "room_secret", title: "Secret Release Room", createdBy: "user", wakeMode: "swarm" });
      // `s_lead` is delegated work owner in `room_src` (NOT in `room_secret`).
      // `s_worker`, `s_reader`, and `s_nonreader` are in `room_src` (so they can read the work) AND `s_reader` + `s_nonreader` are in `room_secret`.
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_lead" });
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_worker" });
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_reader" });
      await rt.bus.joinRoom({ conversationId: "room_src", participantId: "p_s_nonreader" });
      await rt.bus.joinRoom({ conversationId: "room_secret", participantId: "p_s_reader" });
      await rt.bus.joinRoom({ conversationId: "room_secret", participantId: "p_s_nonreader" });

      // Grant `s_lead` delegation + accept rights in `room_src` so `s_lead` owns the work (non-"user" delegated owner)
      await rt.bus.updateRoomPolicy({ conversationId: "room_src", maxConcurrent: 4, maxAutoRounds: 8 });
      const accessView = rt.modules.roomAccessView("room_src");
      rt.modules.authorize({
        roomId: "room_src",
        expectedRevision: accessView.revision,
        sessionId: "s_lead",
        delegate: true,
        auto: false,
        accept: true,
      });

      const plan = await call("s_lead", "keelbay_plan_set", {
        roomId: "room_src",
        objective: "Delegated work with secret cross-room release",
        autoDispatch: false,
        steps: [
          { id: "impl", title: "Produce draft", assignee: "s_worker", effect: "local", produces: ["spec"] },
          {
            id: "rev_a",
            title: "Read by reader",
            assignee: "s_reader",
            effect: "local",
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "spec" }],
            produces: ["note_a"],
          },
          {
            id: "rev_b",
            title: "Read by nonreader",
            assignee: "s_nonreader",
            effect: "local",
            dependsOn: ["impl"],
            inputs: [{ stepId: "impl", item: "spec" }],
            produces: ["note_b"],
          },
        ],
        idempotencyKey: "rel_auth_plan",
      });
      await call("s_lead", "keelbay_work_dispatch", {
        workId: plan.workId,
        expectedRevision: 1,
        stepId: "impl",
        idempotencyKey: "rel_auth_d_impl",
      });
      const wImpl = await call("s_worker", "keelbay_work_get", { workId: plan.workId });
      const implAtt = wImpl.steps.find((s: any) => s.id === "impl").current;
      await call("s_worker", "keelbay_work_submit", {
        workId: plan.workId,
        attemptId: implAtt,
        consumed: [],
        items: [{ name: "spec", text: "Accepted output text for secret room release." }],
        idempotencyKey: "rel_auth_sub_impl",
      });

      const wAfterImpl = await call("s_lead", "keelbay_work_get", { workId: plan.workId });
      const outItem = wAfterImpl.steps.find((s: any) => s.id === "impl").attempt.items[0];
      for (const [sid, actor, k] of [
        ["rev_a", "s_reader", "a"],
        ["rev_b", "s_nonreader", "b"],
      ] as const) {
        const wCur = await call("s_lead", "keelbay_work_get", { workId: plan.workId });
        await call("s_lead", "keelbay_work_dispatch", {
          workId: plan.workId,
          expectedRevision: wCur.revision,
          stepId: sid,
          idempotencyKey: `rel_auth_d_${k}`,
        });
        const wSeat = await call(actor, "keelbay_work_get", { workId: plan.workId });
        const seatAtt = wSeat.steps.find((s: any) => s.id === sid).current;
        await call(actor, "keelbay_work_submit", {
          workId: plan.workId,
          attemptId: seatAtt,
          consumed: [outItem.ref],
          items: [{ name: `note_${k}`, text: `Reviewed by ${actor}` }],
          idempotencyKey: `rel_auth_sub_${k}`,
        });
      }

      // Delegated owner (`s_lead`) accepts the work, and system owner (`"user"`) publishes `spec` to `room_secret` ONLY for `s_reader` (NOT `s_nonreader`, NOT `s_lead`, NOT `s_worker`).
      const wReady = await call("s_lead", "keelbay_work_get", { workId: plan.workId });
      const acc = await call("s_lead", "keelbay_work_accept", {
        workId: plan.workId,
        expectedRevision: wReady.revision,
        attemptIds: wReady.steps.map((s: any) => s.current),
        idempotencyKey: "rel_auth_acc_1",
        note: "Accepted by delegated lead",
      });
      const acceptanceId = acc.accepted?.id ?? acc.acceptanceId ?? acc.id;
      await call("user", "keelbay_work_get", { workId: plan.workId });
      const relPrev = await call("user", "keelbay_work_publish_preview", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
      });
      const published = await call("user", "keelbay_work_publish", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
        preview: relPrev.preview,
        idempotencyKey: "rel_auth_pub_1",
      });
      const releaseId: string = published.releaseId;

      // 0) Positive control: owner ("user") sees release in both AuditProjection & TraceGraph;
      //    authorized live `s_reader` sees the release in AuditProjection (and if `note_a` from its own step `rev_a`
      //    is released to `s_reader`, `s_reader` sees `kind === "release"` in TraceGraph until stale-epoch rejoin!).
      const ownerProj = await call("user", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(ownerProj.releases).toHaveLength(1);
      expect(ownerProj.releases[0].releaseId).toBe(releaseId);
      const ownerTrace = await call("user", "keelbay_trace_resolve", { workId: plan.workId });
      expect(ownerTrace.items.some((it: any) => it.kind === "release" && it.releaseId === releaseId)).toBe(true);
      const readerProjBefore = await call("s_reader", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(readerProjBefore.releases).toHaveLength(1);
      expect(readerProjBefore.releases[0].releaseId).toBe(releaseId);

      // Also publish `rev_a`'s `note_a` to `s_reader` so `s_reader` has a live `kind="release"` node in TraceGraph
      // that MUST vanish immediately on leave+rejoin (stale epoch)!
      const revAItem = wReady.steps.find((s: any) => s.id === "rev_a").attempt.items[0];
      const relNotePrev = await call("user", "keelbay_work_publish_preview", {
        workId: plan.workId,
        acceptanceId,
        ref: revAItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
      });
      const publishedNote = await call("user", "keelbay_work_publish", {
        workId: plan.workId,
        acceptanceId,
        ref: revAItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
        preview: relNotePrev.preview,
        idempotencyKey: "rel_auth_pub_note_a",
      });
      const readerTraceBefore = await call("s_reader", "keelbay_trace_resolve", { workId: plan.workId });
      expect(readerTraceBefore.items.some((it: any) => it.kind === "release" && it.releaseId === publishedNote.releaseId)).toBe(true);

      // 1) Delegated work owner (`s_lead`, NOT "user" and NOT in `room_secret`) MUST NOT see the release in AuditProjection OR TraceGraph!
      const leadProj = await call("s_lead", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(leadProj.releases).toBeUndefined();
      expect(leadProj.traceSummary.activeReleaseCount).toBe(0);
      expect(leadProj.markdown).not.toContain("room_secret");
      expect(leadProj.markdown).not.toContain(releaseId.slice(0, 12));
      const leadTrace = await call("s_lead", "keelbay_trace_resolve", { workId: plan.workId });
      expect(leadTrace.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);

      // 2) Same-room non-reader (`s_nonreader`, IS in `room_secret` but NOT in `r.readers`) MUST NOT see the release in AuditProjection OR TraceGraph!
      const nonReaderProj = await call("s_nonreader", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(nonReaderProj.releases).toBeUndefined();
      expect(nonReaderProj.traceSummary.activeReleaseCount).toBe(0);
      expect(nonReaderProj.markdown).not.toContain("room_secret");
      expect(nonReaderProj.markdown).not.toContain(releaseId.slice(0, 12));
      const nonReaderTrace = await call("s_nonreader", "keelbay_trace_resolve", { workId: plan.workId });
      expect(nonReaderTrace.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);

      // 3) Cross-room worker (`s_worker`, NOT in `room_secret`) MUST NOT see `kind="release"` or `releaseId` in TraceGraph!
      const workerTrace = await call("s_worker", "keelbay_trace_resolve", { workId: plan.workId });
      expect(workerTrace.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);

      // 4) Stale-epoch leave+rejoin: `s_reader` leaves and rejoins `room_secret` (new membershipEpoch -> `allows` returns false)
      //    MUST immediately lose visibility in BOTH AuditProjection and TraceGraph!
      await rt.bus.leaveRoom({ conversationId: "room_secret", participantId: "p_s_reader" });
      await rt.bus.joinRoom({ conversationId: "room_secret", participantId: "p_s_reader" });
      const readerProjStale = await call("s_reader", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(readerProjStale.releases).toBeUndefined();
      expect(readerProjStale.traceSummary.activeReleaseCount).toBe(0);
      expect(readerProjStale.markdown).not.toContain(releaseId.slice(0, 12));
      const readerTraceStale = await call("s_reader", "keelbay_trace_resolve", { workId: plan.workId });
      expect(readerTraceStale.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);

      // 5) Withdrawn release privacy: publish a second release to `s_reader`, then withdraw it.
      //    Owner STILL sees withdrawn metadata; non-owner (`s_reader`, `s_nonreader`, `s_lead`) MUST NOT!
      const relPrev2 = await call("user", "keelbay_work_publish_preview", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
      });
      const published2 = await call("user", "keelbay_work_publish", {
        workId: plan.workId,
        acceptanceId,
        ref: outItem.ref,
        roomId: "room_secret",
        readers: ["s_reader"],
        preview: relPrev2.preview,
        idempotencyKey: "rel_auth_pub_2",
      });
      const rel2Id: string = published2.releaseId;
      // Visible while active
      expect((await call("s_reader", "keelbay_audit_projection", { workId: plan.workId, format: "json" })).releases).toHaveLength(1);
      // Withdraw it
      await call("user", "keelbay_work_withdraw", { releaseId: rel2Id });
      const ownerAfterWithdraw = await call("user", "keelbay_audit_projection", { workId: plan.workId, format: "both" });
      expect(ownerAfterWithdraw.traceSummary.withdrawnReleaseCount).toBe(1);
      expect(ownerAfterWithdraw.releases.some((r: any) => r.releaseId === rel2Id && r.status === "withdrawn")).toBe(true);
      for (const actor of ["s_reader", "s_nonreader", "s_lead"] as const) {
        const p = await call(actor, "keelbay_audit_projection", { workId: plan.workId, format: "both" });
        expect(p.releases).toBeUndefined();
        expect(p.traceSummary.withdrawnReleaseCount).toBe(0);
        expect(p.markdown).not.toContain(rel2Id.slice(0, 12));
        const tr = await call(actor, "keelbay_trace_resolve", { workId: plan.workId });
        expect(tr.items.some((it: any) => it.kind === "release" || Boolean(it.releaseId))).toBe(false);
      }
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });

  it("CODEX-UX-C151-C156: omits redundant (rev 1) / -rev1.md on initial revision and displays explicit round when revision > 1", async () => {
    const home = makeTemp("keelbay-c151-rev-");
    const prevHome = process.env.KEELBAY_HOME;
    process.env.KEELBAY_HOME = home;
    const started = await startServer(0, { seedDemo: false, native: () => [] });
    const rt = started.runtime;
    const ownerKey = readFileSync(ownerKeyPath(home), "utf8").trim();
    const call = async (actor: string, tool: string, args: unknown): Promise<any> => rt.modules.call(actor, tool, args);
    try {
      rt.bus.registerSession({
        session: {
          id: "s_worker",
          provider: "codex",
          harness: "cli",
          host: "terminal",
          nativeIdentity: "nat_c151_worker",
          displayName: "worker",
          alias: "worker",
          communicationEnabled: true,
        },
        participantId: "p_s_worker",
      });
      rt.bus.createRoom({ id: "room_export", title: "Export Room", createdBy: "user", wakeMode: "swarm" });
      await rt.bus.joinRoom({ conversationId: "room_export", participantId: "p_s_worker" });

      const plan = await call("user", "keelbay_plan_set", {
        roomId: "room_export",
        objective: "Check first-draft rev 1 omission vs rev 2 round display",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [{ id: "build", title: "Draft output", assignee: "s_worker", effect: "local", produces: ["note"] }],
        idempotencyKey: "c151_plan_1",
      });
      const resRev1 = await fetch(
        `http://127.0.0.1:${started.port}/api/works/${encodeURIComponent(plan.workId)}/audit-markdown?download=1`,
        { headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` } },
      );
      expect(resRev1.status).toBe(200);
      const disp1 = resRev1.headers.get("content-disposition") ?? "";
      expect(disp1).toContain(`audit-${plan.workId}.md`);
      expect(disp1).not.toContain("-rev1.md");
      const md1 = await resRev1.text();
      expect(md1.split("\n")[0]).toBe(`# Audit Projection · ${plan.workId}`);
      expect(md1.split("\n")[0]).not.toContain("(rev 1)");

      // Revise planned work -> revision becomes 2 -> heading & download filename MUST show (rev 2) / -rev2.md!
      await call("user", "keelbay_plan_set", {
        roomId: "room_export",
        workId: plan.workId,
        expectedRevision: 1,
        objective: "Updated objective for rev 2 check",
        completionPolicy: "owner_acceptance",
        autoDispatch: false,
        steps: [{ id: "build", title: "Draft output v2", assignee: "s_worker", effect: "local", produces: ["note"] }],
        idempotencyKey: "c151_rev_2",
      });
      const resRev2 = await fetch(
        `http://127.0.0.1:${started.port}/api/works/${encodeURIComponent(plan.workId)}/audit-markdown?download=1`,
        { headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${started.port}` } },
      );
      expect(resRev2.status).toBe(200);
      const disp2 = resRev2.headers.get("content-disposition") ?? "";
      expect(disp2).toContain(`audit-${plan.workId}-rev2.md`);
      const md2 = await resRev2.text();
      expect(md2.split("\n")[0]).toBe(`# Audit Projection · ${plan.workId} (rev 2)`);
    } finally {
      started.server.closeAllConnections();
      await new Promise((r) => started.server.close(r));
      rt.modules.close();
      rt.store.close();
      if (prevHome === undefined) delete process.env.KEELBAY_HOME;
      else process.env.KEELBAY_HOME = prevHome;
    }
  });
});
