import { randomUUID } from "node:crypto";
import { put } from "@keelbay/core";
import { z } from "zod";
import { type Host, requireThat } from "./host.js";
import {
  fingerprint,
  projectSchema,
  projectTrustPolicySchema,
  type AccessGrant,
  type Project,
  type ProjectTrustPolicy,
} from "./catalog-contract.js";

// A project revision pins Work. A link epoch pins the permission to
// consult a source. Keeping a link across a rename never pins old Work.
export class ProjectCatalog {
  constructor(
    private readonly host: Host,
    private readonly projects: Map<string, Project>,
    private readonly grants: Map<string, AccessGrant>,
    private readonly binding: (id: string) => string | undefined,
  ) {}
  project(input: z.infer<typeof projectSchema>) {
    const previous = input.projectId ? this.projects.get(input.projectId) : undefined;
    if (input.projectId) requireThat(previous && input.expectedRevision === previous.revision, "stale_revision");
    const sources = [...new Set(input.sources)];
    requireThat(
      sources.every((s) => this.binding(s)),
      "unavailable",
      404,
    );
    const project: Project = {
      id: input.projectId ?? randomUUID(),
      revision: (previous ? previous.revision : 0) + 1,
      title: input.title,
      // Renaming a project or moving unrelated files changes no existing
      // room authority. Removing and adding the same room creates a new link.
      linkedAt: Object.fromEntries(
        sources.map((key) => [
          key,
          previous && !previous.archived && previous.sources.includes(key)
            ? (previous.linkedAt?.[key] ?? previous.revision)
            : (previous ? previous.revision : 0) + 1,
        ]),
      ),
      sources,
      archived: !!input.archived,
      ...(previous && previous.trustPolicy ? { trustPolicy: previous.trustPolicy } : {}),
    };
    this.host.store.command(this.host.bus, (tx) => {
      let revokedAnyGrant = false;
      for (const grant of this.grants.values()) {
        if (
          grant.projectId !== project.id ||
          !["active", "offered"].includes(grant.state) ||
          (!project.archived && grant.sources.every((s) => sources.includes(s.source)))
        )
          continue;
        const revoked = { ...grant, state: "revoked" as const };
        this.host.store.putRecord(tx, "historyGrants", grant.id, revoked);
        put(tx, this.grants, grant.id, revoked);
        revokedAnyGrant = true;
      }
      let autoRevokedTrust = false;
      if (
        project.trustPolicy &&
        !project.trustPolicy.revokedAt &&
        (project.archived || project.trustPolicy.allowedSources.some((s) => !sources.includes(s)))
      ) {
        const nowIso = new Date().toISOString();
        project.trustPolicy = {
          ...project.trustPolicy,
          revokedAt: nowIso,
          updatedAt: nowIso,
          // W10-DEFECT-05: Keep revision monotonic and aligned with explicit revokeTrustPolicy().
          revision: project.trustPolicy.revision + 1,
        };
        autoRevokedTrust = true;
      }
      this.host.store.putRecord(tx, "projects", project.id, project);
      put(tx, this.projects, project.id, project);
      this.host.bus.moduleChanged("context", project.id);
      if (revokedAnyGrant || autoRevokedTrust) {
        tx.afterCommit(() => this.host.clearSupplyCache());
      }
    });
    const { linkedAt: _, ...view } = project;
    return view;
  }

