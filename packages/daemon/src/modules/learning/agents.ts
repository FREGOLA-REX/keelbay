import { randomUUID } from "node:crypto";
import { put, type UnitOfWork } from "@keelbay/core";
import { z } from "zod";
import { fingerprint, selectionSchema } from "../catalog.js";
import { id, text, type Plugin, type AgentDirectory, requireThat } from "../host.js";
import { type AssetVersion } from "./asset-contract.js";
import { type Registry } from "./registry.js";
import type { IndividualChecks } from "./individual.js";

const target = { sessionId: id, epoch: z.int().positive() };
const source = { agentId: id, expectedRevision: z.int().positive() };
const profile = { name: text.max(72), description: text.max(320).optional() };
const selection = { versions: z.array(id).max(64) };
const revision = z.int().positive();
const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...profile, ...target, ...selection }),
  z.strictObject({ action: z.literal("follow"), ...source, ...target }),
  z.strictObject({ action: z.literal("fork"), ...profile, ...source, ...target, revision }),
  z.strictObject({ action: z.literal("adopt"), ...source, ...target, ...selection }),
  z.strictObject({ action: z.literal("restore"), ...source, revision }),
  z.strictObject({ action: z.literal("detach"), ...source, ...target }),
]);
type Operation = z.output<typeof operation>;
type Edition = { at: string; versions: string[]; from?: { agentId: string; revision: number } };
type Agent = { id: string; name: string; description?: string; history: Edition[] };
type Access = { grants: string[]; membership?: number; proof?: string };
type Entry = { version: string } & (
  | { status: "available" | "recheck"; access: Access }
  | { status: "permission" | "unavailable"; missing?: string[] }
);
type Plan = { actor: string; environment: string; entries: Entry[] };
// A pin names an immutable execution environment. Updating an Agent creates
// new pins. Detaching ends the whole binding, including its older pins.
type Pin = Plan & { id: string; generation: string; agentId: string; revision: number };
type Link = { pin?: string; generation: string; detachedVersions?: string[] };
const ref = (pin: Pin, version: string) => "agent:" + pin.id + ":" + version;
const owner = (actor: string) => actor === "user";

