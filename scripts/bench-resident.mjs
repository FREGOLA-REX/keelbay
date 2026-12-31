// Started only by bench.ts for its own temporary store. Keep the daemon,
// data generator and HTTP client's memory accounting separate.
import { once } from "node:events";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { startServer } from "../packages/daemon/src/server.ts";

const home = process.env.KEELBAY_HOME;
assert(process.send && home && basename(home).startsWith("keelbay-bench-") && existsSync(join(home, "keelbay.db")));
const report = (phase, details = {}) => {
  const { rss, heapUsed } = process.memoryUsage();
  const mib = (bytes) => +(bytes / 2 ** 20).toFixed(2);
  console.log(JSON.stringify({ phase, rssMiB: mib(rss), heapMiB: mib(heapUsed), ...details }));
};
const disconnected = () => process.exit(1);
process.on("disconnect", disconnected);
global.gc();
report("imports");
const start = performance.now();
const { server, runtime, port } = await startServer(0, { native: () => [] });
try {
  const bus = runtime.bus;
  report("loaded", {
    elapsedMs: Math.round(performance.now() - start),
    messages: bus.messageCount,
    deliveries: bus.deliveries.length,
    contexts: bus.contextSnapshots.size,
  });
  global.gc();
  report("loaded+gc");
  const complete = once(process, "message");
  process.send(port);
  assert.equal((await complete)[0], "done");
  report("10-snapshots");
  await wait(5800);
  report("idle");
  global.gc();
  await wait(300);
  report("idle+gc");
} finally {
  server.closeAllConnections();
  const closed = once(server, "close");
  server.close();
  await closed;
  process.off("disconnect", disconnected);
  process.disconnect();
}
