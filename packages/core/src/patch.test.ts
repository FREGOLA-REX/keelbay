import { expect, it } from "vitest";
import { parsePatch, matchesPatchManifest } from "./patch.js";

const header = "diff --git a/a b/a\n--- a/a\n+++ b/a\n";
const edit = "@@ -1 +1 @@\n-x\n+y\n";
const patch = header + edit;

it("keeps zero-context insertions, deletions, and marker-like lines aligned", async () => {
  const text = header + "@@ -0,0 +1 @@\n+++ heading\n@@ -2 +2,0 @@\n--- heading\n";
  const file = (await parsePatch("\ufeff" + text.replaceAll("\n", "\r\n"), { rows: true }))![0]!;
  expect(file).toMatchObject({ added: 1, removed: 1, from: "a", to: "a" });
  expect(file.rows[1]).toEqual({ raw: "+++ heading", after: 1 });
  expect(file.rows[3]).toEqual({ raw: "--- heading", before: 2 });
  expect((await parsePatch(text))?.[0]?.rows).toEqual([]);
});

it("reads quoted paths and a rename without content, including reverse Git output", async () => {
  const renamed = [
    'diff --git "b/\\345\\216\\237.txt" a/new.txt',
    "similarity index 100%",
    'rename from "\\345\\216\\237.txt"',
    "rename to new.txt",
    "",
  ].join("\n");
  expect(await parsePatch(renamed + patch)).toMatchObject([
    { kind: "metadata", from: "原.txt", to: "new.txt", added: 0, removed: 0 },
    { kind: "text", from: "a", to: "a", added: 1, removed: 1 },
  ]);
  expect(await parsePatch(renamed + patch, { maxFiles: 1 })).toBeUndefined();
  expect(await parsePatch(renamed.replaceAll("\\237", "\\377"))).toBeUndefined();
});

it("distinguishes binary sections, empty files and incomplete metadata", async () => {
  const binary = "diff --git a/image b/image\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n";
  const empty = "diff --git a/b b/b\nnew file mode 100644\nindex 0000000..e69de29\n";
  expect((await parsePatch(binary + empty + patch))?.map((f) => f.kind)).toEqual(["binary", "metadata", "text"]);
  expect(await parsePatch(empty.replace("e69de29", "b123456"))).toBeUndefined();
  expect(await parsePatch(binary.slice(0, binary.indexOf("Hcm")))).toBeUndefined();
});

it("reads one mail envelope without dropping subsequent files or unexplained trailers", async () => {
  const mail = "From " + "a".repeat(40) + " Mon Sep 17 00:00:00 2001\nSubject: Change\n\n---\n\n" + patch + "-- \n2.53.0\n\n";
  expect((await parsePatch(mail))?.[0]?.to).toBe("a");
  expect(await parsePatch(mail + patch)).toBeUndefined();
  expect(await parsePatch(patch + "unknown")).toBeUndefined();
});

it.each([
  ["overlap", patch + edit],
  ["only context in the second hunk", patch + "@@ -2 +2 @@\n x\n"],
  ["conflicting creation", patch.replace("---", "new file mode 100644\n---")],
  ["conflicting deletion", patch.replace("---", "deleted file mode 100644\n---")],
  ["unterminated rename", "diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b"],
  ["mismatched gaps", patch + "@@ -3 +9 @@\n-b\n+c\n"],
  ["partial second file", patch + header + "@@ -1 +1 @@\n-x\n"],
  ["conflicting header", patch.replace("+++ b/a", "+++ b/b")],
  ["past end of file", patch + "\\ No newline at end of file\n@@ -3 +3 @@\n-a\n+b\n"],
  ["oversized offset", patch.replace("-1 ", "-9007199254740992 ")],
  ["incomplete rename", "diff --git a/a b/b\nsimilarity index 100%\nrename from a\n"],
  ["null byte", patch + "\0"],
])("does not return partial counts for %s", async (_, text) => {
  expect(await parsePatch(text!)).toBeUndefined();
});

it("handles an old and new final line with no trailing newline", async () => {
  const mark = "\\ No newline at end of file\n";
  expect((await parsePatch(header + "@@ -1 +1 @@\n-old\n" + mark + "+new\n" + mark)))
    .toMatchObject([{ added: 1, removed: 1 }]);
});

it("compares every target in order and checks both sides of renamed paths", async () => {
  const del = "diff --git a/b b/b\n--- a/b\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n";
  const files = (await parsePatch(patch + del))!;
  expect(matchesPatchManifest(files, ["a", "b"])).toBe(true);
  for (const names of [["a"], ["b", "a"], ["a", "/dev/null"], ["a", "b", "extra"]])
    expect(matchesPatchManifest(files, names)).toBe(false);
  const renamed = (await parsePatch("diff --git a/../past b/now\nsimilarity index 100%\nrename from ../past\nrename to now\n"))!;
  expect(matchesPatchManifest(renamed, ["now"])).toBe(false);
});

