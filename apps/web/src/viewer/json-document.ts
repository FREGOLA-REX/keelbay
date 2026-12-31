import { jsonMembers, sameDecimal } from "@keelbay/core";

const native = JSON as JSON & {
  rawJSON?: (source: string) => object;
  isRawJSON?: (value: unknown) => boolean;
};

// Keep exact numbers distinct from quoted IDs. Only native branded JSON
// primitives qualify. An object with a rawJSON property is ordinary data.
export function originalNumber(value: unknown) {
  return native.isRawJSON?.(value) === true;
}

export function displayJson(text: string) {
  const raw = text.replace(/^\uFEFF/, "");
  let members = -1; // The reviver's final call is for the document itself.
  let requiresSource: boolean | undefined;
  const value = JSON.parse(raw, function (this: unknown, _key, value: unknown, context?: { source?: string }) {
    if (!Array.isArray(this)) members++;
    if (typeof value !== "number") return value;
    const token = context?.source;
    if (!token) {
      // Older engines do not provide primitive source text. Don't display
      // an unverifiable exponent, long decimal or identifier as rounded.
      requiresSource ??= /\d[eE][+-]?\d|\d[.\d]{15}/.test(raw);
      if (requiresSource || !Number.isFinite(value)) throw Error("unsafe_json_number");
      return value;
    }
    if (sameDecimal(token, value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
    if (!native.rawJSON) throw Error("unsafe_json_number");
    return native.rawJSON(token);
  });
  // In any object, repeated (including escaped) keys strictly reduce the
  // number of visible members. Never let the last one stand for the input.
  if (members !== jsonMembers(raw)) throw Error("duplicate_json_key");
  return value;
}
