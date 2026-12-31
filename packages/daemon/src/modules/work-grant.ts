import { grantEpochs, type GrantEpochs } from "./host-contract.js";
import type { Host } from "./host.js";
import type { Work } from "./model.js";

export function grantCeiling(w: Work): GrantEpochs {
  if (w.grantEpochs) return w.grantEpochs;
  return w.generation ? { delegate: w.generation, auto: w.generation, accept: w.generation } : {};
}

const unavailable = { delegate: false, auto: false, accept: false, historical: false };

/** Intersect the revision's ceiling with the current seat. Only an unchanged
 * support epoch can sustain history after a preset releases its delegate.
 * No dependency on an installed Work service, including during recovery. */
export function workAuthority(host: Pick<Host, "current" | "grant">, w: Work) {
  if (w.owner === "user") return { delegate: true, auto: true, accept: true, historical: true };
  const seat = w.ownerBinding;
  const grant = host.grant(w.roomId, w.owner);
  if (!grant || (seat && (seat.sessionId !== w.owner || !host.current(w.roomId, seat) ||
    grant.epoch !== seat.epoch || grant.membershipEpoch !== seat.membershipEpoch))) return unavailable;
  const ceiling = grantCeiling(w);
  const live = grantEpochs(grant);
  if (!ceiling.delegate) return unavailable;
  const delegate = grant.delegate && live.delegate === ceiling.delegate;
  const historical = delegate || (live.delegate !== ceiling.delegate &&
    !!ceiling.support && live.support === ceiling.support);
  return {
    delegate,
    auto: delegate && grant.auto && !!ceiling.auto && live.auto === ceiling.auto,
    accept: delegate && grant.accept && !!ceiling.accept && live.accept === ceiling.accept,
    historical,
  };
}
