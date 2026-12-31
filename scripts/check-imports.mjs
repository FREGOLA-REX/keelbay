// Link script entry points without executing them. Some require a signed-in
// native host or a long-lived process and cannot run as part of npm test.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

function collectScriptEntries(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectScriptEntries(full, out);
    else if ((entry.name.endsWith(".mjs") || entry.name.endsWith(".ts")) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

const entryPoints = collectScriptEntries("scripts");

const result = await build({
  entryPoints,
  bundle: true,
  splitting: true,
  platform: "node",
  format: "esm",
  outdir: "dist",
  write: false,
  metafile: true,
  plugins: [{
    name: "workspace-imports",
    setup(linker) {
      // Keep workspace package exports in the graph. External runtimes
      // can have optional peers and platform-specific native bindings.
      linker.onResolve({ filter: /^[a-z@]/ }, ({ path }) =>
        path.startsWith("@keelbay/") ? undefined : { external: true });
    },
  }],
});
const count = Object.keys(result.metafile.inputs).filter(path => path.startsWith("scripts/")).length;
console.log(`Linked ${count} scripts without running them.`);