// The immutable execution facts remain authoritative for past work and
// independence checks. Only the optional agents module may authorize supply.
export class AgentHistory implements AgentDirectory {
  readonly profiles: Map<string, Agent>;
  readonly bindings: Map<string, Link>;
  readonly pins: Map<string, Pin>;
  constructor(private readonly registry: Registry) {
    const { store } = registry.host;
    this.profiles = store.records("agents.profiles");
    this.bindings = store.records("agents.bindings");
    this.pins = store.records("agents.pins");
  }
  environment(actor: string) {
    const s = this.registry.host.bus.sessions.get(actor);
    return s && this.registry.environment(s);
  }
  active(actor: string, frozen?: string) {
    const key = frozen ?? this.bindings.get(actor)?.pin;
    const p = key && this.pins.get(key);
    // A disabled reader missed the edition review. Re-enabling communication
    // must not enroll it on either an obsolete or an unreviewed edition.
    if (p && !frozen && this.profiles.get(p.agentId)?.history.length !== p.revision) return;

    if (
      p &&
      p.actor === actor &&
      p.generation === this.bindings.get(actor)?.generation &&
      p.environment === this.environment(actor)
    )
      return p;
  }
  // Reserve the exact version before checking live authority. Detaching
  // and disabling the optional module must not let a local successor take
  // this slot. Keep unrelated local methods and independent lookups intact.
  candidates(actor: string, key: string | null | undefined, mode: string) {
    const agents = this.registry.host.service<Agents>("agents");
    const live = agents && key !== null ? this.active(actor, key) : undefined;
    const pinned = key ? this.pins.get(key) : live;
    if (key && pinned?.actor !== actor) return;
    const result = new Map<
      string,
      { value: AssetVersion; grants: string[]; authority: string; valid: () => boolean }
    >();
    if (!pinned) return result;
    const conflict = this.registry.conflictsFor(actor);
    for (const item of pinned.entries) {
      if (item.status !== "available") continue;
      const value = this.registry.version(item.version);
      if (!value) return;
      if (value.mode !== mode) continue;
      result.set(value.assetId, {
        value,
        grants: item.access.grants,
        authority: ref(pinned, value.id),
        valid: () => !!agents && live === pinned && agents.valid(pinned, item, value) && !conflict(value),
      });
    }
    return result;
  }
  pin(actor: string) {
    return this.active(actor)?.id;
  }
  /** True when `actor` explicitly detached/removed `versionId` and has not re-mounted it (`v1.1.1-check`). */
  isDetachedVersion(actor: string, versionId: string): boolean {
    const link = this.bindings.get(actor);
    if (!link?.detachedVersions?.length) return false;
    return link.detachedVersions.includes(versionId);
  }
  attribution(id: string) {
    const p = this.pins.get(id);
    if (p) return { agentId: p.agentId, revision: p.revision, name: this.profiles.get(p.agentId)?.name };
  }
}
export class Agents {
  private readonly history: AgentHistory;
  constructor(private readonly registry: Registry) {
    this.history = registry.agentHistory;
  }
  private current(id: string, revision: number) {
    const a = this.history.profiles.get(id);
    requireThat(a && a.history.length === revision, "stale_revision");
    return a;
  }
  private checkTarget(actor: string, epoch: number) {
    const s = this.registry.host.bus.sessions.get(actor);
    requireThat(s && (s.bindingEpoch ?? 1) === epoch && this.history.environment(actor), "session_changed");
    return s;
  }
  private member(v: AssetVersion, actor: string) {
    if (v.scope.kind !== "room") return;
    const m = this.registry.host.member(v.scope.id!, actor);
    return m && m.historyScope !== "none" ? (m.membershipEpoch ?? 1) : 0;
  }
  private replay(version: string, actor: string, environment: string, { membership, grants }: Access) {
    return {
      source: version,
      actor,
      environment,
      membership,
      grants,
      epoch: this.registry.host.bus.sessions.get(actor)!.bindingEpoch ?? 1,
    };
  }
  source(actor: string, epoch: number, version: string) {
    this.checkTarget(actor, epoch);
    const r = this.registry,
      p = this.history.active(actor);
    requireThat(p && p.entries.some((e) => e.version === version), "method_unavailable");
    const e = this.prepare(actor, [version]).entries[0];
    const grant = e?.status === "permission" && e.missing?.[0];
    requireThat(grant, "refresh_required");
    const v = r.version(version)!;
    const selection = selectionSchema.parse({
      refs: [r.context.ownerReference(grant)],
      recipient: actor,
      allowLearning: true,
      projectId: v.scope.kind === "project" ? v.scope.id : undefined,
      objective: "Continue " + this.history.profiles.get(p.agentId)!.name + " · " + v.topic,
      expiresAt: v.expiresAt,
    });
    return { selection, ...r.context.preview(selection).view };
  }
  recheck(actor: string, epoch: number, version: string, cases: string[]) {
    this.checkTarget(actor, epoch);
    const p = this.history.active(actor);
    const replay = this.registry.host.service<IndividualChecks>("individual")?.replay;
    requireThat(p && replay && p.entries.some((e) => e.version === version), "method_unavailable");
    const entry = this.prepare(actor, [version]).entries[0];
    requireThat(entry?.status === "recheck", "refresh_required");
    return replay.recheck(this.replay(version, actor, p.environment, entry.access), cases);
  }
  private prepare(actor: string, versions: string[]): Plan {
    const r = this.registry,
      environment = this.history.environment(actor);
    requireThat(environment, "session_changed");
    // Resolve permissions by original, never by query, title or similarity.
    // Multiple grants for an original are not interchangeable after approval.
    let originals: Map<string, string[]> | undefined;
    const conflict = r.conflictsFor(actor);
    const entries = versions.map((version): Entry => {
      const v = r.version(version);
      if (!v || !r.portable(v) || conflict(v)) return { version, status: "unavailable" };
      const membership = this.member(v, actor);
      const direct = v.readers.some((t) => t.id === actor);
      const grants = direct
        ? r.liveGrants(v)
        : v.support.flatMap(
            (key) =>
              ((originals ??= r.context.learningGrants(actor)).get(key) ?? []).find((id) => {
                try {
                  const source = r.source(id);
                  return (
                    !source.parents.length && source.projectId === (v.scope.kind === "project" ? v.scope.id : undefined)
                  );
                } catch (err) {
                  r.runtime.recordDiag("agents_prepare_grant", err);
                  return false;
                }
              }) ?? [],
          );
      if (membership === 0) return { version, status: "permission" };
      const claimSupported = (origins: Set<string>) =>
        v.claims?.length
          ? v.claims.every((c) => c.support.some((key) => origins.has(key)))
          : v.independentSupport
            ? v.support.some((key) => origins.has(key))
            : v.support.every((key) => origins.has(key));
      const matchedOrigins = new Set(grants.map((g) => r.source(g).origin));
      if (!claimSupported(matchedOrigins))
        return {
          version,
          status: "permission",
          missing: r.liveGrants(v).filter((id) => {
            const origin = r.source(id).origin;
            return !matchedOrigins.has(origin);
          }),
        };
      const access: Access = { grants, membership };
      const ind = r.host.service<IndividualChecks>("individual");
      const requiresRecheck = v.mode === "individual" && !direct;
      if (requiresRecheck) {
        const replayCtx = this.replay(version, actor, environment, access);
        const proof = ind?.replay.proof(replayCtx) ?? r.curator.replay.hostRecheckProof(v, actor, environment);
        if (!proof) return { version, status: "recheck", access };
        access.proof = proof;
      }
      return { version, status: "available", access };
    });
    return { actor, environment, entries };
  }

