/** Synchronous local mutations are reversible until the outer writer commits. */
export interface UnitOfWork {
  readonly writer: string;
  check(): void;
  rollback(action: () => void): void;
  afterCommit(action: () => void): void;
}

export function remember<T extends object>(tx: UnitOfWork | undefined, target: T) {
  if (!tx) return;
  const previous = structuredClone(target);
  tx.rollback(() => {
    for (const key of Object.keys(target)) Reflect.deleteProperty(target, key);
    // Restore data slots without invoking inherited setters. An array's
    // length is its own non-enumerable property, including trailing holes.
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(previous));
  });
}

export function put<K, V>(tx: UnitOfWork, map: Map<K, V>, key: K, value: V) {
  tx.check();
  const existed = map.has(key);
  const previous = map.get(key);
  tx.rollback(() => {
    if (existed) map.set(key, previous!);
    else map.delete(key);
  });
  map.set(key, value);
}
