import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialPath } from "./local.js";

const CATALOG_TIMEOUT_MS = 35_000;
const CATALOG_RETRY_MS = 2_000;

export type Catalog = {
  assignment?: string;
  reportsExecution?: boolean;
  allowed?: string[];
  revision?: string;
  modules: string[];
  tools: Array<{ name: string; description: string; readonly: boolean; inputSchema: Record<string, unknown> }>;
};

/** One local credential per connection. Authorization stays with the daemon. */
export class KeelbayClient {
  private readonly requestBaseUrl: string;
  private sessionId: string | undefined;
  private token?: string;
  private pending?: { code: string; expiresAt: number; proof: string };
  private pairing?: ReturnType<KeelbayClient["exchangePairing"]>;
  /** True for read-only pairing clients launched without an explicit `--session`. */
  get supportsPairing() {
    return !this.options.sessionId;
  }
  /** True only while a pairing client has not yet completed pairing with an active reader token. */
  get needsPairing() {
    return !this.options.sessionId && !(this.token && this.sessionId);
  }
  pair() {
    // MCP requests may overlap. One connection owns one proof exchange,
    // including the one-shot redemption following owner confirmation.
    return (this.pairing ??= this.exchangePairing().finally(() => {
      this.pairing = undefined;
    }));
  }
  private async exchangePairing() {
    if (!this.supportsPairing || !credentialPath(".", "" + this.baseUrl, "reader")) throw Error("local_pairing_only");
    if (this.token) {
      // Check the lease again following a disconnect or daemon restart.
      try {
        await this.http("GET", await this.agentPath("/tools"));
        return { state: "paired", sessionId: this.sessionId };
      } catch (error) {
        if (this.token) throw error;
      }
    }
    if (!this.pending || this.pending.expiresAt <= Date.now()) {
      const proof = randomBytes(32).toString("hex");
      const commitment = createHash("sha256").update(proof).digest("hex");
      const request = await this.http<{ code: string; expiresAt: number }>("POST", "/api/pair/request", { commitment });
      this.pending = { ...request, proof };
    }
    const { code, proof, expiresAt } = this.pending;
    const result = await this.http<{ state: string; token?: string; sessionId?: string; expiresAt?: number }>(
      "POST",
      "/api/pair/claim",
      { code, proof },
    );
    if (result.state === "paired" && result.token && result.sessionId) {
      this.token = result.token;
      this.sessionId = result.sessionId;
      this.pending = undefined;
      return { state: "paired", sessionId: result.sessionId, expiresAt: result.expiresAt };
    }
    return {
      state: "waiting",
      code,
      expiresAt,
      instructions:
        "Enter the code in Keelbay → Context → Pair a reader, choose the exact session, then call keelbay_pair again.",
    };
  }

  constructor(
    private readonly baseUrl: string,
    private readonly options: { sessionId?: string; turnRunId?: string; home?: string } = {},
  ) {
    // W21-DEFECT-04: Strip a canonical single trailing `/` for HTTP request concatenation
    // (matching `new URL(base).href` accepted by `credentialPath()`) without laundering multi-slash
    // invalid paths into `credentialPath()`.
    this.requestBaseUrl = baseUrl.endsWith("/") && !baseUrl.endsWith("//") ? baseUrl.slice(0, -1) : baseUrl;
    this.sessionId = options.sessionId;
    const file =
      options.sessionId &&
      credentialPath(
        options.home ?? process.env.KEELBAY_HOME ?? join(homedir(), ".keelbay"),
        baseUrl,
        options.sessionId,
        options.turnRunId,
      );
    if (file) {
      try {
        this.token = readFileSync(file, "utf8").trim();
      } catch {
        /* Unpaired clients cannot act as a session. */
      }
    }
  }

  private async agentPath(suffix: string) {
    return `/api/agent/${encodeURIComponent(await this.session())}${suffix}`;
  }