  /** Controlled Project Trust Preset (`§6.4 #4`): explicit owner-declared policy with allowed/excluded sources,
   * target host sessions, bounded TTL, and one-click revoke. Mints standard `AccessGrant` rows inside ONE
   * SQLite tx so every read still passes `Catalog`/`Context` & logs in `access_history`. Joining a project
   * alone NEVER implicitly calls this or grants read access! */
  setTrustPolicy(input: z.output<typeof projectTrustPolicySchema>) {
    const project = this.projects.get(input.projectId);
    requireThat(project && !project.archived, "unavailable", 404);
    const expiresMs = Date.parse(input.expiresAt);
    requireThat(Number.isFinite(expiresMs) && expiresMs > Date.now(), "expired", 422);

    const excludedSet = new Set(input.excludedSources);
    const allowedSources = [...new Set(input.allowedSources)];
    const targetSessions = [...new Set(input.targetSessions)];

    // Excluded sensitive rooms/sessions ALWAYS win and must never overlap allowedSources.
    for (const src of allowedSources) {
      requireThat(!excludedSet.has(src), "excluded_source_conflict", 422);
      requireThat(project.sources.includes(src), "source_not_in_project", 422);
      requireThat(this.binding(src), "unavailable", 404);
    }

    const validTargets: { sessionId: string; epoch: number }[] = [];
    for (const sid of targetSessions) {
      const s = this.host.bus.sessions.get(sid);
      requireThat(s && !s.archivedAt && s.communicationEnabled && s.provider !== "reader", "target_session_unavailable", 404);
      validTargets.push({ sessionId: s.id, epoch: s.bindingEpoch ?? 1 });
    }

    const nowIso = new Date().toISOString();
    const updatedProject = this.host.store.command(this.host.bus, (tx) => {
      const liveProject = this.projects.get(input.projectId);
      requireThat(liveProject && !liveProject.archived, "unavailable", 404);
      const prev = liveProject.trustPolicy;
      const currentRev = prev?.revision ?? 0;
      // W10-DEFECT-04: Optimistic concurrency / CAS guard inside the write transaction.
      // First-time creation (`currentRev === 0`) accepts `expectedRevision === undefined || expectedRevision === 0`;
      // once a policy exists (active OR revoked), caller MUST supply the exact observed `expectedRevision`
      // so a delayed/stale request can NEVER silently resurrect grants after `revokeTrustPolicy()` or narrowing.
      if (input.expectedRevision !== undefined) {
        requireThat(input.expectedRevision === currentRev, "stale_revision", 409);
      } else {
        requireThat(currentRev === 0, "stale_revision", 409);
      }

      const policyId = prev?.id ?? `pt_${randomUUID().slice(0, 12)}`;
      const nextRev = currentRev + 1;
      const newGrantIds: string[] = [];

      // W20B-DEFECT-02: Revoke strictly grants owned by the previous trust policy's `grantIds`
      // (never prefix-match `g.request.startsWith("project_trust:")`, which collides with manual grants).
      const prevOwnedGrantIds = new Set(prev?.grantIds ?? []);
      for (const grantId of prevOwnedGrantIds) {
        const g = this.grants.get(grantId);
        if (!g || g.projectId !== liveProject.id || g.state !== "active") continue;
        const revoked = { ...g, state: "revoked" as const };
        this.host.store.putRecord(tx, "historyGrants", g.id, revoked);
        put(tx, this.grants, g.id, revoked);
      }

      // Mint explicit standard AccessGrants per target session so every read checks Catalog/Context & logs in access_history!
      for (const target of validTargets) {
        const grantSources = allowedSources.map((source) => ({
          source,
          sourceBinding: this.binding(source)!,
        }));
        const grantId = randomUUID();
        newGrantIds.push(grantId);
        const grant: AccessGrant = {
          id: grantId,
          sources: grantSources,
          recipient: target,
          projectId: liveProject.id,
          objective: input.objective ?? `Controlled project trust preset (${liveProject.title})`,
          createdAt: nowIso,
          expiresAt: input.expiresAt,
          oneTime: false,
          allowLearning: false,
          request: `project_trust:${policyId}:${nextRev}:${target.sessionId}`,
          selectionDigest: fingerprint(["project_trust/v1", policyId, nextRev, target, grantSources, input.expiresAt]),
          preview: `project_trust:${policyId}:${nextRev}`,
          state: "active",
        };
        this.host.store.putRecord(tx, "historyGrants", grant.id, grant);
        put(tx, this.grants, grant.id, grant);

        // Gate 6 Atomic Downgrade Fence consistency: if a `personal_team` room is shared to a non-member session
        // via a project trust preset, atomically downgrade it to `shared_boundary` inside THIS same transaction!
        for (const src of allowedSources) {
          const conv = this.host.bus.conversations.get(src);
          if (conv?.kind === "room" && conv.trustTopology === "personal_team" && !this.host.member(src, target.sessionId)) {
            this.host.downgradePersonalTeam(tx, src, "project_trust_policy_share");
          }
        }
      }

      const policy: ProjectTrustPolicy = {
        id: policyId,
        projectId: liveProject.id,
        allowedSources,
        excludedSources: [...excludedSet],
        targetSessions,
        expiresAt: input.expiresAt,
        ...(input.objective ? { objective: input.objective } : {}),
        grantIds: newGrantIds,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        revision: nextRev,
      };
      const nextProj: Project = { ...liveProject, trustPolicy: policy };
      this.host.store.putRecord(tx, "projects", nextProj.id, nextProj);
      put(tx, this.projects, nextProj.id, nextProj);
      this.host.bus.moduleChanged("context", nextProj.id);
      tx.afterCommit(() => this.host.clearSupplyCache());
      return nextProj;
    });
    return updatedProject.trustPolicy!;
  }

