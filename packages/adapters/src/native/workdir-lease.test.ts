import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { reserveWorkdir } from "./workdir-lease.js";

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "holds the canonical workdir while an orphaned child still owns it and recovers on SIGKILL",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "keelbay-workdir-"));
    const entry = fileURLToPath(new URL("./workdir-lease.ts", import.meta.url));
    const alias = join(root, "alias");
    const target = join(root, "work");
    mkdirSync(target);
    symlinkSync(target, alias, "dir");
    const owner = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import { spawn } from "node:child_process";
    import { reserveWorkdir } from ${JSON.stringify(entry)};
    const lock = reserveWorkdir(${JSON.stringify(target)});
    const cli = spawn(process.execPath,["-e","setTimeout(()=>{},8000)"],{stdio:["ignore","ignore","ignore",lock.fd]});
    cli.on("spawn",()=>console.log(cli.pid));
  `,
      ],
      { stdio: "pipe" },
    );
    let pid = 0;
    const closed = once(owner, "close");
    try {
      pid = Number((await once(owner.stdout, "data"))[0]);
      expect(pid).toBeGreaterThan(1);
      const parallel = reserveWorkdir(root);
      expect(parallel).toBeDefined();
      parallel!.close();
      expect(reserveWorkdir(alias)).toBeUndefined();
      owner.kill("SIGKILL");
      expect((await closed)[1]).toBe("SIGKILL");
      expect(reserveWorkdir(alias)).toBeUndefined();
      process.kill(pid, "SIGKILL");
      pid = 0;
      await expect
        .poll(() => {
          const lock = reserveWorkdir(alias);
          lock?.close();
          return !!lock;
        })
        .toBe(true);
    } finally {
      owner.kill("SIGKILL");
      if (pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);
