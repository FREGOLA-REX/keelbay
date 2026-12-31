// Preserve padding and distinguish an empty label from no selected label.
export function displayKey(text: string) {
  return !text || text !== text.trim() || /["\\\x00-\x1f]/.test(text) ? JSON.stringify(text) : text;
}

// A missing header (a ragged row) is not an explicitly empty one.
// Number every series of a repeated-header table so Plot never merges
// two columns, including a literal name that looks like a generated label.
export function columnLabels(columns: string[]) {
  const names = columns.map(displayKey);
  return new Set(names).size === names.length ? names : names.map((name, i) => `${i + 1} · ${name}`);
}
