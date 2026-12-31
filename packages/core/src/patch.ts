// One structural reader for publication and review. No filesystem access,
// patch application or assumptions about which revision the sender used.
export type PatchRow = { raw: string; before?: number; after?: number };
export type PatchFile = {
  git: boolean;
  from: string;
  to: string;
  headers: string[];
  rows: PatchRow[];
  added: number;
  removed: number;
  kind: "text" | "binary" | "metadata";
};

const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const metadata = /^(?:index |(?:new|deleted) file mode |(?:old|new) mode |(?:dis)?similarity index |(?:rename|copy) (?:from|to) )/;
const fileMode = /^(?:100644|100755|120000|160000)$/;
const nil = "/dev/null";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// core.quotePath escapes non-ASCII bytes, not UTF-16 code units. Leave
// ambiguous or non-UTF-8 names to the original instead of guessing a path.
function unquote(token: string): string | undefined {
  if (!token.startsWith('"')) return token;
  if (!/^"(?:[^"\\]|\\(?:[\\"]|[0-3][0-7]{2}))*"$/.test(token)) return;
  try {
    return token.slice(1, -1).replace(/\\[\\"]|(?:\\[0-3][0-7]{2})+/g, (part) =>
      part.length === 2 ? part[1]! : decoder.decode(Uint8Array.from(part.slice(1).split("\\"), (n) => parseInt(n, 8))),
    );
  } catch {
    return;
  }
}

function pathToken(raw: string, prefix: string, git: boolean) {
  if (raw === nil) return raw;
  const quoted = raw.startsWith('"');
  const value = quoted ? raw.slice(1) : raw;
  if (!value.startsWith(prefix)) return git ? undefined : raw;
  return (quoted ? '"' : "") + value.slice(2);
}

function prefixed(name: string, prefix: string) {
  return name.startsWith('"') ? '"' + prefix + name.slice(1) : prefix + name;
}

function paths(head: string[], git: boolean, text: boolean) {
  const reverse = git && /^diff --git "?b\//.test(head[0]!);
  const a = reverse ? "b/" : "a/", b = reverse ? "a/" : "b/";
  let left: string | undefined, right: string | undefined;
  const source = head.filter((s) => /^(rename|copy) from /.test(s));
  const target = head.filter((s) => /^(rename|copy) to /.test(s));
  if (source.length || target.length) {
    if (source.length !== 1 || target.length !== 1 || source[0]![0] !== target[0]![0]) return;
    left = source[0]!.replace(/^(rename|copy) from /, "");
    right = target[0]!.replace(/^(rename|copy) to /, "");
  }
  if (text) {
    const before = pathToken(head.at(-2)!.slice(4).split("\t", 1)[0]!, a, git);
    const after = pathToken(head.at(-1)!.slice(4).split("\t", 1)[0]!, b, git);
    if (!before || !after || (before === nil && after === nil)) return;
    if (left !== undefined && (left !== before || right !== after)) return;
    left = before;
    right = after;
  } else if (left === undefined) {
    // Mode-only and binary changes with no rename repeat the same name.
    // A filename itself can contain the string " b/".
    const pair = head[0]!.slice("diff --git ".length);
    left = right = pathToken(pair.slice(0, (pair.length - 1) / 2), a, true);
  }
  if (!left || !right) return;
  const from = unquote(left), to = unquote(right);
  if ((from === nil && left !== nil) || (to === nil && right !== nil)) return;
  if (!from || !to || /[\x00-\x1f\x7f]/.test(from + to)) return;
  const headerLeft = prefixed(left === nil ? right : left, a);
  const headerRight = prefixed(right === nil ? left : right, b);
  if (git && head[0] !== `diff --git ${headerLeft} ${headerRight}`)
    return;
  return { from, to, headerLeft, headerRight };
}

// Consume lines incrementally. The daemon needs the ordered file list but
// should not allocate a DOM-sized array of rows for a large publication.
// Count work across files and hunk boundaries. Only the daemon submits
// unbounded line counts. Previews already have a smaller display limit.
const sliceLines = 16_384;
export type ParseOptions = {
  rows?: boolean;
  maxFiles?: number;
  cooperate?: () => Promise<void>;
  /** Publication checks compressed data. Previews only need the framing. */
  verifyBinary?: (compressed: Uint8Array, size: number, literalId?: string) => Promise<boolean>;
  /**
   * UI preview only (default false): allow standard `git diff` binary summary lines
   * (`Binary files <left> and <right> differ`) when `verifyBinary` is not requested.
   * Publication and verification paths MUST keep this false so only verifiable patches pass.
   */
  allowBinarySummary?: boolean;
};

class PatchLines {
  private remaining = sliceLines;
  private offset: number;
  private end: number;
  constructor(private readonly source: string, private readonly cooperate?: () => Promise<void>) {
    this.offset = source.startsWith("\ufeff") ? 1 : 0;
    this.end = source.indexOf("\n", this.offset);
  }
  get first() {
    return this.source[this.offset];
  }
  get terminated() {
    return this.end >= 0;
  }
  get line() {
    if (this.offset >= this.source.length) return;
    const end = this.end < 0 ? this.source.length : this.end;
    return this.source.slice(this.offset, end - Number(this.source[end - 1] === "\r"));
  }
  checkpoint() {
    if (this.remaining > 0) return;
    this.remaining = sliceLines;
    return this.cooperate?.();
  }
  next() {
    this.remaining--;
    this.offset = this.end < 0 ? this.source.length : this.end + 1;
    this.end = this.source.indexOf("\n", this.offset);
  }
  take() {
    const raw = this.line;
    this.next();
    return raw!;
  }
  skipBlank() {
    if (this.line === "") this.next();
  }
}

// Git encodes 1–52 bytes per line, with a length letter and five base85
// digits per big-endian word. The last word may include padding.
const base85 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
function decodeLine(line: string, buffer: Uint8Array, offset: number) {
  const code = line.charCodeAt(0);
  const length = code >= 65 && code <= 90 ? code - 64 : code >= 97 && code <= 122 ? code - 70 : 0;
  if (!length || line.length !== 1 + 5 * Math.ceil(length / 4)) return;
  for (let i = 1; i < line.length;) {
    let word = 0;
    for (let j = 0; j < 5; j++) {
      const digit = base85.indexOf(line[i++]!);
      if (digit < 0) return;
      word = word * 85 + digit;
    }
    if (word > 0xffffffff) return;
    for (let shift = 24; shift >= 0; shift -= 8) buffer[offset++] = word >>> shift;
  }
  return length;
}

async function readBinary(input: PatchLines, ids: string[], verify: ParseOptions["verifyBinary"]) {
  // Binary application needs complete object IDs from one hash family.
  if (verify && (ids.length !== 2 || ids[0]!.length !== ids[1]!.length ||
      ![40, 64].includes(ids[0]!.length))) return false;
  input.take();
  let blocks = 0;
  while (/^(literal|delta) \d+$/.test(input.line ?? "")) {
    if (++blocks > 2) return false;
    const [kind, count] = input.take().split(" ");
    const size = Number(count);
    if (!Number.isSafeInteger(size) || !input.line) return false;
    if (kind === "delta" && (size < 3 || ids.some((id) => /^0+$/.test(id)))) return false;
    let bytes = new Uint8Array(4096);
    let used = 0;
    while (input.line) {
      const pause = input.checkpoint();
      if (pause) await pause;
      if (used + 52 > bytes.length) {
        const larger = new Uint8Array(bytes.length * 2);
        larger.set(bytes);
        bytes = larger;
      }
      const length = decodeLine(input.take(), bytes, used);
      if (!length) return false;
      if (verify) used += length;
    }
    if (input.line !== "" || !input.terminated) return false;
    input.take();
    // Forward literal describes the target blob, reverse describes the source.
    const id = kind === "literal" ? ids[blocks === 1 ? 1 : 0] : undefined;
    if (verify && !(await verify(bytes.subarray(0, used), size, id))) return false;
  }
  return blocks > 0;
}

// Validate the index, operation and paths together. The same decoded object
// IDs feed the empty-file and binary readers. Some text patches omit an index.
function gitMetadata({ headers, from, to }: PatchFile, text: boolean) {
  const modes: string[] = [];
  let ids: string[] = [];
  for (const line of headers) {
    if (line.startsWith("index ")) {
      const m = /^index ([a-f0-9]{1,64})\.\.([a-f0-9]{1,64})(?: (.+))?$/.exec(line);
      if (!m || ids.length || (m[3] && !fileMode.test(m[3]))) return;
      ids = [m[1]!, m[2]!];
    } else if (/^(?:old|new|new file|deleted file) mode /.test(line)) modes.push(line);
  }
  if (modes.length === 0) return ids;
  if (modes.length === 1) {
    const m = /^(new|deleted) file mode (.+)$/.exec(modes[0]!);
    if (!m || !fileMode.test(m[2]!)) return;
    const absent = m[1] === "new" ? 0 : 1;
    if (text && [from, to][absent] !== nil) return;
    if (!text && from !== to) return;
    if (ids.some((id, side) => /^0+$/.test(id) !== (side === absent))) return;
    return ids;
  }
  // Git encodes a change of file type as separate delete and create records.
  if (modes.length !== 2 || from === nil || to === nil) return;
  if ((modes[0] === "old mode 100644" && modes[1] === "new mode 100755") ||
      (modes[0] === "old mode 100755" && modes[1] === "new mode 100644")) return ids;
}

// A truncated new-file header alone does not establish zero lines.
const emptyBlobs = [
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
];
function metadataOnly({ headers, from, to }: PatchFile, ids: string[]) {
  if (from !== to) return !ids.length && headers.includes("similarity index 100%");
  if (!ids.length) return headers.includes("old mode 100644") || headers.includes("old mode 100755");
  if (!headers.some(s => /^(new|deleted) file mode /.test(s))) return false;
  const empty = ids.find(id => !/^0+$/.test(id));
  return !!empty && empty.length >= 4 && emptyBlobs.some(h => h.startsWith(empty));
}

function matchesBinarySummary(
  headers: readonly string[],
  ids: readonly string[],
  headerLeft: string,
  headerRight: string,
  input: PatchLines,
): boolean {
  const line = input.line;
  if (!line || !input.terminated) return false;
  if (ids.length !== 2 || ids[0] === ids[1]) return false;
  const isNew = headers.some((s) => s.startsWith("new file mode "));
  const isDeleted = headers.some((s) => s.startsWith("deleted file mode "));
  if (isNew && isDeleted) return false;
  if (!isNew && !isDeleted && (/^0+$/.test(ids[0]!) || /^0+$/.test(ids[1]!))) return false;
  const leftToken = isNew ? nil : headerLeft;
  const rightToken = isDeleted ? nil : headerRight;
  return line === `Binary files ${leftToken} and ${rightToken} differ`;
}

async function readHunks(input: PatchLines, file: PatchFile, keepRows: boolean) {
  let endOld = 0, endNew = 0;
  let oldEnded = false, newEnded = false;
  while (input.line?.startsWith("@@ ")) {
    const raw = input.take();
    const m = hunk.exec(raw);
    if (!m) return;
    let before = Number(m[1]), after = Number(m[3]);
    let oldLeft = Number(m[2] ?? 1), newLeft = Number(m[4] ?? 1);
    if (!Number.isSafeInteger(before + oldLeft) || !Number.isSafeInteger(after + newLeft)) return;
    if ((!oldLeft && !newLeft) || (oldLeft && file.from === nil) || (newLeft && file.to === nil)) return;
    // A zero-length range points at the preceding line. The gap between
    // successive hunks consists solely of unchanged lines on both sides.
    const oldStart = before - Number(oldLeft > 0);
    const newStart = after - Number(newLeft > 0);
    if (oldStart < endOld || oldStart - endOld !== newStart - endNew || oldEnded || newEnded) return;
    endOld = oldStart + oldLeft;
    endNew = newStart + newLeft;
    if (keepRows) file.rows.push({ raw });
    const changes = file.added + file.removed;
    while (oldLeft || newLeft) {
      const pause = input.checkpoint();
      if (pause) await pause;
      const sign = input.first;
      // A missing newline in the file is represented by a separate marker.
      // An unterminated Git diff row is a truncated patch even if counts match.
      if (file.git && !input.terminated) return;
      if (sign !== "+" && sign !== "-" && sign !== " ") return;
      if (keepRows) file.rows.push({
        raw: input.line!, before: sign !== "+" ? before : undefined, after: sign !== "-" ? after : undefined,
      });
      input.next();
      if (sign !== "+") {
        if (!oldLeft || oldEnded) return;
        oldLeft--;
        before++;
      } else file.added++;
      if (sign !== "-") {
        if (!newLeft || newEnded) return;
        newLeft--;
        after++;
      } else file.removed++;
      if (input.first === "\\" && input.line === "\\ No newline at end of file") {
        if (sign !== "+") oldEnded = true;
        if (sign !== "-") newEnded = true;
        const mark = input.take();
        if (keepRows) file.rows.push({ raw: mark });
      }
    }
    if (changes === file.added + file.removed) return;
  }
  return file.added + file.removed > 0;
}

export async function parsePatch(source: string, options: ParseOptions = {}): Promise<PatchFile[] | undefined> {
  if (source.includes("\0")) return;
  const input = new PatchLines(source, options.cooperate);
  const files: PatchFile[] = [];
  // A single git format-patch envelope may carry a commit message, a
  // diffstat and a Git version footer. Do not skip arbitrary trailing data.
  const mail = /^From (?:[a-f0-9]{40}|[a-f0-9]{64}) Mon Sep 17 00:00:00 2001$/.test(input.line ?? "");
  if (mail) {
    input.take();
    while (input.line !== undefined && !input.line.startsWith("diff --git ")) {
      const pause = input.checkpoint();
      if (pause) await pause;
      if (input.line.startsWith("--- ") || input.line.startsWith("diff ") || input.line.startsWith("From ")) return;
      input.take();
    }
  }
  while (input.line !== undefined) {
    if (mail && input.line === "-- ") {
      input.take();
      if (!/^\d+\.\d+[.\w-]*$/.test(input.take() ?? "")) return;
      input.skipBlank();
      if (input.line !== undefined) return;
      break;
    }
    if (options.maxFiles !== undefined && files.length >= options.maxFiles) return;
    const git = input.line.startsWith("diff --git ");
    const headers: string[] = [];
    if (git) {
      headers.push(input.take());
      while (input.line && metadata.test(input.line)) {
        if (headers.length > 12 || !input.terminated) return;
        headers.push(input.take());
      }
    }
    const text = input.line?.startsWith("--- ") ?? false;
    if (text) {
      headers.push(input.take());
      if (!input.line?.startsWith("+++ ")) return;
      headers.push(input.take());
    } else if (!git) return;
    const names = paths(headers, git, text);
    if (!names) return;
    const { from, to, headerLeft, headerRight } = names;
    const file: PatchFile = { from, to, git, headers, rows: [], added: 0, removed: 0, kind: "text" };
    const ids = git ? gitMetadata(file, text) : [];
    if (!ids) return;
    files.push(file);
    if (text) {
      if (!(await readHunks(input, file, !!options.rows))) return;
    } else if (input.line === "GIT binary patch") {
      file.kind = "binary";
      if (!(await readBinary(input, ids, options.verifyBinary))) return;
    } else if (
      options.allowBinarySummary === true &&
      !options.verifyBinary &&
      git &&
      matchesBinarySummary(file.headers, ids, headerLeft, headerRight, input)
    ) {
      file.kind = "binary";
      file.headers.push(input.take());
    } else {
      file.kind = "metadata";
      if (!metadataOnly(file, ids)) return;
    }
  }
  return files.length ? files : undefined;
}

export function matchesPatchManifest(changes: PatchFile[], files: readonly string[]) {
  return files.length === changes.length && changes.every(({ git, from, to }, i) =>
    git && files[i] === (to === nil ? from : to) &&
    [from, to].every((p) => p === nil || (!p.startsWith("/") && !p.split("/").includes(".."))),
  );
}
