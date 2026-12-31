import type { Membership, RoomAudience } from "@keelbay/core";
import { readableSeat } from "./room-grants.js";
import type { Host } from "./host.js";
import { fingerprint } from "./catalog-contract.js";
import type { Context } from "./context.js";

/** Shared membership rule for new room posts, existing history and search scopes.
 * A reader may also have an independent grant covering future posts. */
const historyEnabled = (member: Membership) => member.historyScope !== "none";

export function historyMember(host: Host, roomId: string, actor: string): Membership | undefined {
  const member = host.member(roomId, actor);
  if (!member || !historyEnabled(member)) return;
  return member;
}

/** Index once for a snapshot. Recompute for the destination inside the append transaction.
 * This never determines who to notify. Read access is still checked on every later read. */
export function roomAudiences(host: Host, rooms: string[]): Record<string, RoomAudience> {
  const byRoom = new Map(rooms.map(id => [id, new Map<string, number>()]));
  const { bus } = host;
  for (const m of bus.memberships) {
    const readers = byRoom.get(m.conversationId);
    if (!readers || !readableSeat(m) || !historyEnabled(m)) continue;
    const id = bus.participants.get(m.participantId)?.sessionId;
    if (id) readers.set(id, m.membershipEpoch ?? 1);
  }
  for (const { source, reader } of host.service<Context>("context")?.futureReaders() ?? []) {
    const readers = byRoom.get(source);
    if (readers && !readers.has(reader)) readers.set(reader, 0);
  }
  return Object.fromEntries([...byRoom].map(([roomId, seats]) => {
    const readers: RoomAudience["readers"] = [];
    for (const id of [...seats.keys()].sort()) {
      const session = bus.sessions.get(id);
      if (!session?.communicationEnabled || session.archivedAt) continue;
      readers.push({
        id, alias: session.alias, name: session.displayName,
        bindingEpoch: session.bindingEpoch ?? 1, membershipEpoch: seats.get(id)!,
      });
    }
    const revision = fingerprint([roomId, readers.map(r => [r.id, r.bindingEpoch, r.membershipEpoch])]);
    return [roomId, { revision, readers }];
  }));
}
