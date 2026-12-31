/** Conditions act on decoded source fields, never inferred numbers, rendered
 * labels or normalized search text. Only source positions cross this boundary. */
export const TABLE_FILTER_LIMITS = { columns: 8, values: 12, length: 128 } as const;
export type TableCondition = { index: number; match?: "exact" | "prefix"; values: string[] };

export function selectTableRows(rows: readonly (readonly string[])[], where: readonly TableCondition[]) {
  const tests = where.map(({ index, match, values }) => {
    if (match === "prefix") return (row: readonly string[]) => values.some(v => row[index]!.startsWith(v));
    const allowed = new Set(values);
    return (row: readonly string[]) => allowed.has(row[index]!);
  });
  const result: number[] = [];
  for (let i = 0; i < rows.length; i++) if (tests.every(test => test(rows[i]!))) result.push(i);
  return result;
}
