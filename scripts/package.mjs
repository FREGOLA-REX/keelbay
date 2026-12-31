// Build from the installed, locked workspaces. The resulting archive is
// private and installable from an empty npm cache without registry access.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const manifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
});
const destination = join(root, "dist");
mkdirSync(destination, { recursive: true });
const stage = mkdtempSync(join(destination, "package-"));

// npm pack retains read and execute bits from the working copy and the
// installer's umask. Normalize only private staging copies, never link targets.
function prepareModes(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) prepareModes(path);
    else if (entry.isFile()) {
      const { mode } = statSync(path);
      const target = mode & 0o111 ? 0o755 : 0o644;
      if ((mode & 0o7777) !== target) chmodSync(path, target);
    }
  }
}

try {
  // npm resolves production dependencies and peers. Keep each tree's
  // nested versions. Never bundle symlinked workspaces or dev tools.
  const tree = JSON.parse(npm("ls", "--workspace=@keelbay/daemon", "--omit=dev", "--all", "--long", "--json"));
  const packages = new Map();
  const direct = new Set();
  function visit(node) {
    if (node.path) {
      const dir = realpathSync(node.path);
      const parts = relative(root, dir).split(sep);
      if (parts[0] === "..") throw Error("Runtime dependency outside this install");
      const index = parts.indexOf("node_modules");
      if (index === -1) {
        if (dir !== root) for (const dep of Object.keys(manifest(dir).dependencies ?? {}))
          if (!dep.startsWith("@keelbay/")) direct.add(dep);
      } else if (parts.lastIndexOf("node_modules") === index) {
        const name = parts.slice(index + 1).join("/");
        if (packages.has(name) && packages.get(name) !== dir) throw Error("Conflicting dependency " + name);
        packages.set(name, dir);
      }
    }
    for (const child of Object.values(node.dependencies ?? {})) visit(child);
  }
  visit(tree);
  const dependencies = {};
  for (const name of direct) {
    if (!packages.has(name)) throw Error("Missing dependency " + name);
    dependencies[name] = manifest(packages.get(name)).version;
  }
  // Filter dependency directories, preserving runtime files such as test.js.
  const devDirectories = new Set(["test", "tests", "__tests__", "fixtures", "__fixtures__"]);
  for (const [name, dir] of packages) {
    cpSync(dir, join(stage, "node_modules", name), {
      recursive: true,
      filter(source) {
        if (source === dir) return true;
        const entry = basename(source);
        return !entry.endsWith(".map") && !(devDirectories.has(entry) && lstatSync(source).isDirectory());
      },
    });
  }

  const { version, license, engines } = manifest(root);
  const bin = { keelbay: "bin/keelbay.mjs", "keelbay-mcp": "bin/keelbay-mcp.mjs" };
  await build({
    absWorkingDir: root, platform: "node", target: "node22.13", format: "esm",
    bundle: true, splitting: true, external: [...direct],
    entryPoints: { keelbay: "packages/daemon/src/cli.ts", "keelbay-mcp": "packages/mcp/src/cli.ts" },
    outdir: join(stage, "bin"), outExtension: { ".js": ".mjs" },
  });
  cpSync(resolve(root, "packages/daemon/src/modules/semantic-mlx.py"), join(stage, "bin/semantic-mlx.py"));
  cpSync(resolve(root, "apps/web/dist"), join(stage, "web"), { recursive: true });
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "keelbay-workspace", version, license, engines, bin,
    type: "module", private: true, files: ["bin", "web"], dependencies, bundleDependencies: true,
  }, null, 2));
  prepareModes(stage);
  const [archive] = JSON.parse(npm("pack", stage, "--offline", "--ignore-scripts", "--json", "--pack-destination", destination));
  console.log(`Built ${join(destination, archive.filename)} (${archive.size} bytes)`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
