import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const mime = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
]);

export type WebAssets = (path: string, head: boolean, response: ServerResponse) => Promise<void>;

// Resolve the build relative to the entry point, never the caller's cwd.
// Only index.html and the Vite assets present on startup belong to the web.
export function loadWeb(): WebAssets {
  const folder = import.meta.url.endsWith(".ts") ? "../../../apps/web/dist/" : "../web/";
  const root = fileURLToPath(new URL(folder, import.meta.url));
  const files = new Map<string, { path: string; type: string }>();
  let index: Buffer;
  try {
    index = readFileSync(join(root, "index.html"));
    const assets = join(root, "assets");
    for (const item of readdirSync(assets, { withFileTypes: true })) {
      const type = mime.get(extname(item.name));
      if (item.isFile() && type) files.set("/assets/" + item.name, { path: join(assets, item.name), type });
    }
  } catch {
    throw Error("Keelbay Web is missing. Reinstall the package or run npm run up from source.");
  }
  const entries = [...index.toString().matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
  if (!entries.length || entries.some(([, path]) => !files.has(path!)))
    throw Error("The Keelbay Web build is incomplete. Rebuild or reinstall it.");

  return async (path, head, res) => {
    const entry = path === "/" || path === "/index.html";
    const asset = files.get(path);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (!entry && !asset) {
      res.writeHead(404).end();
      return;
    }
    try {
      const content = asset ? await readFile(asset.path) : index;
      res.writeHead(200, {
        "Content-Type": asset?.type ?? "text/html; charset=utf-8",
        "Content-Length": content.length,
        "Cache-Control": asset ? "public, max-age=31536000, immutable" : "no-store",
      });
      res.end(head ? undefined : content);
    } catch {
      res.writeHead(503).end();
    }
  };
}

export async function openWorkspace(url: string, code: string) {
  const opener = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (!opener) return false;
  try {
    // Pass a single-use code, never the owner key. A URL fragment does
    // not enter HTTP requests. The page discards it before connecting.
    await promisify(execFile)(opener, [url + "/#connect=" + code], { timeout: 10000 });
    return true;
  } catch {
    // An OS error can echo the URL. Only the caller's public origin is printable.
    return false;
  }
}
