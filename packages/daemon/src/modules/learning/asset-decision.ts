import { requireThat } from "../host.js";
import type { z } from "zod";
import type { Asset, AssetVersion, Decision, decideAsset } from "./asset-contract.js";
import type { Registry } from "./registry.js";

export type AssetChange = { target: AssetVersion; action: Decision["action"] };

// Membership is derived from the adoption event. It is not a grant and
// never substitutes for any member's own evidence or qualification.
export function linkedMembers(assets:ReadonlyMap<string,Asset>,v:AssetVersion) {
  const adoption=assets.get(v.assetId)?.decisions.find(d=>d.version===v.id && d.action==="adopt");
  if(!adoption?.atomic || !adoption.batch)return [];
  const peers:AssetVersion[]=[];
  for(const asset of assets.values()){
    if(asset.id===v.assetId)continue;
    const linked=asset.decisions.find(d=>d.batch===adoption.batch && d.atomic);
    if(linked)peers.push(asset.versions.find(x=>x.id===linked.version)!);
  }
  return peers;
}

export function resolveDecision(registry:Registry, input:z.output<typeof decideAsset>) {
  const {together,...main}=input;
  const hasTogether=Boolean(together?.length);
  const commands=[main,...(together??[]).map(pin=>({...pin,action:main.action,reason:main.reason}))];
  const actions=commands.map(command=>resolveUnit(registry,command,hasTogether));
  const changes=actions.flatMap(a=>a.changes);
  const inputs=actions.flatMap(a=>a.members);
  const versions=new Set(inputs.map(v=>v.id));
  const assets=new Set(inputs.map(v=>v.assetId));
  requireThat(assets.size===inputs.length,"duplicate_asset",422);
  if(hasTogether)requireThat(inputs.every(v=>v.mode!=="memory"),"separate_memory_decision",422);
  for(const v of inputs){
    const peers=registry.linked(v);
    requireThat(peers.every(p=>versions.has(p.id)),"atomic_confirmation_required");
    if(["adopt","rollback","undo"].includes(main.action)){
      const current=registry.selectedVersion(v);
      requireThat(!current || registry.linked(current).every(p=>assets.has(p.assetId)),"atomic_confirmation_required");
    }
  }
  if(main.action==="undo" && hasTogether)
    requireThat(inputs.every(v=>v===inputs[0] || registry.linked(inputs[0]!).includes(v)),"different_adoption");
  if(main.action==="adopt" && hasTogether){
    // Dependencies on older selections cannot be made to disappear into
    // the same adoption, even transitively. The explicit reviewCheck pair
    // is validated independently against its projected roster.
    const dependencies=new Set(inputs.flatMap(v=>v.parents));
    for(const id of dependencies){
      const parent=registry.parent(id);
      requireThat(parent && !assets.has(parent.assetId),"linked_dependency",422);
      parent.parents.forEach(p=>dependencies.add(p));
    }
  }
  return {primary:actions[0]!.primary,changes,atomic:hasTogether && main.action==="adopt"};
}

// Resolve a single decision and any compulsory partner against one snapshot.
// The Registry is the sole writer and checks the projected state atomically.
function resolveUnit(registry: Registry, i: z.output<typeof decideAsset>, bundle:boolean) {
  const v = registry.pinned(i),
    peer = registry.partner(v);
  if (peer) {
    if (!i.companion) {
      // Preserve existing error contract when companion pin is omitted:
      // individual side without companion -> `joint_decision_required`;
      // team side without companion -> `joint_confirmation_required`.
      requireThat(v.mode === "team", "joint_decision_required");
      requireThat(false, "joint_confirmation_required");
    }
    requireThat(registry.pinned(i.companion) === peer, "joint_confirmation_required");
  } else {
    requireThat(!i.companion, "joint_confirmation_required");
  }
  const members = peer ? [v, peer] : [v];
  const targets = new Set(members.map((m) => m.assetId));
  const { action } = i;

  const restore = action === "undo";
  // The first adoption has no earlier version to select. Retire it
  // reversibly, retaining the same guarded restore path as a joint change.
  requireThat(
    !restore ||
      v.mode === "team" ||
      bundle ||
      v.kind === "skill" ||
      v.kind === "playbook" ||
      (v.kind === "method" && !!v.study),
    "team_version_required",
  );
  const activate = restore || action === "adopt" || action === "rollback";
  // Check against the same pre-change snapshot. Never split an already
  // deployed pair by adopting or restoring a standalone replacement.
  for (const m of members) {
    const status = registry.status(m),
      current = registry.selectedVersion(m);
    if (activate) {
      if (action === "adopt" && m.transferFrom && m.localMatches !== undefined) {
        const origin = registry.version(m.transferFrom);
        requireThat(origin && registry.status(origin) === "current", "transfer_unavailable");
      }
      const linked = current && registry.partner(current);
      requireThat(!linked || targets.has(linked.assetId), "joint_decision_required");
      requireThat(
        restore
          ? status === "current"
          : action === "adopt"
            ? status === "candidate" && m.baseline === current?.id
            : status === "retired" || (m.mode === "memory" && status === "disputed"),
        "invalid_decision",
      );
    }
    else if (action === "reject") requireThat(status === "candidate", "invalid_decision");
    else requireThat(!["withdrawn", "rejected"].includes(status), "invalid_decision");
  }
  const changes: AssetChange[] = [];
  for (const m of members) {
    const target = restore ? (m.baseline ? registry.version(m.baseline) : undefined) : m;
    if (restore && m.baseline)
      requireThat(
        target && target.assetId === m.assetId && registry.status(target) === "retired",
        "prior_version_unavailable",
      );

    changes.push({ target: target ?? m,
      action: action === "undo" ? (target ? "rollback" : "retire") : action,
    });
  }
  return { primary: v, changes, members };
}