it("yields without changing row accounting or accepting a truncated tail", async () => {
  const head = "diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@ -0,0 +1,70000 @@\n";
  const data = head + "+\n".repeat(70_000);
  let slices = 0;
  const cooperate = async () => { slices++; };
  const scan = await parsePatch(data, { cooperate });
  expect(slices).toBeGreaterThan(1);
  expect(scan).toEqual(await parsePatch(data));
  expect(scan?.[0]).toMatchObject({ added: 70_000, removed: 0, rows: [] });
  expect(await parsePatch(data.slice(0, -2), { cooperate })).toBeUndefined();
});

it("distinguishes an incomplete patch record from a complete marker about the file's last line", async () => {
  const mode = "diff --git a/m b/m\nold mode 100644\nnew mode 100755\n";
  const mark = "\\ No newline at end of file";
  for (const text of [patch, mode, mode + patch, patch + mode])
    expect(await parsePatch(text.slice(0, -1))).toBeUndefined();
  expect(await parsePatch(patch + mark)).toHaveLength(1);
  expect(await parsePatch(patch + mark + "\n")).toHaveLength(1);
  expect(await parsePatch(mode + patch)).toHaveLength(2);
  expect(await parsePatch(mode.replace("100644", "777777"))).toBeUndefined();
  expect(await parsePatch(mode.replace("100755", "100644"))).toBeUndefined();
  expect(await parsePatch(mode.replace("new mode", "old mode"))).toBeUndefined();
  expect(await parsePatch(patch.replace("---", "new file mode 000000\n---"))).toBeUndefined();
});

it("checks the byte count, alphabet and terminator of every Git binary section", async () => {
  const head = "diff --git a/image b/image\nindex " + "1".repeat(40) + ".." + "2".repeat(40) + " 100644\nGIT binary patch\n";
  const block = "literal 7\nOcmZQzWMXDv-~s>uIRF&^\n\n";
  const back = "delta 6\nNcmZQzWMXDv-~<2wH~<s?\n\n";
  expect(await parsePatch(head + block + back + patch)).toHaveLength(2);
  for (const damaged of [
    block.slice(0, -1), block.replace("Ocm", "Acm"), block.replace("Ocm","Ocm/"),
    block.replace("Ocm","O/m"), block.replace("OcmZQz","O~~~~~"), "literal 3\nAx\n\n",
    "literal 4\nD12345\nB1234\n\n",
  ]) {
    expect(await parsePatch(head + damaged)).toBeUndefined();
    expect(await parsePatch(head + block + damaged)).toBeUndefined();
  }
});

