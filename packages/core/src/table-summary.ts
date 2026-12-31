/** Explicit arithmetic on decoded delimited fields. No type guessing,
 * locale-dependent conversions, binary floating point or evaluation of cell text. */
export const TABLE_SUMMARY_LIMITS = { groups: 32, cells: 64, tokenLength: 64 } as const;

type Column = { name: string; index: number };
type Extreme = { value: string; row: number; ties: number };
type LabeledExtreme = Extreme & { labels?: { column: string; value: string }[] };
type Bound = { units: bigint; point: Extreme };
type Measure = {
  scale: number;
  sum: bigint;
  min?: Bound;
  max?: Bound;
  missing: number;
  invalid: number;
  firstMissing?: number;
  firstInvalid?: number;
};
type Group = { key: string[]; count: number; measures: Measure[] };

const factor = (places: number) => 10n ** BigInt(places);

function decimal(units: bigint, scale: number) {
  if (!scale) return String(units);
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  return (units < 0n ? "-" : "") + digits.slice(0, -scale) + "." + digits.slice(-scale);
}

function add(m: Measure, raw: string, row: number) {
  const value = raw.trim();
  if (!value) {
    m.firstMissing ??= row;
    m.missing++;
    return;
  }
  if (value.length > TABLE_SUMMARY_LIMITS.tokenLength || !/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    m.firstInvalid ??= row;
    m.invalid++;
    return;
  }
  if (m.invalid || m.missing) return; // Never publish a partial total.
  const dot = value.indexOf(".");
  const places = dot < 0 ? 0 : value.length - dot - 1;
  if (places > m.scale) {
    const by = factor(places - m.scale);
    m.sum *= by;
    if (m.min) m.min.units *= by;
    if (m.max) m.max.units *= by;
    m.scale = places;
  }
  const parsed = BigInt(dot < 0 ? value : value.replace(".", ""));
  const units = places === m.scale ? parsed : parsed * factor(m.scale - places);
  m.sum += units;
  if (!m.min || units < m.min.units) m.min = { units, point: { value, row, ties: 1 } };
  else if (units === m.min.units) m.min.point.ties++;
  if (!m.max || units > m.max.units) m.max = { units, point: { value, row, ties: 1 } };
  else if (units === m.max.units) m.max.point.ties++;
}

// A filtered viewer supplies original indexes in source order. Range limits
// are all-or-nothing. Never turn a prefix of a large table into a total.
export function summarizeTable(
  rows: readonly (readonly string[])[], columns: readonly Column[], by: readonly number[],
  selection?: readonly number[], labels?: readonly Column[],
) {
  const groups = new Map<string, Group>();
  for (const i of selection ?? rows.keys()) {
    const row = rows[i]!;
    const key = by.map(c => row[c]!);
    const identity = JSON.stringify(key);
    let group = groups.get(identity);
    if (!group) {
      if (groups.size >= TABLE_SUMMARY_LIMITS.groups ||
          (groups.size + 1) * columns.length > TABLE_SUMMARY_LIMITS.cells) return;
      group = { key, count: 0, measures: columns.map(() => ({ scale: 0, sum: 0n, invalid: 0, missing: 0 })) };
      groups.set(identity, group);
    }
    group.count++;
    for (let c = 0; c < columns.length; c++) add(group.measures[c]!, row[columns[c]!.index]!, i + 1);
  }
  // Resolve only the winning rows. Tied values keep the first source
  // record, including its unmodified identifiers and whitespace.
  function extreme({ point }: Bound): LabeledExtreme {
    if (!labels?.length) return point;
    const source = rows[point.row - 1]!;
    return { ...point, labels: labels.map(({ name, index }) => ({ column: name, value: source[index]! })) };
  }
  return Array.from(groups.values(), ({ key, count, measures }) => ({
    key, count,
    values: measures.map((m, i) => {
      const column = columns[i]!.name;
      return m.missing || m.invalid
        ? { column, missing: m.missing, invalid: m.invalid, firstMissing: m.firstMissing, firstInvalid: m.firstInvalid }
        : { column, sum: decimal(m.sum, m.scale), min: extreme(m.min!), max: extreme(m.max!) };
    }),
  }));
}