  /** One-click revoke for a project trust policy: atomically revokes policy + all issued AccessGrants and advances policy_epoch. */
  revokeTrustPolicy(projectId: string) {
    const project = this.projects.get(projectId);
    requireThat(project, "unavailable", 404);
    const policy = project.trustPolicy;
    requireThat(policy, "trust_policy_not_found", 404);
    const nowIso = new Date().toISOString();
    let revokedGrants = 0;
    const updated = this.host.store.command(this.host.bus, (tx) => {
      // W20B-DEFECT-02: Revoke strictly grants owned by `policy.grantIds` (never prefix-match `g.request`).
      const ownedGrantIds = new Set(policy.grantIds);
      for (const grantId of ownedGrantIds) {
        const g = this.grants.get(grantId);
        if (!g || g.projectId !== projectId || g.state !== "active") continue;
        const rev = { ...g, state: "revoked" as const };
        this.host.store.putRecord(tx, "historyGrants", g.id, rev);
        put(tx, this.grants, g.id, rev);
        revokedGrants += 1;
      }
      const nextPolicy: ProjectTrustPolicy = {
        ...policy,
        revokedAt: policy.revokedAt ?? nowIso,
        updatedAt: nowIso,
        revision: policy.revision + 1,
      };
      const nextProj: Project = { ...project, trustPolicy: nextPolicy };
      this.host.store.putRecord(tx, "projects", nextProj.id, nextProj);
      put(tx, this.projects, nextProj.id, nextProj);
      this.host.bus.moduleChanged("context", nextProj.id);
      tx.afterCommit(() => this.host.clearSupplyCache());
      return nextPolicy;
    });
    return { ...updated, revokedGrants, active: false };
  }

  getTrustPolicy(projectId: string) {
    const project = this.projects.get(projectId);
    requireThat(project, "unavailable", 404);
    const policy = project.trustPolicy;
    if (!policy) return { projectId, trustPolicy: null, active: false };
    const active = !project.archived && !policy.revokedAt && Date.parse(policy.expiresAt) > Date.now();
    return { projectId, trustPolicy: policy, active };
  }
  activeProject(projectId: string): Readonly<Pick<Project, "id" | "title" | "sources" | "revision">> | undefined {
    const project = this.projects.get(projectId);
    return project && !project.archived ? project : undefined;
  }
  projectBinding(source: string, projectId: string) {
    if (!this.inProject(source, projectId)) return;
    const p = this.projects.get(projectId)!;
    return { id: projectId, revision: p.linkedAt?.[source] ?? p.revision };
  }
  inProject(source: string, projectId?: string) {
    if (!projectId) return true;
    return !!this.activeProject(projectId)?.sources.includes(source);
  }
}