  private static waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async http<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    pinnedToken?: string,
  ): Promise<T> {
    const requestUrl = `${this.requestBaseUrl}${path}`;
    let isAgentEndpoint = false;
    if (path.startsWith("/api/agent/")) {
      try {
        const baseOrigin = new URL(this.requestBaseUrl);
        const targetUrl = new URL(requestUrl);
        isAgentEndpoint =
          targetUrl.origin === baseOrigin.origin && targetUrl.pathname.startsWith("/api/agent/");
      } catch {
        isAgentEndpoint = false;
      }
    }
    const token = isAgentEndpoint ? (pinnedToken ?? this.token) : undefined;
    let response: Response;
    try {
      response = await fetch(requestUrl, {
        method,
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          ...(this.options.turnRunId && isAgentEndpoint
            ? { "x-keelbay-turn": this.options.turnRunId }
            : {}),
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      });
    } catch (error) {
      throw new Error(
        `Keelbay daemon is not reachable at ${this.baseUrl} (${error instanceof Error ? error.message : error}). Start it with: npm run daemon:serve`,
      );
    }
    const text = await response.text();
    // W16-OBS-P3-01: Parse JSON safely before checking `!response.ok` so a non-JSON 401/error
    // body still clears pairing credentials instead of throwing SyntaxError early.
    let json: Record<string, unknown> | undefined;
    let parseError: unknown;
    if (text) {
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch (err) {
        parseError = err;
      }
    } else {
      json = {};
    }
    if (!response.ok) {
      if (this.supportsPairing && response.status === 401 && token && token === this.token) {
        this.token = undefined;
        this.sessionId = undefined;
      }
      const errCode = typeof json?.error === "string" ? json.error : undefined;
      if (path === "/api/pair/claim" && errCode === "pairing_unavailable") this.pending = undefined;
      throw new Error(errCode ?? `${response.status} ${path}`);
    }
    if (parseError) throw parseError;
    return (json ?? {}) as T;
  }

  async session() {
    if (!this.sessionId) throw new Error("Pair this client in Keelbay. A process ID cannot authorize a session.");
    return this.sessionId;
  }

  async catalog() {
    if (this.needsPairing) return this.http<Catalog>("GET", "/api/pair/catalog");
    try {
      return await this.http<Catalog>("GET", this.catalogPath());
    } catch (error) {
      if (error instanceof Error && error.message === "identity_required") {
        if (this.supportsPairing) return this.http<Catalog>("GET", "/api/pair/catalog");
        return { modules: [], tools: [] };
      }
      throw error;
    }
  }

  private catalogPath() {
    return `/api/agent/${encodeURIComponent(this.sessionId!)}/tools`;
  }

  async watchCatalog(revision: string, signal: AbortSignal, changed: () => Promise<void>) {
    // W16-DEFECT-02 + W21-DEFECT-03/05/06: Pin sessionId & token on entry, encode `?watch=`,
    // separate HTTP polling errors from `changed()` so revision advances ONLY after `changed()`
    // succeeds, invoke `changed()` at most once on `!stillPinned()` exit, and make retry sleep
    // abort-aware so shutdown exits immediately.
    const pinnedSessionId = this.sessionId;
    const pinnedToken = this.token;
    if (this.needsPairing || !pinnedSessionId || !pinnedToken) return;
    const pinnedPath = `/api/agent/${encodeURIComponent(pinnedSessionId)}/tools`;
    const stillPinned = () =>
      !signal.aborted && this.sessionId === pinnedSessionId && this.token === pinnedToken;
    let exitNotified = false;
    const notifyExitOnce = async () => {
      if (exitNotified || signal.aborted) return;
      exitNotified = true;
      await changed();
    };
    while (stillPinned()) {
      let next: { revision?: string };
      try {
        next = await this.http<{ revision?: string }>(
          "GET",
          pinnedPath + "?watch=" + encodeURIComponent(revision),
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]),
          pinnedToken,
        );
      } catch (error) {
        // An invalid session may never pick up a replacement credential.
        if (signal.aborted) return;
        if (
          !stillPinned() ||
          (error instanceof Error && (error.message === "identity_required" || error.message === "purpose_denied"))
        ) {
          await notifyExitOnce();
          return;
        }
        await KeelbayClient.waitAbortable(CATALOG_RETRY_MS, signal);
        if (!stillPinned()) {
          await notifyExitOnce();
          return;
        }
        continue;
      }
      if (!stillPinned()) {
        await notifyExitOnce();
        return;
      }
      if (!next.revision) return;
      if (next.revision !== revision) {
        try {
          await changed();
        } catch {
          if (signal.aborted || !stillPinned()) return;
          await KeelbayClient.waitAbortable(CATALOG_RETRY_MS, signal);
          if (!stillPinned()) {
            await notifyExitOnce();
            return;
          }
          continue;
        }
        revision = next.revision;
      }
    }
  }

  async invoke(name: string, args: unknown) {
    return this.http<unknown>(
      "POST",
      await this.agentPath(`/tools/${encodeURIComponent(name)}`),
      args,
    );
  }

  async room() {
    return this.http<RoomView>("GET", await this.agentPath("/room"));
  }
  async inbox(limit?: number) {
    return this.http<InboxView>("POST", await this.agentPath("/inbox"), { limit });
  }
  async send(input: {
    text: string;
    idempotencyKey?: string;
    to?: string[];
    /** Require a named recipient for any wake. The daemon checks the effective room route. */
    notify?: boolean | "addressed";
    roomId?: string;
    replyToMessageId?: string;
    artifactIds?: string[];
  }) {
    return this.http<SendView>("POST", await this.agentPath("/send"), input);
  }
  async artifactGet(input: { artifactId: string; writeTo?: string }) {
    return this.http<ArtifactGetView>("POST", await this.agentPath("/artifacts/get"), input);
  }
  async artifactPut(input: {
    path?: string;
    contentBase64?: string;
    name?: string;
    mime?: string;
    conversationId?: string;
  }) {
    return this.http<ArtifactPutView>("POST", await this.agentPath("/artifacts/put"), input);
  }
  async status(execution: "idle" | "running" | "waiting_human") {
    return this.http<{ execution: string; deliveries: Array<{ state: string }> }>(
      "POST",
      await this.agentPath("/status"),
      { execution },
    );
  }
}

