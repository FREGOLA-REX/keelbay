import type { Catalog } from "./client.js";

type Tool = Catalog["tools"][number];
type Fields = Record<string, unknown>;
const entries = [
  { field: "items", key: "name", value: "text" },
  { field: "changeRequests", key: "ref", value: "reason" },
] as const;

const object = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);

// Some native tool wrappers lose object elements in arrays. A text entry
// is one explicit pair. Names and output refs do not contain '='. Preserve
// order, duplicates, the complete value and the distinction between [] and
// omission. The original schema and Work still validate the expanded call.
export class WorkEntries {
  private constructor(private readonly fields: readonly (typeof entries)[number][]) {}

  static from(schema: Fields) {
    const properties = schema.properties;
    const supported = entries.filter(({ field, key, value }) => {
      const list = object(properties) && properties[field];
      if (!object(list) || list.type !== "array" || !object(list.items)) return false;
      const { type, required, properties: item } = list.items;
      return type === "object" && Array.isArray(required) && required.length === 2 &&
        [key, value].every(k => required.includes(k) && object(item) && object(item[k]) && item[k].type === "string");
    });
    return supported.some(({ field }) => field === "items") ? new WorkEntries(supported) : undefined;
  }

  guide() {
    const pairs = this.fields.map(({ field, key, value }) => `${field}: ["${key}=${value}"]`);
    return "For text on this connection prefer " + pairs.join(" and, for corrections, ") +
      ". Use one string per entry. Substitute both sides. Only the first = separates them. Keep objects for structured results.";
  }

  project(tool: Tool): Tool {
    const { inputSchema } = tool;
    if (!object(inputSchema.properties)) return tool;
    const properties = { ...inputSchema.properties };
    for (const { field, key, value } of this.fields) {
      const original = properties[field];
      if (!object(original)) continue;
      const text = { type: "string", pattern: "^[^=]+=", description: `One ${key}=${value} pair. Only the first = separates the fields.` };
      properties[field] = { ...original, items: { anyOf: [text, original.items] } };
    }
    return { ...tool, inputSchema: { ...inputSchema, properties }, description: this.guide() + " " + tool.description };
  }

  expand(args: Fields): Fields {
    const expanded = { ...args };
    for (const { field, key, value } of this.fields) {
      const list = args[field];
      if (!Array.isArray(list)) continue;
      expanded[field] = list.map((entry: unknown) => {
        if (typeof entry !== "string") return entry;
        const split = entry.indexOf("=");
        if (split <= 0) return entry;
        return { [key]: entry.slice(0, split), [value]: entry.slice(split + 1) };
      });
    }
    return expanded;
  }
}
