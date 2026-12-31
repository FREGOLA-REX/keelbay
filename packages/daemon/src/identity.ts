import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { put, usesFileInbox, type MemoryBus, type Session,type UnitOfWork } from "@keelbay/core";
import { credentialPath } from "@keelbay/mcp/local";
import type { IncomingMessage } from "node:http";

const secret = () => randomBytes(32).toString("hex");
const minute = 60_000;
const TTL = { code: 2 * minute, browser: 8 * 60 * minute, turn: 60 * minute };
const equal = (a: string | undefined, b: string) =>
  !!a && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function ownerKeyPath(home: string) {
  return join(home, "control", "owner.key");
}

function store(path: string, value: string) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid_credential_directory");
  const tmp = path + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(tmp, value, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** A native turn can receive only the explicit allow-list selected at dispatch.
 * Neither the approval nor its validation functions are serialized to the caller. */
export type TurnConsent = {
  readonly tools: readonly string[];
  current(): boolean;
  permits(input: Record<string, unknown>, toolName?: string): boolean;
};
// Fixed at launch for this credential only. This projection is a hint,
// never permission to execute a tool or mutate an assignment.
export type OmittedInputs = Readonly<Record<string, readonly string[]>>;
export type TurnScope = {
  readonly omitInputs?: OmittedInputs;
  readonly inlineOnly: boolean;
  current(): boolean;
  tools(): readonly string[];
  roomId: string;
  connected?: boolean;
};
type Credential = { scope?: TurnScope; agentPin?: string; consent?: TurnConsent; token: string; path: string; epoch: number; sessionId: string; expiresAt?: number; turn?: string; assignment?:string };

// A connection identifier is not a credential. Only the authenticated
// transport can supply it. Never put a token or pairing proof into storage.
export type ReaderConnection = { id: string; mayResume: boolean };
type Reader = ReaderConnection & { sessionId: string; epoch: number; expiresAt: number };

/** Static platform identity service. Files support local clients of the same OS account.
 * This is not an OS sandbox. Never give an untrusted session access to the control directory. */
export class Bindings {
  private readonly tokens = new Map<string, Credential>();
  private readonly root = secret();
  private readonly challenges = new Map<string,{commitment:string;expiresAt:number;target?: {sessionId:string;epoch:number}}>();
  private readonly readers = new Map<string, Reader>();
  private readonly browsers = new Map<string, { expiresAt: number; origin: string }>();
  private code?: { value: string; expiresAt: number };
  private readonly cookie: string;
  private active = false;
  constructor(
    private readonly bus: MemoryBus,
    private readonly home: string,
    private readonly daemon: string,
  ) {
    this.cookie = "keelbay_" + (new URL(daemon).port || "local");
  }

  start() {
    store(ownerKeyPath(this.home), this.root);
    this.active = true;
    this.refresh();
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.browsers.clear();
    this.readers.clear();
    this.challenges.clear();
    this.code = undefined;
    for (const id of [...this.tokens.keys()]) this.revoke(id);
    try {
      rmSync(ownerKeyPath(this.home), { force: true });
    } catch {
      /* ignore owner key cleanup fault during shutdown */
    }
  }

  owner(auth?: string) {
    return this.active && equal(auth, "Bearer " + this.root);
  }

  issue() {
    const code = { value: randomBytes(12).toString("base64url"), expiresAt: Date.now() + TTL.code };
    this.code = code;
    return { code: code.value, expiresAt: code.expiresAt };
  }

  connect(value: unknown, origin: string) {
    if (
      !this.active ||
      !this.code ||
      this.code.expiresAt <= Date.now() ||
      typeof value !== "string" ||
      !equal(value.trim(), this.code.value)
    )
      return;
    this.code = undefined;
    this.browserExplicitlyRevoked = false;
    const token = secret();
    for (const [key, session] of this.browsers) if (session.expiresAt <= Date.now()) this.browsers.delete(key);
    this.browsers.set(token, { origin, expiresAt: Date.now() + TTL.browser });
    return `${this.cookie}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${TTL.browser / 1000}`;
  }

  validUntil(req: IncomingMessage) {
    if (!this.active) return;
    if (req.headers.authorization) return this.owner(req.headers.authorization) ? Infinity : undefined;
    if (req.headers["sec-fetch-site"] !== "same-origin") return;
    const prefix = this.cookie + "=";
    const token = req.headers.cookie
      ?.split(/;\s*/)
      .find((x) => x.startsWith(prefix))
      ?.slice(prefix.length);
    const session = token && this.browsers.get(token);
    if (!session || session.expiresAt <= Date.now()) return;
    if (req.method !== "GET" && req.headers.origin !== session.origin) return;
    return session.expiresAt;
  }

  /** Live fail-closed check for long-lived SSE connections. */
  isOwnerStreamValid(req: IncomingMessage): boolean {
    return this.validUntil(req) !== undefined;
  }

  private readonly browserRevokeListeners = new Set<() => void>();
  private browserExplicitlyRevoked = false;

  /** True only after an explicit `POST /api/owner/disconnect` revocation (false after a fresh daemon restart). */
  get browserRevoked(): boolean {
    return this.browserExplicitlyRevoked;
  }

  /** Subscribe to browser-session revocation so active SSE streams close immediately across all tabs. */
  onRevokeBrowserSessions(cb: () => void) {
    this.browserRevokeListeners.add(cb);
    return () => {
      this.browserRevokeListeners.delete(cb);
    };
  }

  /** Revoke active paired browser sessions (used on logout/revocation) and return cookie-clearing header. */
  revokeBrowserSessions(): string {
    this.browserExplicitlyRevoked = true;
    this.browsers.clear();
    for (const cb of [...this.browserRevokeListeners]) {
      try {
        cb();
      } catch {
        // W10-DEFECT-08: Isolate listener exceptions so all SSE tabs close and cookie-clearing header always returns.
      }
    }
    return `${this.cookie}=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0`;
  }

  private revoke(key: string) {
    const credential = this.tokens.get(key);
    this.tokens.delete(key);
    if (credential) {
      try {
        rmSync(credential.path, { force: true });
      } catch {
        // W10-DEFECT-08: Isolate fs fault (e.g. EISDIR/EPERM) so token map deletion & revocation loops always finish.
      }
    }
  }
  private create(session: Session, turn?: string, assignment?:string, consent?: TurnConsent, agentPin?:string, scope?: TurnScope) {
    if (turn !== undefined && (typeof turn !== "string" || turn.trim().length === 0)) {
      throw new Error("invalid_turn_id");
    }
    const path = credentialPath(this.home, this.daemon, session.id, turn);
    if (!path) throw new Error("local_credential_required");
    const key = turn ?? session.id;
    if (this.tokens.has(key)) throw new Error("duplicate_credential");
    const token = secret();
    store(path, token);
    this.tokens.set(key, {
      token,
      path,
      epoch: session.bindingEpoch ?? 1,
      sessionId: session.id,
      turn,assignment,consent,agentPin,scope,
      expiresAt: turn ? Date.now() + TTL.turn : undefined,
    });
  }
  startTurn(session: Session, turn: string, assignment?:string, consent?: TurnConsent, agentPin?: string, scope?: TurnScope) {
    if (!this.active) throw new Error("identity_unavailable");
    if (typeof turn !== "string" || turn.trim().length === 0) throw new Error("invalid_turn_id");
    this.create(session, turn, assignment, consent, agentPin, scope);
  }
  turnScope(turn: string) {
    return this.tokens.get(turn)?.scope;
  }
  connectedTools(turn: string) {
    if (!this.active) return [];
    const credential = this.tokens.get(turn);
    if (!credential?.scope?.connected || !this.current(credential)) return [];
    return credential.scope.tools();
  }
  revokeTurns(actor: string) {
    for (const [key, value] of [...this.tokens]) if (value.turn !== undefined && value.sessionId === actor) this.revoke(key);
  }
  /** Recheck at invocation and again after asynchronous preparation of a result. */
  toolGuard(turn: string, name: string, body: Record<string, unknown>) {
    if (!this.active || !turn.trim()) return;
    const credential = this.tokens.get(turn);
    if (credential?.turn !== turn) return;
    const consent = credential.consent;
    if (!consent?.tools.includes(name) && name !== "keelbay_work_submit") return;
    return () => this.active && this.tokens.get(turn) === credential && this.current(credential) &&
      (!consent?.tools.includes(name) || (consent.current() && consent.permits(body, name)));
  }

  agentPin(turn: string) {
    return this.tokens.get(turn)?.agentPin ?? null;
  }
  assignment(turn:string){
    return this.tokens.get(turn)?.assignment;
  }
  endTurn(turn?: string) {
    if (turn && this.tokens.get(turn)?.turn === turn) this.revoke(turn);
  }

  private current(credential: Pick<Credential,"sessionId"|"epoch"|"expiresAt"|"scope">) {
    const s = this.bus.sessions.get(credential.sessionId);
    return (
      !!s &&
      !s.archivedAt &&
      s.communicationEnabled &&
      (s.bindingEpoch ?? 1) === credential.epoch &&
      (!credential.expiresAt || credential.expiresAt > Date.now()) &&
      (!credential.scope || credential.scope.current())
    );
  }

  private prune() {
    for (const [k,p] of this.challenges) if(p.expiresAt<=Date.now() || p.target && !this.current(p.target)) this.challenges.delete(k);
    for (const [k,cred] of this.readers) if(!this.current(cred))this.readers.delete(k);
  }

  challenge(commitment:string) {
    if (!this.active) throw Error("pairing_unavailable");
    this.prune();
    if (this.challenges.size>=32 || !/^[a-f0-9]{64}$/.test(commitment)) throw Error("pairing_unavailable");
    const code=randomBytes(9).toString("base64url");
    const expiresAt=Date.now()+TTL.code;
    this.challenges.set(code,{commitment,expiresAt});
    return {code,expiresAt};
  }

  confirm(tx:UnitOfWork,code:string,resolve:()=>{sessionId:string;epoch:number}) {
    if (!this.active) throw Error("pairing_unavailable");
    this.prune();
    const pending=this.challenges.get(code);
    if(!pending || pending.target)throw Error("pairing_unavailable");
    const target=resolve();
    if(!this.current(target)) throw Error("pairing_unavailable");
    put(tx,this.challenges,code,{...pending,target});
    // W10-DEFECT-07: Once a second reader challenge is confirmed for the same session,
    // monotonically revoke `mayResume` on any existing readers of that session (with tx rollback safety).
    const priorResume: Array<{ reader: Reader; prev: boolean }> = [];
    for (const reader of this.readers.values()) {
      if (reader.sessionId === target.sessionId && reader.mayResume) {
        priorResume.push({ reader, prev: reader.mayResume });
        reader.mayResume = false;
      }
    }
    if (priorResume.length > 0) {
      tx.rollback(() => {
        for (const item of priorResume) item.reader.mayResume = item.prev;
      });
    }
    return {...target,scope:"read_history",expiresAt:pending.expiresAt};
  }

  redeem(code:string,proof:string) {
    if (!this.active) throw Error("pairing_unavailable");
    this.prune();
    const entry=this.challenges.get(code);
    if(!entry || !equal(entry.commitment,createHash("sha256").update(proof).digest("hex"))) throw Error("pairing_unavailable");
    if(!entry.target) return {state:"waiting"};
    const token=secret();
    this.challenges.delete(code);
    const expiresAt=Date.now()+TTL.turn;
    // W10-DEFECT-07: Exclusivity checks BOTH active readers AND other confirmed pending challenges;
    // permanently clear `mayResume` on all pre-existing readers of this session so expiry never re-escalates.
    const mayResume = !this.otherReader(entry.target.sessionId);
    for (const existing of this.readers.values()) {
      if (existing.sessionId === entry.target.sessionId) existing.mayResume = false;
    }
    this.readers.set(token, { ...entry.target, expiresAt, id: randomUUID(), mayResume });
    return {state:"paired",...entry.target,expiresAt,token};
  }

  // An external reader can be paired to an existing native identity.
  // The provider of the session does not identify an active connection.
  hasExternalReader(sessionId: string): boolean {
    this.prune();
    for (const reader of this.readers.values()) if (reader.sessionId === sessionId) return true;
    for (const request of this.challenges.values()) if (request.target?.sessionId === sessionId) return true;
    return false;
  }

  readerAccess() {
    this.prune();
    const rows = new Map<string, { sessionId: string; connections: number; pending: number }>();
    const row = (sessionId: string) => {
      let entry = rows.get(sessionId);
      if (!entry) rows.set(sessionId, entry = { sessionId, connections: 0, pending: 0 });
      return entry;
    };
    for (const reader of this.readers.values()) row(reader.sessionId).connections++;
    for (const request of this.challenges.values()) if (request.target) row(request.target.sessionId).pending++;
    return [...rows.values()];
  }

  disconnect(sessionId:string) {
    for (const [k,c] of this.challenges) if(c.target?.sessionId===sessionId) this.challenges.delete(k);
    for (const [k,p] of this.readers) if(p.sessionId===sessionId)this.readers.delete(k);
  }

  private otherReader(id: string, except?: Reader) {
    for (const other of this.readers.values())
      if (other !== except && other.sessionId === id && this.current(other)) return true;
    const now = Date.now();
    for (const pending of this.challenges.values())
      if (pending.expiresAt > now && pending.target?.sessionId === id && this.current(pending.target)) return true;
    return false;
  }

  reader(id: string, auth?: string): ReaderConnection | undefined {
    if (!this.active || !auth?.startsWith("Bearer ")) return;
    const grant = this.readers.get(auth.slice(7));
    if (!grant || grant.sessionId !== id || !this.current(grant)) return;
    return { id: grant.id, mayResume: grant.mayResume && !this.otherReader(id, grant) };
  }

  refresh() {
    this.prune();
    if (!this.active) return;
    for (const [id, cred] of [...this.tokens]) {
      const s = this.bus.sessions.get(cred.sessionId);
      if (!this.current(cred) || (!cred.turn && (!s || !usesFileInbox(s)))) this.revoke(id);
    }
    for (const s of this.bus.sessions.values()) {
      if (s.archivedAt || !s.communicationEnabled || this.tokens.has(s.id)) continue;
      // Only registered inbox clients have a standing local connection. Native
      // launches receive one separate credential for the active turn.
      if (usesFileInbox(s)) this.create(s);
    }
  }

  accepts(id: string, auth?: string, turn?: string) {
    const saved = this.tokens.get(turn ?? id);
    return (
      this.active &&
      !!saved &&
      saved.sessionId === id &&
      saved.turn === turn &&
      this.current(saved) &&
      equal(auth, "Bearer " + saved.token)
    );
  }
}
