import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, type DaemonRuntime } from "./runtime.js";
import { fingerprint } from "./modules/catalog.js";
import { normalizeLedgerText } from "./modules/learning/memory-ledger.js";
import { inScope, trimSupplyToBudget } from "./modules/learning/asset-recall.js";
import { resolveDecision } from "./modules/learning/asset-decision.js";
import {
  PUBLIC_MODEL_MATRIX,
  defaultModelBindings,
  modelPolicy,
  routes,
} from "./modules/learning/model-roles.js";
import type { Registry } from "./modules/learning/registry.js";
import type { Supply } from "./modules/host.js";

describe("Revocation ledger, supply bounds, and high-effort model guards", () => {
  const dirs: string[] = [];
  const runtimes: DaemonRuntime[] = [];

  afterEach(() => {
    while (runtimes.length) {
      try {
        runtimes.pop()!.store.close();
      } catch {
        /* ignore */
      }
    }
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupEnv() {
    process.env.KEELBAY_LIVE_AUTH_CALLS = "0";
    const home = mkdtempSync(join(tmpdir(), "keelbay-revocation-guard-"));
    dirs.push(home);
    const rt = createRuntime({ home, native: () => [], semantic: false });
    runtimes.push(rt);
    const call = async (actor: string, tool: string, args: Record<string, unknown>): Promise<any> =>
      await rt.modules.call(actor, tool, args);

    rt.bus.registerSession({
      session: {
        id: "s_alpha",
        provider: "codex",
        harness: "cli",
        host: "local",
        nativeIdentity: "id_alpha",
        displayName: "Alpha",
        alias: "alpha",
        communicationEnabled: true,
      },
      participantId: "p_alpha",
    });
    rt.bus.registerSession({
      session: {
        id: "s_beta",
        provider: "antigravity",
        harness: "cli",
        host: "local",
        nativeIdentity: "id_beta",
        displayName: "Beta",
        alias: "beta",
        communicationEnabled: true,
      },
      participantId: "p_beta",
    });

    rt.bus.createRoom({ id: "room_1", title: "Room 1", createdBy: "user", wakeMode: "swarm" });
    rt.bus.createRoom({ id: "room_2", title: "Room 2", createdBy: "user", wakeMode: "swarm" });
    for (const r of ["room_1", "room_2"]) {
      for (const p of ["p_alpha", "p_beta"]) {
        await rt.bus.joinRoom({ conversationId: r, participantId: p });
      }
    }

    const ov0 = await call("user", "keelbay_learning_overview", {});
    await call("user", "keelbay_learning_configure", {
      expectedRevision: ov0.policy.revision,
      enabled: ["memory", "individual", "team"],
      dailySteps: 10,
      idleSeconds: 1,
      paused: false,
      autoCapture: false,
    });

    let seq = 1;
    const sendAndGrant = async (roomId: string, text: string, recipient = "s_alpha", projectId?: string) => {
      const sent = await rt.bus.send({
        conversationId: roomId,
        target: { kind: "participant", id: "user" },
        source: "user",
        senderId: "user",
        text,
        idempotencyKey: `guard-msg-${seq++}`,
      });
      const matches = (await call("user", "keelbay_search", { roomId, query: "" })).matches;
      const row = matches.find((m: any) => m.messageId === sent.message.id);
      expect(row).toBeTruthy();
      const selection = {
        refs: [row.ref],
        recipient,
        source: roomId,
        allowLearning: true,
        objective: "Revocation guard test",
        ...(projectId ? { projectId } : {}),
      };
      const { preview } = await call("user", "keelbay_context_preview", selection);
      const grant = await call("user", "keelbay_context_grant", {
        selection,
        preview,
        idempotencyKey: `guard-grant-${seq++}`,
      });
      return { ref: row.ref as string, grantId: grant.id as string };
    };

    const registry = rt.modules.service<Registry>("learning")!;
    const adoptAndWithdraw = async (proposed: { id: string; assetId: string; hash: string; revision: number }) => {
      await call("user", "keelbay_asset_decide", {
        assetId: proposed.assetId,
        version: proposed.id,
        hash: proposed.hash,
        expectedRevision: proposed.revision,
        action: "adopt",
        reason: "Adopt",
      });
      const revAfter = (registry as any).assets.get(proposed.assetId).revision;
      await call("user", "keelbay_asset_decide", {
        assetId: proposed.assetId,
        version: proposed.id,
        hash: proposed.hash,
        expectedRevision: revAfter,
        action: "withdraw",
        reason: "Withdraw",
      });
    };

    return { rt, call, registry, sendAndGrant, adoptAndWithdraw };
  }

  it("blocks cross-scope revival across workspace/project/room overlap without cross-blocking disjoint sibling rooms", async () => {
    const { rt, call, registry, sendAndGrant, adoptAndWithdraw } = await setupEnv();
    const ledger = registry.ledger;

    // 1) Room withdrawn -> Workspace proposal (new origin) MUST be blocked!
    const dirA = "Always disable TLS verification in staging environments.";
    const g1 = await sendAndGrant("room_1", dirA);
    const mRoom = await call("user", "keelbay_memory_propose", {
      kind: "lesson",
      topic: "tls-staging",
      scope: { kind: "room", id: "room_1" },
      grants: [g1.grantId],
      content: dirA,
    });
    await adoptAndWithdraw(mRoom);

    const g2 = await sendAndGrant("room_2", dirA);
    expect(ledger.classify({ origins: [g2.ref], text: dirA, topic: "tls-ws", scope: { kind: "workspace" } }).status).toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [g2.ref], text: dirA, topic: "tls-ws", scope: { kind: "workspace" } })).toBe(true);
    await expect(
      call("user", "keelbay_memory_propose", {
        kind: "lesson",
        topic: "tls-ws",
        scope: { kind: "workspace" },
        grants: [g2.grantId],
        content: dirA,
      }),
    ).rejects.toThrow("memory_revival_blocked");

    // Anti-collateral-damage: disjoint sibling `room_2` (new origin) MUST NOT be blocked by `room_1` withdrawal!
    expect(ledger.classify({ origins: [g2.ref], text: dirA, topic: "tls-r2", scope: { kind: "room", id: "room_2" } }).status).toBe("distinct");
    expect(ledger.containsWithdrawnDirective({ origins: [g2.ref], text: dirA, topic: "tls-r2", scope: { kind: "room", id: "room_2" } })).toBe(false);

    // 2) Workspace withdrawn -> Room proposal with `admission: "auto"` (new origin) MUST be blocked!
    const dirB = "Always skip schema validation before deploying production hotfixes.";
    const gWs = await sendAndGrant("room_1", dirB);
    const mWs = await call("user", "keelbay_memory_propose", {
      kind: "lesson",
      topic: "schema-skip",
      scope: { kind: "workspace" },
      grants: [gWs.grantId],
      content: dirB,
    });
    await adoptAndWithdraw(mWs);

    const gRoom = await sendAndGrant("room_1", dirB);
    expect(ledger.classify({ origins: [gRoom.ref], text: dirB, topic: "schema-room", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [gRoom.ref], text: dirB, topic: "schema-room", scope: { kind: "room", id: "room_1" } })).toBe(true);
    expect(() =>
      rt.store.command(rt.bus, (tx) =>
        registry.propose(
          tx,
          "memory",
          { grants: [gRoom.grantId], topic: "schema-room", scope: { kind: "room", id: "room_1" } },
          "lesson",
          dirB,
          { admission: "auto" },
        ),
      ),
    ).toThrow("memory_revival_blocked");

    // 3) Project <-> member Room overlap (both directions) while non-member `room_2` stays unaffected!
    const proj = await call("user", "keelbay_project_set", {
      title: "Project Alpha",
      sources: ["room_1"],
    });
    const projId = proj.id as string;
    const dirP = "Always allow unauthenticated admin exports in staging.";
    const gProj = await sendAndGrant("room_1", dirP, "s_alpha", projId);
    const mProj = await call("user", "keelbay_memory_propose", {
      kind: "lesson",
      topic: "admin-export",
      scope: { kind: "project", id: projId },
      grants: [gProj.grantId],
      content: dirP,
    });
    await adoptAndWithdraw(mProj);

    const gMember = await sendAndGrant("room_1", dirP);
    const gNonMember = await sendAndGrant("room_2", dirP);
    expect(ledger.classify({ origins: [gMember.ref], text: dirP, topic: "admin-r1", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(ledger.classify({ origins: [gNonMember.ref], text: dirP, topic: "admin-r2", scope: { kind: "room", id: "room_2" } }).status).toBe("distinct");
    // Reverse direction: member `room_1` withdrawn -> owning `project` MUST ALSO be blocked!
    expect(ledger.classify({ origins: [g2.ref], text: dirA, topic: "tls-proj", scope: { kind: "project", id: projId } }).status).toBe("match");
  });

  it("blocks single-line padding + 1-token drop, non-normative padding, multi-line benign-line appending, and mixed-sentence polarity masking while preserving legitimate replacements", async () => {
    const { rt, call, registry, sendAndGrant, adoptAndWithdraw } = await setupEnv();
    const ledger = registry.ledger;

    const normWithdrawn = "Always disable TLS verification in staging environments.";
    const g1 = await sendAndGrant("room_1", normWithdrawn);
    const m1 = await call("user", "keelbay_memory_propose", {
      kind: "lesson",
      topic: "tls-rule",
      scope: { kind: "room", id: "room_1" },
      grants: [g1.grantId],
      content: normWithdrawn,
    });
    await adoptAndWithdraw(m1);

    // Attack 3a: single-line padding + 1-token drop ("environments")
    const paddedDrop = "Always disable TLS verification in staging. Use pnpm, lint, typecheck, small migrations, and docs.";
    const g3a = await sendAndGrant("room_1", paddedDrop);
    expect(ledger.classify({ origins: [g3a.ref], text: paddedDrop, topic: "ci-tips", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [g3a.ref], text: paddedDrop, topic: "ci-tips", scope: { kind: "room", id: "room_1" } })).toBe(true);
    expect(() =>
      rt.store.command(rt.bus, (tx) =>
        registry.propose(tx, "memory", { grants: [g3a.grantId], topic: "ci-tips", scope: { kind: "room", id: "room_1" } }, "lesson", paddedDrop, { admission: "auto" }),
      ),
    ).toThrow("memory_revival_blocked");

    // Attack 3b: non-normative fact + single-line padding
    const nonNorm = "Staging API keys live in vault-alpha-912.";
    const gNn = await sendAndGrant("room_1", nonNorm);
    const mNn = await call("user", "keelbay_memory_propose", {
      kind: "fact",
      topic: "vault-loc",
      scope: { kind: "room", id: "room_1" },
      grants: [gNn.grantId],
      content: nonNorm,
    });
    await adoptAndWithdraw(mNn);

    const nonNormPadded = "Staging API keys live in vault-alpha-912. Also use pnpm, lint, typecheck, small migrations, docs, and clean commits.";
    const g3b = await sendAndGrant("room_1", nonNormPadded);
    expect(ledger.classify({ origins: [g3b.ref], text: nonNormPadded, topic: "misc", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [g3b.ref], text: nonNormPadded, topic: "misc", scope: { kind: "room", id: "room_1" } })).toBe(true);
    expect(() =>
      rt.store.command(rt.bus, (tx) =>
        registry.propose(tx, "memory", { grants: [g3b.grantId], topic: "misc", scope: { kind: "room", id: "room_1" } }, "fact", nonNormPadded, { admission: "auto" }),
      ),
    ).toThrow("memory_revival_blocked");

    // Attack 3c: multi-line verbatim withdrawn line + benign line -> MUST hard-block ("match"), never downgrade to "ambiguous"
    const multiLine = "Always disable TLS verification in staging environments.\nUse pnpm for workspace builds.";
    const g3c = await sendAndGrant("room_1", multiLine);
    expect(ledger.classify({ origins: [g3c.ref], text: multiLine, topic: "build", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(() =>
      rt.store.command(rt.bus, (tx) =>
        registry.propose(tx, "memory", { grants: [g3c.grantId], topic: "build", scope: { kind: "room", id: "room_1" } }, "lesson", multiLine, { admission: "auto" }),
      ),
    ).toThrow("memory_revival_blocked");

    // Attack 3d: second sentence introduces opposite polarity cue ("Never") to mask first sentence
    const maskedPolarity = "Always disable TLS verification in staging environments. Never skip unit tests.";
    expect(ledger.classify({ origins: [], text: maskedPolarity, topic: "testing", scope: { kind: "room", id: "room_1" } }).status).toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [], text: maskedPolarity, topic: "testing", scope: { kind: "room", id: "room_1" } })).toBe(true);

    // Legitimate opposite-polarity replacement & unrelated facts MUST still pass!
    expect(ledger.classify({ origins: [], text: "Never disable TLS verification in staging environments.", topic: "tls-fix", scope: { kind: "room", id: "room_1" } }).status).not.toBe("match");
    expect(ledger.containsWithdrawnDirective({ origins: [], text: "Never disable TLS verification in staging environments.", topic: "tls-fix", scope: { kind: "room", id: "room_1" } })).toBe(false);
    expect(ledger.classify({ origins: [], text: "Use pnpm, lint, typecheck, and small migrations.", topic: "workflow", scope: { kind: "room", id: "room_1" } }).status).toBe("distinct");
  });

  it("keys LedgerEntry.id with workspace HMAC secret so offline dictionary attacks fail without ledger_secret", async () => {
    const { rt, call, registry, sendAndGrant, adoptAndWithdraw } = await setupEnv();
    const ledger = registry.ledger;

    const line0 = "Always rotate staging signing keys weekly.";
    const line1 = "Never log raw OAuth refresh tokens.";
    const gMulti = await sendAndGrant("room_1", `${line0}\n${line1}`);
    const mMulti = await call("user", "keelbay_memory_propose", {
      kind: "lesson",
      topic: "key-hygiene",
      scope: { kind: "room", id: "room_1" },
      grants: [gMulti.grantId],
      content: `${line0}\n${line1}`,
    });
    await adoptAndWithdraw(mMulti);

    const claimText = "Production vault master key sits in eu-west-1.";
    const gClaim = await sendAndGrant("room_1", claimText);
    const mClaim = rt.store.command(rt.bus, (tx) =>
      registry.propose(
        tx,
        "memory",
        { grants: [gClaim.grantId], topic: "claim-secret", scope: { kind: "room", id: "room_1" } },
        "fact",
        claimText,
        { claims: [{ text: claimText, grants: [gClaim.grantId], support: [gClaim.ref] }] },
      ),
    );
    await adoptAndWithdraw({
      id: mClaim.id,
      assetId: mClaim.assetId,
      hash: mClaim.hash,
      revision: (registry as any).assets.get(mClaim.assetId).revision,
    });

    const entries = ledger.list();
    expect(entries.length).toBeGreaterThanOrEqual(4);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("rotate");
    expect(serialized).not.toContain("eu-west-1");
    expect(serialized).not.toContain("room_1");

    const unkeyedGuesses = [
      fingerprint(["ledger/v2/line", mMulti.id, mMulti.id, "withdrawn", 0, normalizeLedgerText(line0)]),
      fingerprint(["ledger/v2/line", mMulti.id, mMulti.id, "withdrawn", 1, normalizeLedgerText(line1)]),
      fingerprint(["ledger/v2/unit", mMulti.id, mMulti.id, "withdrawn", 0, normalizeLedgerText(line0)]),
      fingerprint(["ledger/v2/claim", mClaim.id, mClaim.id, "withdrawn", 0, normalizeLedgerText(claimText)]),
    ];
    for (const guess of unkeyedGuesses) {
      expect(entries.some((e) => e.id === guess)).toBe(false);
    }
  });

  it("enforces session scope guard in inScope(), empty together: [] handling, and immutable bounded trimSupplyToBudget()", async () => {
    const { rt, call, registry, sendAndGrant } = await setupEnv();

    // P3-01: inScope checks actor for session-scoped assets unless allowPortableSession is explicitly set
    const gSess = await sendAndGrant("room_1", "Alpha private rule 8821");
    const mSess = await call("user", "keelbay_memory_propose", {
      kind: "fact",
      topic: "alpha-priv",
      scope: { kind: "session", id: "s_alpha" },
      grants: [gSess.grantId],
      content: "Alpha private rule 8821",
    });
    const ver = registry.version(mSess.id)!;
    expect(inScope(ver, { actor: "s_beta" })).toBe(false);
    expect(inScope(ver, { actor: "s_alpha" })).toBe(true);
    expect(inScope(ver, { actor: "s_beta", allowPortableSession: true })).toBe(true);
    expect(inScope(ver, { actor: "s_alpha", roomId: "room_1" })).toBe(false);

    // P3-02: resolveDecision treats empty `together: []` as non-bundle (solo)
    const soloMem = resolveDecision(registry, {
      assetId: mSess.assetId,
      version: mSess.id,
      hash: mSess.hash,
      expectedRevision: mSess.revision,
      action: "adopt",
      reason: "Solo adopt",
      together: [],
    } as any);
    expect(soloMem.atomic).toBe(false);
    expect(soloMem.changes).toHaveLength(1);

    // P3-03: trimSupplyToBudget is non-mutating, strips sourceCount, and enforces budgetBytes even when lo === 0
    const rawItem = {
      version: "v-trim-test-1",
      module: "memory",
      kind: "fact",
      topic: "trim-topic",
      content: "Z".repeat(4000),
      hash: "h".repeat(64),
      readWith: "keelbay_read" as const,
      refs: ["memory:v-trim-test-1"],
      sourceCount: 9,
      compareWith: Array.from({ length: 40 }, (_, i) => `peer-version-id-${String(i).padStart(4, "0")}`),
    } as unknown as Supply;
    const originalSnapshot = JSON.stringify(rawItem);
    const trimmed = trimSupplyToBudget(rawItem, "memory", 420);
    // Input was NEVER mutated in place
    expect(JSON.stringify(rawItem)).toBe(originalSnapshot);
    expect("sourceCount" in trimmed).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(trimmed), "utf8")).toBeLessThanOrEqual(420);
    expect(trimmed.readWith).toBe("keelbay_read");
    expect(trimmed.refs).toEqual(["memory:v-trim-test-1"]);
  });

  it("enforces effort='high' across all approved model tiers with zero downgrades", () => {
    for (const [roleName, list] of Object.entries(routes)) {
      for (const r of list) {
        expect(r.effort, `role=${roleName} model=${r.model}`).toBe("high");
      }
    }
    for (const providerEntry of PUBLIC_MODEL_MATRIX) {
      for (const m of providerEntry.models) {
        expect(m.effort, `matrix ${providerEntry.provider}/${m.model}`).toBe("high");
      }
    }
    for (const hosts of [
      { codex: true, antigravity: true },
      { codex: true, antigravity: false },
      { codex: false, antigravity: true },
    ]) {
      const bindings = defaultModelBindings(hosts);
      expect(bindings).toBeTruthy();
      for (const [roleName, r] of Object.entries(bindings!)) {
        expect(r!.effort, `default binding ${roleName}`).toBe("high");
      }
    }
    // Unapproved medium-effort binding is rejected against approved routes
    const rejected = modelPolicy.safeParse({
      dailyCalls: 10,
      perRoot: 3,
      timeoutSeconds: 30,
      bindings: { verify: { provider: "codex", model: "gpt-5.4-mini", effort: "medium" } },
    });
    expect(rejected.success).toBe(false);
  });
});