export type RoomView = {
  you: { alias: string; name: string };
  rooms: Array<{
    roomId: string;
    title: string;
    wakeMode: string;
    coordinator: string | null;
    youAreCoordinator: boolean;
    work: { discover: boolean; delegate: boolean; plan: boolean; auto: boolean; accept: boolean };
    paused: boolean;
    rounds: string;
    members: Array<{
      alias: string;
      name: string;
      provider: string;
      host: string;
      execution: string;
      communicationEnabled: boolean;
      writable: boolean;
      workRestricted?: boolean;
      resultMayPrompt?: boolean;
      nativeInlineOnly?: boolean;
      isYou: boolean;
    }>;
    collaboration: string;
  }>;
};

export type InboxView = {
  items: Array<{
    deliveryId: string;
    messageId: string;
    traceId: string;
    conversationId: string;
    from: string;
    receivedAt: string;
    content: string;
  }>;
  remaining: number;
};

export type SendView = {
  message: { id: string; traceId: string; acceptanceRef?: { workId: string; id: string } };
  deliveries: Array<{ recipientSessionId: string; state: string; reason?: string }>;
};

export type ArtifactGetView = {
  artifactId: string;
  name: string;
  mime: string;
  byteSize: number;
  hash: string;
  version: number;
  contentBase64?: string;
  path?: string;
};

// Both MCP representations are derived from the same daemon receipt.
export const artifactReceipt = z.object({
  artifactId: z.string(),
  name: z.string(),
  byteSize: z.int().nonnegative(),
  hash: z.string(),
  version: z.int().positive(),
});
export type ArtifactPutView = z.infer<typeof artifactReceipt>;
