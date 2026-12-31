/** Comparison only. Keep the original name, room, version and registration
 * for display and selection. A normalized key never grants access. */
export const fileNameKey = (name: string) => name.normalize("NFKC").toLowerCase();
