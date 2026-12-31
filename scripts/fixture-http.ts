import { readFileSync } from "node:fs";
import { join } from "node:path";
import { credentialPath } from "../packages/mcp/src/local.js";

/** Integration fixtures use the real credentials issued by their isolated daemon.
 * No server-side test bypass. Use plain fetch for negative access tests. */
export async function fixtureRequest(url: string, init: RequestInit = {}, home = process.env.KEELBAY_HOME) {
  const target = new URL(url);
  if (!home || target.protocol !== "http:" || target.hostname !== "127.0.0.1")
    throw Error("expected isolated loopback daemon");
  const session = /^\/api\/agent\/([^/]+)\//.exec(target.pathname)?.[1];
  const path = session ? credentialPath(home, target.origin, session) : join(home, "control", "owner.key");
  if (!path) throw Error("credential unavailable");
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + readFileSync(path, "utf8").trim());
  if (init.method === "POST" && typeof init.body === "string" && roomPost.test(target.pathname)) {
    const data = await reviewedPost(url, JSON.parse(init.body), headers);
    init = { ...init, body: JSON.stringify(data) };
  }
  return fetch(url, { ...init, headers, redirect: "error" });
}

const roomPost = /^\/api\/conversations\/([^/]+)\/send$/;

/** Noninteractive fixture owners read the audience once before each fresh send.
 * Tests of missing/invalid versions use raw fetch. Never retry a conflict. */
export async function reviewedPost(url: string, body: object | undefined, headers: Headers | Record<string, string>) {
  const target = new URL(url);
  const id = roomPost.exec(target.pathname)?.[1];
  if (!id || !body || "expectedAudience" in body) return body;
  const response = await fetch(new URL("/api/rooms/" + id + "/audience", target), { headers, redirect: "error" });
  if (!response.ok) return body;
  const view = await response.json() as { revision: string } | null;
  return view ? { ...body, expectedAudience: view.revision } : body;
}