  // Reader grants, source authority and protected examples are all live.
  // A new approval cannot silently replace an expired grant on an old pin.
  valid(p: Pin, e: Entry, v: AssetVersion) {
    if (e.status !== "available") return false;
    const r = this.registry;
    return r.host.checkOnce(e, () => {
      try {
        const { grants, membership, proof } = e.access;
        if (!r.portable(v) || membership !== this.member(v, p.actor)) return false;
        const sources = r.liveGrants(v, grants).map((g) => r.source(g));
        const origins = new Set(sources.map((s) => s.origin));
        const covered = v.claims?.length
          ? v.claims.every((c) => c.support.some((key) => origins.has(key)))
          : v.independentSupport
            ? v.support.some((key) => origins.has(key))
            : v.support.every((key) => origins.has(key));
        if (
          sources.some(
            (s) =>
              s.actor !== p.actor ||
              s.parents.length ||
              s.projectId !== (v.scope.kind === "project" ? v.scope.id : undefined),
          ) ||
          !covered
        )
          return false;
        const ind = r.host.service<IndividualChecks>("individual");
        if (v.mode !== "individual" || v.readers.some((t) => t.id === p.actor))
          return true;
        if (!proof) return false;
        const replayCtx = this.replay(v.id, p.actor, p.environment, e.access);
        return (
          ind?.replay.proof(replayCtx, proof) === proof ||
          r.curator.replay.hostRecheckProof(v, p.actor, p.environment, proof) === proof
        );
      } catch (err) {
        r.runtime.recordDiag("agents_valid", err);
        return false;
      }
    });
  }
  original(resource: string) {
    const [, key, version] = resource.split(":");
    const p = key && this.history.pins.get(key);
    if (
      p &&
      version &&
      resource === ref(p, version) &&
      p.entries.some((e) => e.version === version && e.status === "available")
    )
      return this.registry.version(version);
  }
  private liveEntry(p: Pin, v: AssetVersion) {
    const entry = p.entries.find((e) => e.version === v.id);
    return !!entry && this.valid(p, entry, v);
  }
  // An original reader may have encountered the same bytes before creating
  // an identity. Only the current selection or an exact authority carried by
  // this lineage can justify that historical contact. Never scan old pins
  // for permission, or turn historical access into a new supply.
  coversOriginal(v: AssetVersion, actor: string, sources: readonly string[]) {
    const current = this.history.active(actor);
    if (current && this.liveEntry(current, v)) return true;
    return sources.some((source) => {
      if (!source.startsWith("agent:") || !source.endsWith(":" + v.id)) return false;
      const key = source.split(":")[1];
      const pin = key && this.history.active(actor, key);
      return !!pin && source === ref(pin, v.id) && this.liveEntry(pin, v);
    });
  }
  allows(resource: string, actor: string, roomId?: string) {
    const [, key, version] = resource.split(":");
    const p = key && this.history.pins.get(key);
    if (!p || !version || resource !== ref(p, version) || !this.history.active(p.actor, key)) return false;
    const v = this.registry.version(version);
    if (!v || !this.liveEntry(p, v)) return false;
    if (v.scope.kind === "room" && roomId && v.scope.id !== roomId) return false;
    if (actor === p.actor || (!this.history.isDetachedVersion(actor, version) && v.readers.some((t) => t.id === actor))) return true;
    const target = this.history.candidates(actor, undefined, v.mode)?.get(v.assetId);
    return target?.value.id === version && target.valid();
  }
  overview() {
    const r = this.registry;
    return {
      agents: [...this.history.profiles.values()].map((a) => ({ ...a, revision: a.history.length })),
      bindings: [...this.history.bindings.keys()].flatMap((actor) => {
        const p = this.history.active(actor);
        if (!p) return [];
        const current = this.prepare(
          actor,
          p.entries.map((e) => e.version),
        );
        const entries = p.entries.map((e, index) => {
          const v = r.version(e.version);
          const next = current.entries[index]!;
          const active = e.status === "available" && v && next.status === "available" && this.valid(p, e, v);
          const trial =
            next.status === "recheck"
              ? r.host
                  .service<IndividualChecks>("individual")
                  ?.replay.latest(this.replay(e.version, actor, p.environment, next.access))
              : undefined;
          return {
            version: e.version,
            status: active ? "available" : next.status === "available" ? "ready" : next.status,
            canReview: next.status === "permission" && !!next.missing?.length,
            trial,
          };
        });
        return [{ sessionId: actor, agentId: p.agentId, revision: p.revision, entries }];
      }),
      options: r.agentOptions(),
    };
  }
  private plan(i: Operation) {
    const r = this.registry;
    const prior = i.action === "create" ? undefined : this.current(i.agentId, i.expectedRevision);
    if ("name" in i)
      requireThat(
        ![...this.history.profiles.values()].some((a) => a.name.toLowerCase() === i.name.toLowerCase()),
        "agent_name_in_use",
      );
    const current = "sessionId" in i ? this.history.active(this.checkTarget(i.sessionId, i.epoch).id) : undefined;
    if (i.action === "adopt" || i.action === "detach")
      requireThat(current && current.agentId === prior?.id, "binding_changed");
    else if (current)
      requireThat((i.action === "follow" || i.action === "fork") && current.agentId === prior?.id, "already_bound");
    const update = i.action === "adopt" || i.action === "restore";
    const base = prior?.history[("revision" in i ? i.revision : prior.history.length) - 1];
    requireThat(!prior || base, "stale_revision");
    const versions = "versions" in i ? [...i.versions].sort() : (base?.versions ?? []);
    if ("versions" in i) {
      const kept = new Set(base?.versions);
      const slots = new Set<string>();
      for (const id of versions) {
        const v = r.version(id);
        requireThat(
          v && r.portable(v) && (kept.has(id) || (r.usable(v) && v.readers.some((t) => t.id === i.sessionId))),
          "version_unavailable",
        );
        const slot = r.slot(v);
        requireThat(!slots.has(slot), "conflicting_asset");
        slots.add(slot);
      }
      requireThat(new Set(versions.map((id) => r.version(id)!.assetId)).size === versions.length, "conflicting_asset");
    }
    if (update)
      requireThat(fingerprint(versions) !== fingerprint(prior!.history.at(-1)!.versions), "unchanged_selection");
    const actors = update
      ? [...this.history.bindings.keys()].filter((a) => this.history.active(a)?.agentId === prior!.id).sort()
      : i.action === "detach"
        ? []
        : [i.sessionId];
    const targets = actors.map((actor) => this.prepare(actor, versions));
    const preview = fingerprint([
      i,
      prior?.history.length,
      targets,
      versions,
      [...new Set([...actors, ...("sessionId" in i ? [i.sessionId] : [])])].map((a) => this.history.bindings.get(a)),
      r.host.store.provenance.epoch,
    ]);
    return { preview, prior, versions, targets };
  }
  preview(i: Operation) {
    const { preview, targets } = this.plan(i);
    return {
      preview,
      targets: targets.map((t) => ({
        sessionId: t.actor,
        entries: t.entries.map(({ version, status }) => ({ version, status })),
      })),
    };
  }
  private save<T>(tx: UnitOfWork, name: string, map: Map<string, T>, key: string, value: T) {
    this.registry.host.store.putRecord(tx, "agents." + name, key, value);
    put(tx, map, key, value);
  }
  private storedPinOrActive(actor: string): Pin | undefined {
    const link = this.history.bindings.get(actor);
    return (link?.pin ? this.history.pins.get(link.pin) : undefined) ?? this.history.active(actor);
  }
  apply(i: Operation, digest: string) {
    const { host } = this.registry;
    return host.store.command(host.bus, (tx) => {
      const { prior, versions, targets, preview } = this.plan(i);
      requireThat(preview === digest, "preview_changed");
      const at = new Date().toISOString();
      const a: Agent =
        "name" in i ? { id: randomUUID(), name: i.name, description: i.description, history: [] } : { ...prior! };
      if (i.action === "detach") {
        // dag-ui / v1.1.1-check: Accumulate detached versions on the binding link so detaching an Agent
        // closes room/inherited fallback supply until explicit re-mount, even across subsequent unrelated bindings.
        const before = this.storedPinOrActive(i.sessionId);
        const priorDetached = this.history.bindings.get(i.sessionId)?.detachedVersions ?? [];
        const detachedVersions = [...new Set([...priorDetached, ...(before ? before.entries.map((e) => e.version) : [])])];
        this.save(tx, "bindings", this.history.bindings, i.sessionId, {
          generation: randomUUID(),
          ...(detachedVersions.length ? { detachedVersions } : {}),
        });
        host.clearSupplyCache();
      }
      else {
        if (i.action !== "follow") {
          const from = "revision" in i ? { agentId: i.agentId, revision: i.revision } : undefined;
          a.history = [...a.history, { versions, from, at }];
        }
        for (const plan of targets) {
          const before = this.storedPinOrActive(plan.actor);
          if (i.action === "follow" && before && fingerprint(before.entries) === fingerprint(plan.entries))
            return { agentId: a.id, revision: a.history.length };
          const generation = before?.generation ?? randomUUID();
          const p: Pin = { ...plan, id: randomUUID(), generation, agentId: a.id, revision: a.history.length };
          this.save(tx, "pins", this.history.pins, p.id, p);
          // v1.1.1-check: Preserve historical `detachedVersions` (plus any versions dropped from `before.entries`)
          // minus versions explicitly mounted in the new pin so attaching an empty/unrelated Agent B never resurrects them.
          const mountedNow = new Set(p.entries.filter((e) => e.status === "available").map((e) => e.version));
          const priorDetached = this.history.bindings.get(p.actor)?.detachedVersions ?? [];
          const removedFromPrior = before ? before.entries.map((e) => e.version).filter((vid) => !mountedNow.has(vid)) : [];
          const nextDetached = [...new Set([...priorDetached, ...removedFromPrior])].filter((vid) => !mountedNow.has(vid));
          this.save(tx, "bindings", this.history.bindings, p.actor, {
            pin: p.id,
            generation,
            ...(nextDetached.length ? { detachedVersions: nextDetached } : {}),
          });
          host.clearSupplyCache();
          for (const e of p.entries)
            if (e.status === "available")
              host.store.provenance.link(tx, ref(p, e.version), [
                e.version,
                ...e.access.grants.map((g) => "grant:" + g),
                ...(e.access.proof ? [e.access.proof] : []),
              ]);
        }
        // Resolve the old binding generation against the pre-change head.
        if (i.action !== "follow") this.save(tx, "profiles", this.history.profiles, a.id, a);
      }
      host.bus.moduleChanged("agents", a.id);
      return { agentId: a.id, revision: a.history.length };
    });
  }
}

