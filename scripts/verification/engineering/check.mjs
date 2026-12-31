import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export const digest = input => createHash("sha256").update(JSON.stringify(input)).digest("hex");
export const request = p => [
  "Repair this small ES module project for Node.js 24. Respond with just one valid JSON object whose keys are the exact paths and whose values are the replacement files as source strings.",
  "Only use the stated exports, sibling modules and built-in data APIs. No tools, dependencies, dynamic imports, I/O, executable commands, eval, or side effects at module scope. Include every file in full, no more than 4096 UTF-16 code units each. The global Buffer API is available. Do not import any Node modules.",
  p.brief, JSON.stringify(p.files),
].join("\n");

export function parseFiles(project, raw) {
  const files = JSON.parse(raw);
  assert.deepEqual(Object.keys(files).sort(), Object.keys(project.files).sort());
  for (const [key, text] of Object.entries(files)) {
    assert.match(key, /^[a-z0-9-]+\.mjs$/);
    assert.ok(typeof text === "string" && text.length <= 4096);
    assert.doesNotMatch(text, /\b(process|globalThis|import\s*\(|eval|Function|node:|require\s*\()\b/);
  }
  return files;
}

export function check(project, files, syntaxOnly = false) {
  assert.equal(process.platform, "darwin");
  const root = mkdtempSync("/private/tmp/keelbay-check-");
  const node = realpathSync(process.execPath);
  assert.ok(!/["\\\r\n]/.test(node + root));
  const token = randomBytes(12).toString("hex");
  const profile = `(version 1)
    (allow default)
    (deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp")
      (subpath "/private/var/folders") (subpath "/opt") (subpath "/usr/local"))
    (deny file-write* network* process-exec process-fork)
    (allow process-exec file-read-data (literal "${node}"))
    (allow file-read-data (subpath "${root}"))`;
  try {
    for (const path of Object.keys(project.files)) writeFileSync(join(root, path), files[path]);
    const harness = `import {deepStrictEqual as eq,throws as mustThrow} from "node:assert/strict";
const throws=(fn,message)=>mustThrow(fn,{message});
${project.tests}
console.log("${token}");`;
    writeFileSync(join(root, "test.mjs"), harness);
    const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, node, "--permission",
      "--allow-fs-read=" + root, "--no-addons", "--disallow-code-generation-from-strings",
      "--max-old-space-size=128", ...(syntaxOnly ? ["--check"] : []), "test.mjs"], {
      cwd: root, timeout: 4000, killSignal: "SIGKILL", maxBuffer: 16384, encoding: "utf8",
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" },
    });
    return { passed: result.status === 0 && (syntaxOnly || result.stdout.trim() === token),
      status: result.status, signal: result.signal, error: result.error?.message,
      log: result.stderr?.replaceAll(root, ".").slice(0, 1600) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
