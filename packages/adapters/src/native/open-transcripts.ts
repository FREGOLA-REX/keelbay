import { execFile } from "node:child_process";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Optional host activity hint. A miss (including missing platform
 * support or insufficient permissions) cannot establish exclusive access.
 * Discovery sees readers too. Resume checks request a specific writer. */
export async function openTranscripts(
  paths: string[], exclude: ReadonlySet<number>, writer?: string,
): Promise<Map<string, number>> {
  const held = new Map<string, number>();
  if (!paths.length || process.platform === "win32") return held;
  const wanted = new Map<string, string[]>();
  for (const path of paths) {
    const canonical = await realpath(path).catch(() => path);
    const aliases = wanted.get(canonical) ?? [];
    aliases.push(path);
    wanted.set(canonical, aliases);
  }
  const opens = process.platform === "linux"
    ? await procOpenFiles(wanted, writer)
    : await lsofOpenFiles([...wanted.keys()], writer);
  for (const [pid, file] of opens) {
    if (exclude.has(pid)) continue;
    for (const alias of wanted.get(file) ?? []) if (!held.has(alias)) held.set(alias, pid);
  }
  return held;
}

/** Linux: read `/proc/<pid>/fd` directly; `lsof` is often not installed on servers and minimal images. */
async function procOpenFiles(wanted: Map<string, string[]>, writer?: string): Promise<Array<[number, string]>> {
  const found: Array<[number, string]> = [];
  const pids = (await readdir("/proc").catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
  await Promise.all(
    pids.map(async (pid) => {
      // other users' processes are unreadable without privileges, as with lsof
      if (writer && (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")).trim() !== writer) return;
      const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
      for (const fd of fds) {
        const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
        if (!wanted.has(target)) continue;
        if (writer) {
          const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8").catch(() => "");
          const flags = /^flags:\s+([0-7]+)/m.exec(info)?.[1];
          if (!flags || ![1, 2].includes(parseInt(flags, 8) & 3)) continue;
        }
        found.push([Number(pid), target]);
      }
    }),
  );
  return found;
}

async function lsofOpenFiles(paths: string[], writer?: string): Promise<Array<[number, string]>> {
  let stdout = "";
  try {
    // Intersect the selected paths with the named process. Avoid a full
    // system file scan on the common preflight path.
    const fields = writer ? ["-a", "-c", writer, "-F", "pcfan"] : ["-F", "pn"];
    ({ stdout } = await execFileAsync("lsof", [...fields, "--", ...paths], { maxBuffer: 4 * 1024 * 1024, timeout: 3000 }));
  } catch (error) {
    // lsof exits 1 when some path is not open, which is the common case; its output is still valid
    stdout = (error as { stdout?: string }).stdout ?? "";
  }
  const found: Array<[number, string]> = [];
  let pid = 0, commandMatches = false, writable = false;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      commandMatches = writable = false;
    } else if (line.startsWith("c")) commandMatches = line.slice(1) === writer;
    else if (line.startsWith("f")) writable = false;
    else if (line.startsWith("a")) writable = line === "au" || line === "aw";
    else if (line.startsWith("n") && pid && (!writer || (commandMatches && writable)))
      found.push([pid, line.slice(1)]);
  }
  return found;
}