export const agents: Plugin = {
  name: "agents",
  requires: ["learning"],
  install(host) {
    const service = new Agents(host.service<Registry>("learning")!);
    host.provide(service);
    host.tool(
      "keelbay_agent_overview",
      "Inspect optional identities, independent branches and available methods.",
      z.strictObject({}),
      true,
      () => service.overview(),
      owner,
    );
    host.tool(
      "keelbay_agent_preview",
      "Check the exact selected edition and the impact for every session.",
      z.strictObject({ operation }),
      true,
      (_, i) => service.preview(i.operation),
      owner,
    );
    host.tool(
      "keelbay_agent_source",
      "Preview the next missing original using the current owner's reference. No grant or activation.",
      z.strictObject({ ...target, version: id }),
      true,
      (_, i) => service.source(i.sessionId, i.epoch, i.version),
      owner,
    );
    host.tool(
      "keelbay_agent_recheck",
      "Evaluate an inherited method on independent owner-labelled target cases under the local budget. Never enables it.",
      z.strictObject({ ...target, version: id, cases: z.array(id).min(3).max(96) }),
      false,
      (_, i) => service.recheck(i.sessionId, i.epoch, i.version, i.cases),
      owner,
    );
    host.tool(
      "keelbay_agent_apply",
      "Confirm this exact preview without changing history grants or native permissions.",
      z.strictObject({ operation, preview: id }),
      false,
      (_, i) => service.apply(i.operation, i.preview),
      owner,
    );
    return host.lineage((ref, actor, room) => service.allows(ref, actor, room), "agent");
  },
};
