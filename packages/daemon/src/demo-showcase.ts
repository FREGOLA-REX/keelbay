/**
 * Self-contained interactive Keelbay showcase seeder for `npm run demo` / `keelbay demo`.
 * Seeds an isolated demo Git repository, dual managed Git worktrees with real multi-file diffs,
 * a 3-host studio (Codex, Claude Code, Antigravity), exact-version blind review attestations,
 * grounded Ask Aside sources, governed adopted Memories, and verified Individual + Team RSI
 * proposals with working Adopt / Reject / Withdraw controls.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonRuntime } from "./runtime.js";

export interface DemoSeedSummary {
  roomCheckout: string;
  roomRelease: string;
  workIdPrimary: string;
  workIdSecondary: string;
  implAttemptId: string;
  repoRoot: string;
  worktreesRoot: string;
}

export async function seedInteractiveDemo(
  runtime: DaemonRuntime,
  options: { demoDir: string; baseUrl: string; ownerKey: string; port: number },
): Promise<DemoSeedSummary> {
  const { demoDir, baseUrl, ownerKey, port } = options;
  const repoRoot = join(demoDir, "demo-repo");
  const worktreesRoot = join(demoDir, "demo-worktrees");
  const roomCheckout = "room_checkout";
  const roomRelease = "room_release";

  // Idempotent: if already seeded in this demo home, return existing IDs cleanly.
  if (runtime.bus.conversations.has(roomCheckout)) {
    const works = (await runtime.modules.call("user", "keelbay_work_list", { roomId: roomCheckout })) as any;
    const worksRel = (await runtime.modules.call("user", "keelbay_work_list", { roomId: roomRelease })) as any;
    const workIdPrimary = works?.works?.[0]?.workId ?? "";
    const workIdSecondary = worksRel?.works?.[0]?.workId ?? "";
    const detail = workIdPrimary
      ? ((await runtime.modules.call("user", "keelbay_work_get", { workId: workIdPrimary })) as any)
      : null;
    const implAttemptId = detail?.steps?.find((s: any) => s.id === "impl")?.current ?? "";
    return { roomCheckout, roomRelease, workIdPrimary, workIdSecondary, implAttemptId, repoRoot, worktreesRoot };
  }

  mkdirSync(join(repoRoot, "src"), { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Keelbay Demo",
    GIT_AUTHOR_EMAIL: "demo@keelbay.dev",
    GIT_COMMITTER_NAME: "Keelbay Demo",
    GIT_COMMITTER_EMAIL: "demo@keelbay.dev",
  };

  if (!existsSync(join(repoRoot, ".git"))) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot, env: gitEnv });
    writeFileSync(
      join(repoRoot, "src/settlement.ts"),
      `export interface SettlementInput {
  side: "buy" | "sell";
  price: number;
  quantity: number;
}

export function calculateSettlementFee({ side, price, quantity }: SettlementInput) {
  const notional = Math.round(price * quantity * 100) / 100;
  const commission = Math.max(5, Math.round(notional * 0.00025 * 100) / 100);
  // Deprecated pre-2023 stamp duty rate
  const stampDuty = side === "sell" ? Math.round(notional * 0.001 * 100) / 100 : 0;
  const totalFee = Math.round((commission + stampDuty) * 100) / 100;
  return { notional, commission, stampDuty, totalFee };
}
`,
      "utf8",
    );
    writeFileSync(
      join(repoRoot, "src/redaction.ts"),
      `const KV_SECRET_RE = /(api_key|password|client_secret)\\s*[:=]\\s*([A-Za-z0-9_.-]{8,})/gi;

export function scrubAuditSnippet(text: string): string {
  return text.replace(KV_SECRET_RE, "$1=[REDACTED]");
}
`,
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repoRoot, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "initial checkout settlement baseline"], { cwd: repoRoot, env: gitEnv });
  }
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

  const ownerHeaders = {
    Authorization: `Bearer ${ownerKey}`,
    Host: `127.0.0.1:${port}`,
    "Content-Type": "application/json",
  };
  const call = (actor: string, tool: string, args: Record<string, unknown>) =>
    runtime.modules.call(actor, tool, args) as Promise<any>;

  // 1. Register 3 multi-host sessions (Codex, Claude Code, Antigravity)
  runtime.bus.registerSession({
    session: {
      id: "s_codex",
      provider: "Codex",
      harness: "cli",
      host: "Terminal",
      nativeIdentity: "demo_codex_author",
      displayName: "Codex Author",
      alias: "codex",
      communicationEnabled: true,
    },
    participantId: "p_codex",
  });
  runtime.bus.registerSession({
    session: {
      id: "s_claude",
      provider: "Claude",
      harness: "cli",
      host: "Terminal",
      nativeIdentity: "demo_claude_reviewer",
      displayName: "Claude Reviewer",
      alias: "claude",
      communicationEnabled: true,
    },
    participantId: "p_claude",
  });
  runtime.bus.registerSession({
    session: {
      id: "s_agy",
      provider: "Antigravity",
      harness: "acp",
      host: "Local",
      nativeIdentity: "demo_agy_verifier",
      displayName: "Antigravity Verifier",
      alias: "verifier",
      communicationEnabled: true,
    },
    participantId: "p_agy",
  });

  runtime.bus.createRoom({
    id: roomCheckout,
    title: "Checkout API",
    createdBy: "user",
    wakeMode: "coordinator",
    coordinatorParticipantId: "p_codex",
  });
  await runtime.bus.joinRoom({ conversationId: roomCheckout, participantId: "p_codex" });
  await runtime.bus.joinRoom({ conversationId: roomCheckout, participantId: "p_claude" });
  await runtime.bus.joinRoom({ conversationId: roomCheckout, participantId: "p_agy" });

  runtime.bus.createRoom({ id: roomRelease, title: "Release Audit", createdBy: "user", wakeMode: "swarm" });
  await runtime.bus.joinRoom({ conversationId: roomRelease, participantId: "p_codex" });
  await runtime.bus.joinRoom({ conversationId: roomRelease, participantId: "p_claude" });
  await runtime.bus.joinRoom({ conversationId: roomRelease, participantId: "p_agy" });
  runtime.persist();

  const proj = await call("user", "keelbay_project_set", {
    title: "Payments Core",
    sources: [roomCheckout, roomRelease],
  });

  // 2. Seed routed room messages (explicit mentions so every message has real deliveries, zero "Logged, nobody woken")
  const snap0 = (await (
    await fetch(`${baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` },
    })
  ).json()) as any;
  const msg1Res = await fetch(`${baseUrl}/api/conversations/${roomCheckout}/send`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      text: "@codex Update settlement stamp duty to the statutory 0.05% rate on sell orders, add the 0.001% transfer fee, and harden audit redaction for quoted credentials. @claude run an independent blind review on the exact diff.",
      mentionParticipantIds: ["p_codex", "p_claude"],
      expectedAudience: snap0.roomAudiences[roomCheckout].revision,
      idempotencyKey: "demo-msg-1",
    }),
  });
  const msg1 = (await msg1Res.json()) as any;

  // 3. Governed Memory + Verified Individual & Team RSI Proposals (Adopt / Reject / Withdraw)
  const hits = await call("user", "keelbay_search", { roomId: roomCheckout, query: "stamp duty", limit: 5 });
  const hit = hits.matches.find((m: any) => m.messageId === msg1.message.id);
  const grantFor = async (recipient: string, objective: string, keySuffix: string) => {
    const sel = {
      refs: [hit.ref],
      source: roomCheckout,
      recipient,
      allowLearning: true,
      projectId: proj.id,
      objective,
    };
    const prev = await call("user", "keelbay_context_preview", sel);
    return call("user", "keelbay_context_grant", {
      selection: sel,
      preview: prev.preview,
      idempotencyKey: `demo-grant-${keySuffix}`,
    });
  };
  const grantCodex = await grantFor("s_codex", "Statutory settlement & redaction standards", "codex");
  const grantClaude = await grantFor("s_claude", "Independent blind review boundary standards", "claude");

  const mem1 = await call("user", "keelbay_memory_propose", {
    topic: "Statutory settlement fee formula (sell orders)",
    kind: "decision",
    scope: { kind: "project", id: proj.id },
    grants: [grantCodex.id],
    content: "Sell orders apply 0.05% stamp duty (0.0005) plus 0.001% transfer fee on both sides; minimum commission is 5.00.",
  });
  await call("user", "keelbay_asset_decide", {
    assetId: mem1.assetId,
    expectedRevision: mem1.revision,
    version: mem1.id,
    hash: mem1.hash,
    action: "adopt",
    reason: "Statutory settlement baseline",
  });

  const mem2 = await call("user", "keelbay_memory_propose", {
    topic: "Audit export redaction invariant",
    kind: "pitfall",
    scope: { kind: "project", id: proj.id },
    grants: [grantCodex.id],
    content: "Always redact double-, single-, and backtick-quoted credential values in exported audit snapshots while preserving ordinary prose.",
  });
  await call("user", "keelbay_asset_decide", {
    assetId: mem2.assetId,
    expectedRevision: mem2.revision,
    version: mem2.id,
    hash: mem2.hash,
    action: "adopt",
    reason: "Zero-leak audit boundary",
  });

  // Individual RSI #1 (Adopted Current Playbook -> shows Withdraw / Undo / Dispute controls!)
  const indAdopted = await call("user", "keelbay_individual_propose", {
    topic: "Pre-submit settlement & rounding check",
    scope: { kind: "project", id: proj.id },
    grants: [grantCodex.id],
    method: {
      kind: "playbook",
      instructions: "Validate sell-only 0.05% stamp duty, 0.001% transfer fee, minimum 5.00 commission floor, and reject non-positive price or quantity before work submission.",
      applies: "Settlement and fee calculation changes",
      excludes: "Read-only documentation edits",
      rules: [
        {
          id: "r_stamp_duty",
          principle: "Sell orders apply 0.05% stamp duty; buy orders must be 0.00",
          except: "Exempt instruments flagged explicitly in schema",
          verify: "Assert sell 100,000 => stampDuty 50.00 and buy 100,000 => stampDuty 0.00",
          stop: "Stop and report discrepancy if statutory rate table conflicts",
        },
        {
          id: "r_round_guard",
          principle: "Reject NaN, Infinity, or non-positive order inputs before rounding",
          except: "None",
          verify: "Unit test throws RangeError('invalid_order_input')",
          stop: "Halt submission if boundary test fails",
        },
      ],
    },
  });
  await call("user", "keelbay_asset_decide", {
    assetId: indAdopted.assetId,
    expectedRevision: indAdopted.revision,
    version: indAdopted.id,
    hash: indAdopted.hash,
    action: "adopt",
    reason: "Verified across settlement boundary suite",
  });

  // Individual RSI #2 (Ready Candidate Playbook -> shows prominent Adopt / Reject / Withdraw controls!)
  await call("user", "keelbay_individual_propose", {
    topic: "Quoted credential redaction guard",
    scope: { kind: "project", id: proj.id },
    grants: [grantClaude.id],
    method: {
      kind: "playbook",
      instructions: "Inspect audit redaction regexes for double-, single-, and backtick-quoted secrets and confirm linear-time behavior with zero false positives on ordinary prose.",
      applies: "Audit export, logging, and sanitizer reviews",
      excludes: "Binary attachment transfers",
      rules: [
        {
          id: "r_quoted_kv",
          principle: "Scrub double-, single-, and backtick-quoted credential values cleanly",
          except: "Redacted placeholder tokens",
          verify: "Confirm zero raw secret tokens across JSON, YAML, and inline Markdown snippets",
          stop: "Request changes if any credential pattern survives export",
        },
      ],
    },
  });

  // 4. Work 1 (Checkout API — Dual managed Git worktrees + live diff + independent blind review)
  const plan1 = await call("user", "keelbay_plan_set", {
    roomId: roomCheckout,
    objective: "Fix statutory 0.05% settlement stamp duty and quoted credential redaction",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [
      {
        id: "impl",
        title: "Update settlement fee & redaction logic",
        assignee: "s_codex",
        effect: "local",
        produces: ["settlement-summary", "verification-notes"],
      },
      {
        id: "review",
        title: "Independent blind review",
        assignee: "s_claude",
        effect: "local",
        requireInputReview: true,
        dependsOn: ["impl"],
        inputs: [
          { stepId: "impl", item: "settlement-summary", review: "quoted" },
          { stepId: "impl", item: "verification-notes", review: "quoted" },
        ],
        produces: ["review-verdict"],
      },
    ],
    idempotencyKey: "demo-plan-1",
  });
  const workIdPrimary = plan1.workId;

  const ensureWt = async (workId: string, stepId: string, sessionId: string) => {
    const res = await fetch(`${baseUrl}/api/worktrees/ensure-managed`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ repoRoot, isolationRoot: worktreesRoot, workId, stepId, sessionId, baseCommit }),
    });
    if (!res.ok) throw new Error(`ensure-managed failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as any;
  };
  const authorWt = await ensureWt(workIdPrimary, "impl", "s_codex");
  await ensureWt(workIdPrimary, "review", "s_claude");

  writeFileSync(
    join(authorWt.worktreePath, "src/settlement.ts"),
    `export interface SettlementInput {
  side: "buy" | "sell";
  price: number;
  quantity: number;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function calculateSettlementFee({ side, price, quantity }: SettlementInput) {
  if (!Number.isFinite(price) || !Number.isFinite(quantity) || price <= 0 || quantity <= 0) {
    throw new RangeError("invalid_order_input");
  }
  const notional = round2(price * quantity);
  const commission = round2(Math.max(5, notional * 0.00025));
  // Statutory post-2023 stamp duty (0.05% sell-only) + 0.001% transfer fee
  const stampDuty = side === "sell" ? round2(notional * 0.0005) : 0;
  const transferFee = round2(notional * 0.00001);
  const totalFee = round2(commission + stampDuty + transferFee);
  const netAmount = side === "buy" ? round2(notional + totalFee) : round2(notional - totalFee);
  return { notional, commission, stampDuty, transferFee, totalFee, netAmount };
}
`,
    "utf8",
  );
  writeFileSync(
    join(authorWt.worktreePath, "src/redaction.ts"),
    `const KV_SECRET_RE =
  /(^|[^A-Za-z0-9_.-])(['"\`]?)([A-Za-z0-9_.-]*(?:api[_-]?key|password|client[_-]?secret|access[_-]?token))\\2(\\s*[:=]\\s*)(?:("(?:[^"\\\\]|\\\\[\\s\\S]){4,}")|('(?:[^'\\\\]|\\\\[\\s\\S]){4,}')|(\`(?:[^\`\\\\]|\\\\[\\s\\S]){4,}\`)|([^\\s,;"'\`{}\\[\\]()<>]{8,}))/gi;

export function scrubAuditSnippet(text: string): string {
  return text.replace(KV_SECRET_RE, (_m, lead, kq, key, sep, dq, sq, bq) => {
    const prefix = \`\${lead}\${kq}\${key}\${kq}\${sep}\`;
    if (dq) return \`\${prefix}"[REDACTED]"\`;
    if (sq) return \`\${prefix}'[REDACTED]'\`;
    if (bq) return \`\${prefix}\\\`[REDACTED]\\\`\`;
    return \`\${prefix}[REDACTED]\`;
  });
}
`,
    "utf8",
  );

  await call("user", "keelbay_work_dispatch", {
    workId: workIdPrimary,
    expectedRevision: 1,
    stepId: "impl",
    idempotencyKey: "demo-d1",
  });
  const w1 = await call("s_codex", "keelbay_work_get", { workId: workIdPrimary });
  const implAttemptId = w1.steps.find((s: any) => s.id === "impl").current;
  await call("s_codex", "keelbay_work_submit", {
    workId: workIdPrimary,
    attemptId: implAttemptId,
    consumed: [],
    items: [
      {
        name: "settlement-summary",
        text: `# Settlement Fee & Redaction Fix

Updated \`src/settlement.ts\` to the statutory **0.05%** sell-only stamp duty and added the **0.001%** transfer fee on both sides.

| Order | Notional | Comm. | Stamp | Total |
| --- | ---: | ---: | ---: | ---: |
| Sell 100k | 100,000 | 25.00 | **50.00** | **76.00** |
| Buy 100k | 100,000 | 25.00 | **0.00** | **26.00** |
| Small 1k | 1,000 | **5.00** | 0.00 | **5.01** |

### Redaction Hardening
- Extended \`KV_SECRET_RE\` in \`src/redaction.ts\` to scrub double-, single-, and backtick-quoted credentials.
- Preserved ordinary English prose and benign JSON counts with zero false positives.`,
      },
      {
        name: "verification-notes",
        text: "Verified 100,000 sell order: commission 25.00, stampDuty 50.00, transferFee 1.00, totalFee 76.00, netAmount 99,924.00. Buy order stampDuty = 0.00. Zero false positives on ordinary prose.",
      },
    ],
    idempotencyKey: "demo-s1",
  });

  const wAfterImpl = await call("user", "keelbay_work_get", { workId: workIdPrimary });
  const implItems = wAfterImpl.steps.find((s: any) => s.id === "impl").attempt.items;
  await call("user", "keelbay_work_dispatch", {
    workId: workIdPrimary,
    expectedRevision: wAfterImpl.revision,
    stepId: "review",
    idempotencyKey: "demo-d2",
  });
  const wRev = await call("s_claude", "keelbay_work_get", { workId: workIdPrimary });
  const revAtt = wRev.steps.find((s: any) => s.id === "review").current;
  for (const item of implItems) {
    await call("s_claude", "keelbay_work_open", { workId: workIdPrimary, attemptId: revAtt, ref: item.ref, format: "text" });
  }
  await call("s_claude", "keelbay_work_submit", {
    workId: workIdPrimary,
    attemptId: revAtt,
    consumed: implItems.map((i: any) => i.ref),
    attestations: implItems.map((i: any) => ({
      ref: i.ref,
      contentHash: i.contentHash,
      verdict: "confirmed",
      note: "Verified exact statutory rates, rounding guards, and linear-time redaction regex.",
    })),
    items: [
      {
        name: "review-verdict",
        text: "Approved: verified 0.05% sell-only stamp duty, 0.001% transfer fee, and quoted credential redaction against the exact diff.\nAll 12 numeric and boundary assertions passed with zero false positives.",
      },
    ],
    idempotencyKey: "demo-s2",
  });

  // 5. Work 2 (Release Audit — owner-accepted structured JSON verdict + clamped long objective)
  const plan2 = await call("user", "keelbay_plan_set", {
    roomId: roomRelease,
    objective:
      "Verify streaming multi-byte UTF-8 decoding boundaries, quoted credential redaction rules, and exact-version SHA-256 blind review attestations across all 12 edge cases before generating the bounded audit snapshot.",
    completionPolicy: "owner_acceptance",
    autoDispatch: false,
    steps: [
      { id: "impl", title: "Streaming decoder & redaction hardening", assignee: "s_codex", effect: "local", produces: ["redaction-report"] },
      {
        id: "review",
        title: "Independent blind adjudication",
        assignee: "s_claude",
        effect: "local",
        requireInputReview: true,
        dependsOn: ["impl"],
        inputs: [{ stepId: "impl", item: "redaction-report", review: "quoted" }],
        produces: ["adjudication-verdict"],
      },
    ],
    idempotencyKey: "demo-plan-2",
  });
  const workIdSecondary = plan2.workId;
  await call("user", "keelbay_work_dispatch", { workId: workIdSecondary, expectedRevision: 1, stepId: "impl", idempotencyKey: "demo-w2-d1" });
  const w2a = await call("s_codex", "keelbay_work_get", { workId: workIdSecondary });
  const w2ImplAtt = w2a.steps.find((s: any) => s.id === "impl").current;
  await call("s_codex", "keelbay_work_submit", {
    workId: workIdSecondary,
    attemptId: w2ImplAtt,
    consumed: [],
    items: [
      {
        name: "redaction-report",
        text: "# Streaming Decoder & Redaction Report\n\nVerified multi-byte UTF-8 chunk boundaries and double-, single-, and backtick-quoted credential scrubbing across all 12 boundary assertions.",
      },
    ],
    idempotencyKey: "demo-w2-s1",
  });
  const w2AfterImpl = await call("user", "keelbay_work_get", { workId: workIdSecondary });
  const w2ImplItems = w2AfterImpl.steps.find((s: any) => s.id === "impl").attempt.items;
  await call("user", "keelbay_work_dispatch", {
    workId: workIdSecondary,
    expectedRevision: w2AfterImpl.revision,
    stepId: "review",
    idempotencyKey: "demo-w2-d2",
  });
  const w2Rev = await call("s_claude", "keelbay_work_get", { workId: workIdSecondary });
  const w2RevAtt = w2Rev.steps.find((s: any) => s.id === "review").current;
  for (const item of w2ImplItems) {
    await call("s_claude", "keelbay_work_open", { workId: workIdSecondary, attemptId: w2RevAtt, ref: item.ref, format: "text" });
  }
  await call("s_claude", "keelbay_work_submit", {
    workId: workIdSecondary,
    attemptId: w2RevAtt,
    consumed: w2ImplItems.map((i: any) => i.ref),
    attestations: w2ImplItems.map((i: any) => ({
      ref: i.ref,
      contentHash: i.contentHash,
      verdict: "confirmed",
      note: "Verified exact SHA-256 original and boundary suite.",
    })),
    items: [
      {
        name: "adjudication-verdict",
        text: JSON.stringify({
          verdict: {
            winner: "cand_A",
            reasons: "All 12 streaming UTF-8 and quoted redaction assertions passed with zero unescaped credentials.",
          },
        }),
      },
    ],
    idempotencyKey: "demo-w2-s2",
  });
  const w2Ready = await call("user", "keelbay_work_get", { workId: workIdSecondary });
  const w2AttemptIds = w2Ready.steps.map((s: any) => s.attempt?.id).filter(Boolean);
  await call("user", "keelbay_work_accept", {
    workId: workIdSecondary,
    expectedRevision: w2Ready.revision,
    attemptIds: w2AttemptIds,
    note: "Verified all 12 assertions and independent blind attestation.",
    idempotencyKey: "demo-w2-accept",
  });

  // 6. Collaborative thread messages in Checkout API (explicit mentions -> clean delivered edges in Flow!)
  const snap1 = (await (
    await fetch(`${baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${ownerKey}`, Host: `127.0.0.1:${port}` },
    })
  ).json()) as any;
  await fetch(`${baseUrl}/api/conversations/${roomCheckout}/send`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      senderId: "p_codex",
      source: "agent",
      text: "@claude Updated settlement.ts and redaction.ts in isolated worktree — ready for blind review.",
      mentionParticipantIds: ["p_claude"],
      expectedAudience: snap1.roomAudiences[roomCheckout].revision,
      traceId: msg1.message.traceId,
      causalParentIds: [msg1.message.id],
      idempotencyKey: "demo-msg-2",
    }),
  });
  await fetch(`${baseUrl}/api/conversations/${roomCheckout}/send`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      senderId: "p_claude",
      source: "agent",
      text: "@verifier Independent review complete and attested on exact SHA-256 outputs. Ready for owner acceptance.",
      mentionParticipantIds: ["p_agy"],
      expectedAudience: snap1.roomAudiences[roomCheckout].revision,
      traceId: msg1.message.traceId,
      causalParentIds: [msg1.message.id],
      idempotencyKey: "demo-msg-3",
    }),
  });

  runtime.persist();
  return { roomCheckout, roomRelease, workIdPrimary, workIdSecondary, implAttemptId, repoRoot, worktreesRoot };
}
