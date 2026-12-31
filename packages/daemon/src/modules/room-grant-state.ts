import { randomUUID } from "node:crypto";
import type { RoomAutoView } from "@keelbay/core";
import {
  grantEpochs,
  type Binding,
  type Grant,
  type GrantEpochs,
  type GrantProvenance,
  type RoomAccessState,
} from "./host-contract.js";

export function buildGrant(
  roomId: string,
  binding: Binding,
  same: Grant | undefined,
  roles: { delegate: boolean; auto: boolean; accept: boolean },
  codex: Grant["codex"] | undefined,
  provenance: GrantProvenance | undefined,
  revokeSupport = false,
): Grant {
  const prevEpochs = grantEpochs(same);
  const epochs: GrantEpochs = {
    ...(roles.delegate ? { delegate: same?.delegate && prevEpochs.delegate ? prevEpochs.delegate : randomUUID() } : {}),
    ...(roles.auto ? { auto: same?.auto && prevEpochs.auto ? prevEpochs.auto : randomUUID() } : {}),
    ...(roles.accept ? { accept: same?.accept && prevEpochs.accept ? prevEpochs.accept : randomUUID() } : {}),
    support: revokeSupport ? randomUUID() : (prevEpochs.support ?? randomUUID()),
  };
  const sameRoles = Boolean(
    same && same.delegate === roles.delegate && same.auto === roles.auto && same.accept === roles.accept,
  );
  const generation = epochs.delegate ?? (same && sameRoles && !revokeSupport ? same.generation : randomUUID());
  const roleRevision = same && sameRoles && !revokeSupport ? (same.roleRevision ?? same.generation) : randomUUID();
  return {
    roomId,
    ...binding,
    delegate: roles.delegate,
    auto: roles.auto,
    accept: roles.accept,
    generation,
    epochs,
    roleRevision,
    ...(provenance ? { provenance } : {}),
    ...(codex ? { codex } : {}),
  };
}

/** The close preview and the write transaction must refer to the same seats.
 * Custom permissions are changed only after explicit confirmation. */
export function rollbackSeats(view: RoomAutoView, target?: string) {
  const seats = view.mode === "custom" ? view.customDelegates :
    view.delegateSessionId ? [view.delegateSessionId] : [];
  return seats.filter((id) => id !== target);
}

// Receipt eviction affects replay only. The revision fence still rejects stale writes.
const receiptWindow = 64;
export function withReceipt(state: RoomAccessState, key: string, digest: string, result: Record<string, unknown>) {
  const receipt = { key, digest, result, at: new Date().toISOString() };
  return { ...state, requests: [...state.requests, receipt].slice(-receiptWindow) };
}