it("parses standard git diff binary summaries only when allowBinarySummary is explicitly enabled without verifyBinary", async () => {
  const modPlain =
    "diff --git a/assets/logo.bin b/assets/logo.bin\n" +
    "index 5908422..4717907 100644\n" +
    "Binary files a/assets/logo.bin and b/assets/logo.bin differ\n";
  const modWithAnd =
    "diff --git a/a and b.bin b/a and b.bin\n" +
    "index 5908422..4717907 100644\n" +
    "Binary files a/a and b.bin and b/a and b.bin differ\n";
  const newQuotedUtf8 =
    'diff --git "a/new \\344\\270\\255\\346\\226\\207 \\360\\237\\224\\245.bin" "b/new \\344\\270\\255\\346\\226\\207 \\360\\237\\224\\245.bin"\n' +
    "new file mode 100644\n" +
    "index 0000000..c614cc9\n" +
    'Binary files /dev/null and "b/new \\344\\270\\255\\346\\226\\207 \\360\\237\\224\\245.bin" differ\n';
  const delBinary =
    "diff --git a/del.bin b/del.bin\n" +
    "deleted file mode 100644\n" +
    "index 5908422..0000000\n" +
    "Binary files a/del.bin and /dev/null differ\n";
  const renamedBinary =
    "diff --git a/old.bin b/new.bin\n" +
    "similarity index 80%\n" +
    "rename from old.bin\n" +
    "rename to new.bin\n" +
    "index 5908422..4717907 100644\n" +
    "Binary files a/old.bin and b/new.bin differ\n";
  const reverseNew =
    "diff --git b/rev.bin a/rev.bin\n" +
    "new file mode 100644\n" +
    "index 0000000..5908422\n" +
    "Binary files /dev/null and a/rev.bin differ\n";
  const utf8Text =
    "diff --git a/src/notes_中文_🔥.ts b/src/notes_中文_🔥.ts\n" +
    "index 1111111..2222222 100644\n" +
    "--- a/src/notes_中文_🔥.ts\n" +
    "+++ b/src/notes_中文_🔥.ts\n" +
    "@@ -1 +1,2 @@\n" +
    " const ok = '中文';\n" +
    "+const rocket = '🚀';\n";

  const mixed = modPlain + modWithAnd + newQuotedUtf8 + delBinary + renamedBinary + reverseNew + utf8Text;

  // (a) Preview-only allowBinarySummary: parses mixed binary summaries + UTF-8 text cleanly.
  const parsed = await parsePatch(mixed, { rows: true, allowBinarySummary: true });
  expect(parsed).toBeDefined();
  expect(parsed?.map((f) => ({ kind: f.kind, from: f.from, to: f.to, added: f.added, removed: f.removed }))).toEqual([
    { kind: "binary", from: "assets/logo.bin", to: "assets/logo.bin", added: 0, removed: 0 },
    { kind: "binary", from: "a and b.bin", to: "a and b.bin", added: 0, removed: 0 },
    { kind: "binary", from: "new 中文 🔥.bin", to: "new 中文 🔥.bin", added: 0, removed: 0 },
    { kind: "binary", from: "del.bin", to: "del.bin", added: 0, removed: 0 },
    { kind: "binary", from: "old.bin", to: "new.bin", added: 0, removed: 0 },
    { kind: "binary", from: "rev.bin", to: "rev.bin", added: 0, removed: 0 },
    { kind: "text", from: "src/notes_中文_🔥.ts", to: "src/notes_中文_🔥.ts", added: 1, removed: 0 },
  ]);
  expect(parsed?.[0]?.headers.at(-1)).toBe("Binary files a/assets/logo.bin and b/assets/logo.bin differ");
  expect(parsed?.[6]?.rows.some((r) => r.raw === "+const rocket = '🚀';")).toBe(true);
  expect(
    matchesPatchManifest(parsed!, [
      "assets/logo.bin",
      "a and b.bin",
      "new 中文 🔥.bin",
      "del.bin",
      "new.bin",
      "rev.bin",
      "src/notes_中文_🔥.ts",
    ]),
  ).toBe(true);

  // (b) Default options and verifyBinary paths MUST fail closed (undefined).
  expect(await parsePatch(mixed)).toBeUndefined();
  expect(await parsePatch(mixed, { rows: true })).toBeUndefined();
  expect(await parsePatch(mixed, { allowBinarySummary: false })).toBeUndefined();
  expect(
    await parsePatch(mixed, { allowBinarySummary: true, verifyBinary: async () => true }),
  ).toBeUndefined();
});

it.each([
  [
    "spoofed target path",
    "diff --git a/good.bin b/good.bin\nindex 5908422..4717907 100644\nBinary files a/evil and b/../../etc/passwd differ\n",
  ],
  [
    "mismatched diff --git header",
    "diff --git a/good.bin b/good.bin\nindex 5908422..4717907 100644\nBinary files a/other.bin and b/other.bin differ\n",
  ],
  [
    "missing index metadata",
    "diff --git a/good.bin b/good.bin\nBinary files a/good.bin and b/good.bin differ\n",
  ],
  [
    "identical index hashes",
    "diff --git a/good.bin b/good.bin\nindex 5908422..5908422 100644\nBinary files a/good.bin and b/good.bin differ\n",
  ],
  [
    "zero hash without new/deleted mode",
    "diff --git a/good.bin b/good.bin\nindex 0000000..4717907 100644\nBinary files a/good.bin and b/good.bin differ\n",
  ],
  [
    "new file mode without /dev/null on left",
    "diff --git a/new.bin b/new.bin\nnew file mode 100644\nindex 0000000..4717907\nBinary files a/new.bin and b/new.bin differ\n",
  ],
  [
    "deleted file mode without /dev/null on right",
    "diff --git a/del.bin b/del.bin\ndeleted file mode 100644\nindex 5908422..0000000\nBinary files a/del.bin and b/del.bin differ\n",
  ],
  [
    "modified file claiming /dev/null",
    "diff --git a/mod.bin b/mod.bin\nindex 5908422..4717907 100644\nBinary files /dev/null and b/mod.bin differ\n",
  ],
  [
    "unterminated binary summary line",
    "diff --git a/good.bin b/good.bin\nindex 5908422..4717907 100644\nBinary files a/good.bin and b/good.bin differ",
  ],
])("rejects spoofed or malformed binary summary (%s) even with allowBinarySummary", async (_, bad) => {
  expect(await parsePatch(bad, { allowBinarySummary: true })).toBeUndefined();
});
