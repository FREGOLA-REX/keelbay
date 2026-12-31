/** Work from a syntactically valid document. JSON.parse owns syntax and
 * decoding. Count member occurrences before duplicate keys collapse, and
 * optionally visit root keys and their value offsets without walking the
 * decoded object recursively or retaining its nested values. */
export function jsonMembers(text: string, root?: (key: string, offset: number) => void) {
  let depth = 0, members = 0;
  // Skip whole strings and escapes. A per-token RegExp match or a recursive
  // reviver on every array item is costly for multi-MiB ledger attachments.
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 123 || c === 91) depth++; // { [
    else if (c === 125 || c === 93) depth--; // } ]
    else if (c === 34) {
      const start = ++i;
      let escaped = false;
      while (i < text.length && text.charCodeAt(i) !== 34) {
        if (text.charCodeAt(i) === 92) { // backslash
          escaped = true;
          i++;
        }
        i++;
      }
      const end = i;
      while (text.charCodeAt(i + 1) <= 32) i++;
      if (text[i + 1] !== ":") continue;
      members++;
      if (depth === 1 && root) {
        i++;
        while (text.charCodeAt(i + 1) <= 32) i++;
        const key = escaped ? JSON.parse(text.slice(start - 1, end + 1)) : text.slice(start, end);
        root(key, i + 1);
      }
    }
  }
  return members;
}

// Compare the written decimal with the shortest decimal for the JS value.
// Ignore spelling (e.g. 2500e-2 and 25.0). Never expand exponents.
function decimal(text: string) {
  const e = text.search(/[eE]/);
  const mantissa = e < 0 ? text : text.slice(0, e);
  const point = mantissa.indexOf(".");
  const digits = mantissa.replace(/^[+-]/, "").replace(".", "");
  const first = digits.search(/[1-9]/);
  if (first < 0) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const fraction = point < 0 ? 0 : mantissa.length - point - 1;
  const exponent = e < 0 ? 0 : Number(text.slice(e + 1));
  const scale = exponent - fraction + (digits.length - end);
  return (text[0] === "-" ? "-" : "") + digits.slice(first, end) + "e" + scale;
}

/** Input must already be a decimal token. Binary arithmetic itself can
 * still be inexact: this is only a check for changing the displayed value. */
export function sameDecimal(text: string, value: number) {
  if (!Number.isFinite(value)) return false;
  const rendered = String(value);
  return text === rendered || decimal(text) === decimal(rendered);
}
