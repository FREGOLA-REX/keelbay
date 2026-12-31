/** Local display preferences are optional. A missing, corrupt or disabled
 * browser store must never prevent pairing or using an existing workspace. */
type Key = "keelbay.appearance" | "keelbay.language" | "keelbay.hidden" | "keelbay.rightPaneWidth";

export function readPreference(key: Key) {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

export function writePreference(key: Key, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function hiddenMessages(): Set<string> {
  try {
    const ids: unknown = JSON.parse(readPreference("keelbay.hidden") ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === "string"));
  } catch {
    // Keep the invalid preference intact until the next explicit hide.
  }
  return new Set();
}
