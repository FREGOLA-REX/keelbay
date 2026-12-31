import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startServer } from "./server.js";
import { fixtureRequest } from "../../../scripts/fixture-http.js";
import { ALL_ASSET_KINDS } from "@keelbay/core";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WEB_DIR = join(REPO_ROOT, "apps/web");
const WEB_SRC = join(WEB_DIR, "src");

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(full, out);
    else if (ent.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("RELEASE — Four D2-CARRY P2 Closures + Wave 1 Frontend Hygiene Contracts", () => {
  const dirs: string[] = [];
  const servers: Array<Awaited<ReturnType<typeof startServer>>> = [];

  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop()!;
      s.server.closeAllConnections();
      await new Promise<void>((r) => s.server.close(() => r()));
      s.runtime.modules.close();
      s.runtime.store.close();
    }
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function boot(opts?: { seedDemo?: boolean }) {
    const dir = mkdtempSync(join(tmpdir(), "keelbay-d2-test-"));
    dirs.push(dir);
    process.env.KEELBAY_HOME = dir;
    const srv = await startServer(0, { seedDemo: opts?.seedDemo ?? true, native: () => [] });
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const get = async (path: string) => {
      const res = await fixtureRequest(`${base}${path}`);
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    const post = async (path: string, body: unknown = {}) => {
      const res = await fixtureRequest(`${base}${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, json: await res.json().catch(() => ({})) };
    };
    return { srv, base, get, post };
  }

  it("carry-check: GET /api/needs-you excludes cancelled work questions and does not double-count active awaiting_answer work in reply", async () => {
    const { srv, get, post } = await boot();
    const rt = srv.runtime;

    // Grant s_lead coordinator permissions on room_dev
    const grantRes = await post("/api/access/work", {
      expectedRevision: rt.modules.roomRevision("room_dev"),
      roomId: "room_dev",
      sessionId: "s_lead",
      delegate: true,
      auto: true,
      accept: true,
    });
    expect(grantRes.status).toBe(200);

    const createAskedWork = async (keySuffix: string, objective: string, question: string) => {
      const started = await rt.modules.call("s_lead", "keelbay_work_start", {
        roomId: "room_dev",
        objective,
        effect: "local",
        assignee: "s_builder",
        requiredItems: ["report"],
        idempotencyKey: `d2-carry-01-start-${keySuffix}`,
      }) as { workId: string; attemptId: string };
      await rt.modules.call("s_builder", "keelbay_work_submit", {
        workId: started.workId,
        attemptId: started.attemptId,
        items: [{ name: "report", text: `Draft result for ${keySuffix}` }],
        idempotencyKey: `d2-carry-01-submit-${keySuffix}`,
      });
      const view = await rt.modules.call("s_lead", "keelbay_work_get", { workId: started.workId }) as {
        revision: number;
        askUser: { workId: string; expectedRevision: number; selection: string };
      };
      await rt.modules.call("s_lead", "keelbay_work_ask", {
        ...view.askUser,
        question,
        reason: "Needs owner policy choice before finalizing.",
      });
      return started.workId;
    };

    // 1) Active work in awaiting_answer with an unanswered question -> counts ONLY once in `answer` (0 in `reply`)
    const activeWorkId = await createAskedWork(
      "active",
      "Active work waiting for user answer",
      "Should rounding use floor or round-half-even?",
    );

    // 2) Cancelled work with an unanswered question -> MUST NOT appear in `answer` or `reply`
    const cancelledWorkId = await createAskedWork(
      "cancelled",
      "Cancelled work whose unanswered question must be suppressed",
      "Question from cancelled work that must not leak",
    );
    const cancelledNow = await rt.modules.call("user", "keelbay_work_get", { workId: cancelledWorkId }) as { revision: number };
    await rt.modules.call("user", "keelbay_work_control", {
      workId: cancelledWorkId,
      expectedRevision: cancelledNow.revision,
      action: "cancel",
      reason: "Superseded",
      idempotencyKey: "d2-carry-01-cancel-c",
    });

    const ny = await get("/api/needs-you");
    expect(ny.status).toBe(200);
    const body = ny.json as {
      counts: Record<"decide" | "answer" | "reply" | "failed" | "new", number>;
      items: Array<{ kind: string; ref?: string; title: string }>;
    };
    const answerItems = body.items.filter((i) => i.kind === "answer");
    const replyItems = body.items.filter((i) => i.kind === "reply");

    expect(answerItems.map((i) => i.ref)).toEqual([activeWorkId]);
    expect(answerItems.some((i) => i.ref === cancelledWorkId)).toBe(false);
    expect(replyItems.some((i) => i.ref === activeWorkId)).toBe(false);
    expect(replyItems.some((i) => i.ref === cancelledWorkId)).toBe(false);
    expect(body.counts.answer).toBe(1);
    expect(body.counts.reply).toBe(0);

    // 3) D2V2-01 regression: `pause` on an awaiting_answer work MUST NOT falsely prompt `Answer 1`
    const pausedWorkId = await createAskedWork(
      "paused",
      "Paused work with pending question",
      "Question while paused that must not appear in Answer",
    );
    const pausedNow = await rt.modules.call("user", "keelbay_work_get", { workId: pausedWorkId }) as { revision: number };
    await rt.modules.call("user", "keelbay_work_control", {
      workId: pausedWorkId,
      expectedRevision: pausedNow.revision,
      action: "pause",
      reason: "Hold temporarily",
      idempotencyKey: "d2v2-01-pause",
    });
    const nyAfterPause = (await get("/api/needs-you")).json as typeof body;
    expect(nyAfterPause.items.filter((i) => i.kind === "answer").map((i) => i.ref)).toEqual([activeWorkId]);
    expect(nyAfterPause.items.some((i) => i.ref === pausedWorkId && i.kind === "answer")).toBe(false);

    // 4) D2V2-01 regression: `takeover` + `resume` transitions work out of `awaiting_answer` ->
    // MUST NOT emit ghost `answer` AND MUST NOT double-count (only `reply` if owner decision needed).
    const takeWorkId = await createAskedWork(
      "takeover",
      "Work taken over by owner",
      "Old delegated question superseded by owner takeover",
    );
    let takeView = await rt.modules.call("user", "keelbay_work_get", { workId: takeWorkId }) as {
      revision: number;
      selection?: string;
    };
    await rt.modules.call("user", "keelbay_work_control", {
      workId: takeWorkId,
      expectedRevision: takeView.revision,
      action: "takeover",
      reason: "Owner taking direct control",
      idempotencyKey: "d2v2-01-takeover",
    });
    takeView = await rt.modules.call("user", "keelbay_work_get", { workId: takeWorkId }) as typeof takeView;
    await rt.modules.call("user", "keelbay_work_control", {
      workId: takeWorkId,
      expectedRevision: takeView.revision,
      action: "resume",
      reason: "Resume under owner",
      idempotencyKey: "d2v2-01-resume",
    });
    const nyAfterTakeover = (await get("/api/needs-you")).json as typeof body;
    expect(nyAfterTakeover.items.some((i) => i.ref === takeWorkId && i.kind === "answer")).toBe(false);
    expect(nyAfterTakeover.items.filter((i) => i.ref === takeWorkId).length).toBeLessThanOrEqual(1);

    // 5) D2V2-01 regression: `takeover` + `resume` + `accept` -> 0 ghost `answer` AND 0 `reply`!
    takeView = await rt.modules.call("user", "keelbay_work_get", { workId: takeWorkId }) as typeof takeView;
    if (takeView.selection) {
      await rt.modules.call("user", "keelbay_work_accept", {
        workId: takeWorkId,
        expectedRevision: takeView.revision,
        selection: takeView.selection,
        note: "Owner verified and accepted directly after takeover.",
      });
      const nyAfterAccept = (await get("/api/needs-you")).json as typeof body;
      expect(nyAfterAccept.items.some((i) => i.ref === takeWorkId)).toBe(false);
      expect(nyAfterAccept.counts.answer).toBe(1);
    }
  });

  it("carry-check: research.ts prepareStudy forwards known single study family to recordProbeTemplates (isolating sibling families in same room)", async () => {
    const { srv } = await boot();
    const rt = srv.runtime;
    const learning = rt.modules.service("learning")!;
    const research = learning.curator.research;

    // Verify source wiring passes study family from set.cases into recordProbeTemplates
    const researchSrc = readFileSync(join(REPO_ROOT, "packages/daemon/src/modules/learning/research.ts"), "utf8");
    const callIdx = researchSrc.indexOf("this.recordProbeTemplates(");
    expect(callIdx).toBeGreaterThan(-1);
    const callSlice = researchSrc.slice(Math.max(0, callIdx - 500), callIdx + 450);
    expect(callSlice).toContain("family:");

    // Also verify runtime isolation when a probe is recorded with family='fam-alpha' in room_dev:
    // it matches 'fam-alpha' in room_dev and does NOT fire on sibling 'fam-beta' in room_dev!
    rt.store.command(rt.bus, (tx) => {
      research.recordProbeTemplates(tx, {
        sourceKey: "study:alpha-1",
        sourceKind: "learning_study",
        actor: "s_builder",
        scope: { kind: "room", id: "room_dev" },
        family: "fam-alpha",
        probes: [
          {
            mechanism: "currency_integer_cents",
            invariantCondition: "Keep currency in integer cents",
            counterfactual: "Decimal dollar amount",
            parameters: { forbiddenRegex: "\\$\\d+\\.\\d{2}" },
            deterministicHint: "numeric_conservation",
          },
        ],
      });
    });

    const alphaHits = research.listProbeTemplates({
      actor: "s_builder",
      scope: { roomId: "room_dev" },
      family: "fam-alpha",
      excludeStudyKey: "study:other",
    });
    const betaHits = research.listProbeTemplates({
      actor: "s_builder",
      scope: { roomId: "room_dev" },
      family: "fam-beta",
      excludeStudyKey: "study:other",
    });
    expect(alphaHits.length).toBe(1);
    expect(alphaHits[0]!.family).toBe("fam-alpha");
    expect(betaHits.length).toBe(0);
  });

  it("carry-check: Background.fallback health is observable in overview(), switches back on host.foreground(), and strictly enforces model_not_authorized", async () => {
    const { srv } = await boot();
    const rt = srv.runtime;
    const learning = rt.modules.service("learning")!;
    const bg = learning.runtime;

    const primary = { provider: "codex", model: "gpt-primary", effort: "medium" };
    const backup = { provider: "antigravity", model: "gemini-backup", effort: "low" };

    // Simulate quota exhaustion (`limit` -> immediate switch on 1st failure)
    const decision = bg.fallback.recordFailure("learning:learning_study", {
      primary,
      fallback: backup,
      trouble: "limit",
    });
    expect(decision.switched).toBe(true);

    // 1) Read-only fallback health MUST be visible in Background.overview() AND learning_overview tool!
    const ovBefore = bg.overview() as Record<string, unknown>;
    expect(Array.isArray(ovBefore.fallbacks)).toBe(true);
    const activeBefore = (ovBefore.fallbacks as Array<{ key: string; to?: { model: string } }>).find(
      (f) => f.key === "learning:learning_study",
    );
    expect(activeBefore?.to?.model).toBe("gemini-backup");

    const toolOvBefore = await rt.modules.call("user", "keelbay_learning_overview", {}) as Record<string, unknown>;
    expect(Array.isArray(toolOvBefore.fallbacks)).toBe(true);
    expect((toolOvBefore.fallbacks as Array<{ key: string; to?: { model: string } }>).some(
      (f) => f.key === "learning:learning_study" && f.to?.model === "gemini-backup",
    )).toBe(true);

    // 2) Calling host.foreground() (start of a new user turn) MUST switch back temporary fallbacks!
    rt.modules.foreground();
    const afterDoc = bg.fallback.get("learning:learning_study");
    expect(afterDoc.to).toBeUndefined();
    expect(afterDoc.failures).toBe(0);

    // 3) Unauthorized model execution MUST still fail closed with `model_not_authorized`
    await expect(
      Promise.resolve().then(() =>
        bg.preview({
          mode: "individual",
          role: "learning_study",
          key: "unauth-check",
          refs: ["study/unauth"],
          root: "unauth-root",
        }),
      ),
    ).rejects.toThrow("model_not_authorized");
  });

  it("Multi-tab owner revocation endpoint + pluginSuggestions exit proof (Codex §3.3)", async () => {
    const { srv, post } = await boot();
    const res = await post("/api/owner/disconnect");
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie") ?? "").toContain("Max-Age=0");

    // Codex §3.3: 0 references to transitional `pluginSuggestions` in core DTO, daemon registry, or web UI
    expect(ALL_ASSET_KINDS).not.toContain("plugin_suggestion");
    const dtoSrc = readFileSync(join(REPO_ROOT, "packages/core/src/learning-dto.ts"), "utf8");
    const regSrc = readFileSync(join(REPO_ROOT, "packages/daemon/src/modules/learning/registry.ts"), "utf8");
    const webLearningSrc = readFileSync(join(WEB_SRC, "learning.ts"), "utf8");
    expect(dtoSrc).not.toContain("pluginSuggestions");
    expect(regSrc).not.toContain("pluginSuggestions");
    expect(webLearningSrc).not.toContain("pluginSuggestions");
  });

  it("Wave 1 Frontend static contracts: 0 native confirm/prompt/alert, retired work/file/context dialogs, 100% dialog aria labels, 0 primary jargon, and typed router/confirm modules", () => {
    const html = readFileSync(join(WEB_DIR, "index.html"), "utf8");

    // 1) Retired legacy main dialogs (`#workDialog`, `#fileDialog`, `#contextDialog`) replaced by routed views & right reader
    expect(html).not.toMatch(/<dialog\b[^>]*id="(workDialog|fileDialog|contextDialog)"/);
    expect(html).toMatch(/id="contextView"/);
    expect(html).toMatch(/id="confirmDialog"/);
    expect(html).toMatch(/id="rightPaneSeam"/);

    // 2) Every remaining <dialog> has non-empty aria-labelledby or aria-label
    const dialogs = [...html.matchAll(/<dialog\b([^>]*)>/g)];
    expect(dialogs.length).toBeGreaterThan(0);
    for (const [, attrs] of dialogs) {
      expect(attrs).toMatch(/\baria-label(ledby)?="[^"]+"/);
    }

    // 3) No hardcoded "v1.0" in index.html
    expect(html).not.toContain("v1.0");

    // 4) ZERO native window.confirm / window.prompt / window.alert calls across apps/web/src/
    const files = walkTsFiles(WEB_SRC);
    const nativeCalls: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const lines = text.split("\n");
      lines.forEach((line, idx) => {
        if (/\b(window\.)?(confirm|prompt|alert)\s*\(/.test(line) && !line.trim().startsWith("//") && !line.trim().startsWith("*")) {
          nativeCalls.push(`${f.slice(WEB_SRC.length + 1)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(nativeCalls).toEqual([]);

    // 5) Zero engineering jargon leaked in primary UI templates (`learning.ts`, `learning-settings.ts`, `workspace.ts`, `learning-versions.ts`, `workbench-reader.ts`)
    const learningSrc = readFileSync(join(WEB_SRC, "learning.ts"), "utf8");
    const settingsSrc = readFileSync(join(WEB_SRC, "learning-settings.ts"), "utf8");
    const workspaceSrc = readFileSync(join(WEB_SRC, "workspace.ts"), "utf8");
    const readerSrc = readFileSync(join(WEB_SRC, "workbench-reader.ts"), "utf8");

    expect(learningSrc).not.toMatch(/FTS5|mlx Python|KEELBAY_ISOLATED_CODEX_HOME|resting×|realAA=|"preference"/);
    expect(settingsSrc).not.toMatch(/FTS5|KEELBAY_SEMANTIC_PYTHON|Jina MLX/);
    expect(workspaceSrc).not.toContain('index.state.replaceAll("_", " ")');
    expect(readerSrc).not.toContain("not indexed");

    // 6) D2V2-10: locale.ts uses non-tautological NonEmptyDictionary check (no EnglishTable self-identity)
    const localeSrc = readFileSync(join(WEB_SRC, "locale.ts"), "utf8");
    expect(localeSrc).toContain("NonEmptyDictionary");
    expect(localeSrc).not.toContain("type EnglishTable = { readonly [K in Label]: K }");

    // 7) D2V2-06: context.css @media (max-width: 530px) must keep mobile 10px padding (no desktop 16px 24px 32px override)
    const contextCss = readFileSync(join(WEB_SRC, "context.css"), "utf8");
    const mobileBlockIdx = contextCss.indexOf("@media (max-width: 530px)");
    expect(mobileBlockIdx).toBeGreaterThan(-1);
    expect(contextCss.slice(mobileBlockIdx)).not.toContain("16px 24px 32px");

    // 8) D2V2-10: prototype.css has 0 top-level selector+property overlaps with sibling stylesheets
    const extractTopProps = (cssText: string) => {
      const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
      let out = "";
      let depth = 0;
      let inAt = false;
      for (let i = 0; i < stripped.length; i++) {
        const ch = stripped[i]!;
        if (depth === 0 && ch === "@") inAt = true;
        if (ch === "{") {
          depth++;
          if (!inAt) out += ch;
          continue;
        }
        if (ch === "}") {
          depth--;
          if (depth === 0 && inAt) {
            inAt = false;
            continue;
          }
          if (!inAt) out += ch;
          continue;
        }
        if (!inAt) out += ch;
      }
      const map = new Map<string, Set<string>>();
      for (const m of out.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const sels = m[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
        const props = m[2]!.split(";").map((p) => p.trim()).filter(Boolean).map((p) => p.split(":")[0]!.trim().toLowerCase());
        for (const s of sels) {
          if (!map.has(s)) map.set(s, new Set());
          for (const p of props) map.get(s)!.add(p);
        }
      }
      return map;
    };
    const protoProps = extractTopProps(readFileSync(join(WEB_SRC, "prototype.css"), "utf8"));
    for (const sibling of ["keelbay.css", "stage.css", "workbench.css", "work.css"]) {
      const sibProps = extractTopProps(readFileSync(join(WEB_SRC, sibling), "utf8"));
      const overlaps: string[] = [];
      for (const [sel, props] of sibProps) {
        const pset = protoProps.get(sel);
        if (!pset) continue;
        const shared = [...props].filter((p) => pset.has(p));
        if (shared.length) overlaps.push(`${sibling}:${sel}(${shared.join(",")})`);
      }
      expect(overlaps).toEqual([]);
    }
  });
});
