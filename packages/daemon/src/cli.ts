#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KEELBAY_VERSION } from "@keelbay/core";
import { formatStartupReadiness, isIntelligenceDisabled } from "./bootstrap.js";
import { seedInteractiveDemo } from "./demo-showcase.js";
import { ownerKeyPath } from "./identity.js";
import { discoverLocal, keelbayHome, workspacePaths } from "./runtime.js";
import { startServer } from "./server.js";

function showCode(code: string) {
  console.log("One-time workspace code (valid for 2 minutes)\n" + code);
}

async function main() {
  const [command = "help"] = process.argv.slice(2);

  if (command === "--version" || command === "-v" || command === "version") {
    console.log(`keelbay ${KEELBAY_VERSION}`);
    return;
  }

  if (command === "pair") {
    const port = Number(process.env.KEELBAY_PORT ?? 8787);
    try {
      const token = readFileSync(ownerKeyPath(keelbayHome()), "utf8").trim();
      const res = await fetch(`http://127.0.0.1:${port}/api/owner/issue`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: "{}",
      });
      if (!res.ok) throw Error("pairing_unavailable");
      const { code } = await res.json() as { code: string };
      showCode(code);
    } catch {
      throw Error("Start Keelbay first. Use the running workspace's KEELBAY_HOME and KEELBAY_PORT.");
    }
    return;
  }

  if (command === "discover") {
    console.log(JSON.stringify(await discoverLocal(), null, 2));
    return;
  }

  if (command === "storage") {
    const { inspectVault } = await import("./vault.js");
    const args = process.argv.slice(3);
    if (args.length && (args.length !== 2 || args[0] !== "--reclaim" || !/^[a-f0-9]{64}$/.test(args[1]!)))
      throw Error("Run keelbay storage first. To remove only the files in that preview use --reclaim PREVIEW_HASH.");
    console.log(JSON.stringify(inspectVault(workspacePaths(), args[1]), null, 2));
    return;
  }

  if (command === "demo") {
    const args = process.argv.slice(3);
    const allowed = new Set(["--no-open"]);
    if (args.some((flag) => !allowed.has(flag))) throw Error("Usage: keelbay demo [--no-open]");
    await runDemo(args.includes("--no-open"));
    return;
  }

  if (command === "up" || command === "serve") {
    const args = process.argv.slice(3);
    const allowed = command === "up" ? new Set(["--no-open", "--off"]) : new Set(["--off"]);
    if (args.some((flag) => !allowed.has(flag)))
      throw Error(command === "up" ? "Usage: keelbay up [--no-open] [--off]" : "Usage: keelbay serve [--off]");
    const disabled = isIntelligenceDisabled(args, process.env);
    const port = Number(process.env.KEELBAY_PORT ?? 8787);
    const web = command === "up" ? await import("./web.js") : undefined;
    const { server, runtime, port: bound, intelligence } = await startServer(port, {
      web: web?.loadWeb(),
      autoIntelligence: !disabled,
      intelligenceDisabled: disabled,
      ...(disabled ? { semantic: false } : {}),
    });
    const url = `http://127.0.0.1:${bound}`;
    const shutdown = () => {
      server.close();
      server.closeAllConnections();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.log(`Keelbay ${web ? "workspace" : "daemon"} listening on ${url}`);
    console.log(`data: ${keelbayHome()}`);
    console.log(formatStartupReadiness(disabled, intelligence));
    if (!web) {
      console.log("To pair a browser, run keelbay pair (from source: npm run pair).");
      return;
    }
    if (!args.includes("--no-open") && await web.openWorkspace(url, runtime.bindings.issue().code)) return;
    if (!server.listening) return;
    console.log("Open the workspace address above in a trusted local browser.");
    showCode(runtime.bindings.issue().code);
    return;
  }

  console.log(`Keelbay ${KEELBAY_VERSION}
  keelbay --version  # print workspace version
  keelbay up         # start the workspace and pair a browser (--no-open, --off)
  keelbay storage    # offline preview of unreferenced content in the local vault
  keelbay pair       # issue a one-time workspace code
  keelbay discover   # native codex/claude sessions + live CLI processes
  keelbay demo       # launch a rich isolated interactive demo workspace (--no-open)
  keelbay serve      # HTTP API on 127.0.0.1:8787 (--off)
data: ${keelbayHome()}`);
}

async function runDemo(noOpen = false) {
  const demoHome = process.env.KEELBAY_HOME?.trim() || join(keelbayHome(), "demo");
  process.env.KEELBAY_HOME = demoHome;
  const port = Number(process.env.KEELBAY_PORT ?? 8787);
  const web = await import("./web.js");
  const { server, runtime, port: bound } = await startServer(port, {
    web: web.loadWeb(),
    seedDemo: false,
    autoIntelligence: true,
    native: () => [],
  });
  const url = `http://127.0.0.1:${bound}`;
  const ownerKey = readFileSync(ownerKeyPath(demoHome), "utf8").trim();
  const shutdown = () => {
    server.close();
    server.closeAllConnections();
  };
  let seeded;
  try {
    seeded = await seedInteractiveDemo(runtime, { demoDir: demoHome, baseUrl: url, ownerKey, port: bound });
  } catch (err) {
    shutdown();
    runtime.modules.close();
    runtime.store.close();
    throw err;
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(`Keelbay interactive demo listening on ${url}`);
  console.log(`data: ${demoHome}`);
  console.log(`rooms: ${seeded.roomCheckout} (Checkout API), ${seeded.roomRelease} (Release Audit)`);
  if (!noOpen && (await web.openWorkspace(url, runtime.bindings.issue().code))) return;
  if (!server.listening) return;
  console.log("Open the demo workspace address above in a trusted local browser.");
  showCode(runtime.bindings.issue().code);
}

main().catch((error) => {
  if (error.code === "EADDRINUSE") console.error("Keelbay could not start. The port is in use. Check the running service or set KEELBAY_PORT.");
  else console.error(error.message ?? "Keelbay could not start.");
  process.exitCode = 1;
});
