import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { resolveSemanticCacheDir, resolveSemanticScriptPath } from "../bootstrap.js";
import type { Plugin } from "./host.js";
import { SemanticUnavailableError, semanticPlugin, type SemanticChannels } from "./semantic.js";

const MLX_SEMANTIC_REVISION = "jina-mlx@78122263+3dd4ac90;max32768;cache256MiB";
// 2400 characters (~800 tokens) keeps passages well inside Jina's 32K context while preserving exact UTF-8 coordinates.
const MLX_SEMANTIC_PAGE_CHARS = 2400;

export type LocalMlxOptions = {
  python?: string;
  cacheDir?: string;
  timeoutMs?: number;
  rerank?: boolean;
  scriptPath?: string;
  vectorFloor?: number;
  rerankFloor?: number;
};

type WorkerReply =
  | { id?: number; ok: true; scores: number[] }
  | { id?: number; ok: false; unavailable: boolean; reason: string };

type PendingRequest = {
  id: number;
  resolve: (scores: number[]) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  proc: ChildProcessWithoutNullStreams;
};

/**
 * Fully asynchronous Promise-based local MLX client (zero Worker threads, zero Atomics.wait).
 *
 * - Never blocks the Node.js event loop and is strictly invoked outside SQLite write transactions.
 * - Spawns the pinned Python worker in its own process group (`detached: true`) and sends `SIGKILL`
 *   to the process group on timeout or `close()` so no orphaned Metal/GPU worker can survive.
 */
class LocalMlxClient {
  private child?: ChildProcessWithoutNullStreams;
  private rl?: Interface;
  private stderr = "";
  private closed = false;
  private nextId = 1;
  private queue: PendingRequest[] = [];
  private lastError?: { at: string; stage: string; code: string };
  private readonly python: string;
  private readonly cacheDir: string;
  private readonly scriptPath: string;
  private readonly timeoutMs: number;

  constructor(options: LocalMlxOptions = {}) {
    this.python = options.python ?? process.env.KEELBAY_SEMANTIC_PYTHON ?? "";
    this.cacheDir =
      options.cacheDir ??
      resolveSemanticCacheDir(process.env, process.env.HOME ?? homedir()) ??
      join(homedir(), ".cache", "keelbay", "semantic");
    this.scriptPath = options.scriptPath ?? resolveSemanticScriptPath();
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  private recordError(stage: string, err: unknown) {
    const raw = err instanceof Error ? err.message : String(err ?? "unknown");
    this.lastError = {
      at: new Date().toISOString(),
      stage,
      code: raw.slice(0, 120),
    };
  }

  recentError() {
    return this.lastError;
  }

  private failAll(reason: string) {
    const pending = this.queue.splice(0, this.queue.length);
    for (const item of pending) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(new SemanticUnavailableError(reason));
    }
  }

  private armHeadTimer() {
    const head = this.queue[0];
    if (!head || head.timer) return;
    const timer = setTimeout(() => {
      const idx = this.queue.indexOf(head);
      if (idx >= 0) this.queue.splice(idx, 1);
      if (this.child === head.proc) this.resetChild("semantic_worker_timeout");
      head.reject(new SemanticUnavailableError("semantic_worker_timeout"));
    }, this.timeoutMs);
    timer.unref?.();
    head.timer = timer;
  }

  private killChildProcess(proc: ChildProcessWithoutNullStreams | undefined) {
    if (!proc) return;
    const pid = proc.pid;
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") this.recordError("kill_pgid", err);
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") this.recordError("kill_pid", err);
    }
  }

  private resetChild(reason: string) {
    const rl = this.rl;
    const proc = this.child;
    this.rl = undefined;
    this.child = undefined;
    if (rl) {
      try {
        rl.close();
      } catch (err) {
        this.recordError("rl_close", err);
      }
    }
    this.killChildProcess(proc);
    this.failAll(reason);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closed) throw new SemanticUnavailableError("semantic_client_closed");
    if (!this.python) throw new SemanticUnavailableError("semantic_python_not_configured");
    if (!existsSync(this.python)) throw new SemanticUnavailableError("semantic_python_missing");
    if (!existsSync(this.scriptPath)) throw new SemanticUnavailableError("semantic_worker_script_missing");
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    this.stderr = "";
    const proc = spawn(this.python, [this.scriptPath, "--serve", "--cache-dir", this.cacheDir], {
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    proc.unref();
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const item = this.queue.shift();
      if (!item) return;
      if (item.timer) clearTimeout(item.timer);
      let parsed: WorkerReply;
      try {
        parsed = JSON.parse(line) as WorkerReply;
      } catch (err) {
        this.recordError("parse_reply", err);
        if (this.child === proc) this.resetChild("invalid_semantic_worker_json");
        item.reject(new SemanticUnavailableError("invalid_semantic_worker_json"));
        return;
      }
      if (parsed.id !== undefined && parsed.id !== item.id) {
        this.recordError("reply_id_mismatch", new Error(`${parsed.id}!=${item.id}`));
        if (this.child === proc) this.resetChild("semantic_worker_id_mismatch");
        item.reject(new SemanticUnavailableError("semantic_worker_id_mismatch"));
        return;
      }
      this.armHeadTimer();
      if (!parsed.ok) {
        if (parsed.unavailable) item.reject(new SemanticUnavailableError(parsed.reason));
        else item.reject(new Error(parsed.reason));
        return;
      }
      item.resolve(parsed.scores);
    });
    proc.on("error", (err) => {
      this.recordError("spawn_error", err);
      if (this.child === proc) this.resetChild("semantic_worker_spawn_failed:" + err.message);
    });
    proc.on("exit", (code, signal) => {
      if (this.child === proc) {
        this.resetChild(
          "semantic_worker_exited:" +
            String(code ?? signal ?? "unknown") +
            (this.stderr.trim() ? ":" + this.stderr.trim().slice(-200) : ""),
        );
      }
    });
    this.child = proc;
    this.rl = rl;
    return proc;
  }

  request(req: Record<string, unknown>): Promise<number[]> {
    return new Promise<number[]>((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = this.ensureChild();
      } catch (err) {
        reject(err);
        return;
      }
      const id = this.nextId++;
      const entry: PendingRequest = { id, resolve, reject, proc };
      this.queue.push(entry);
      if (this.queue.length === 1) this.armHeadTimer();
      try {
        proc.stdin.write(JSON.stringify({ ...req, id }) + "\n", (err) => {
          if (!err) return;
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) this.queue.splice(idx, 1);
          if (entry.timer) clearTimeout(entry.timer);
          this.recordError("stdin_write", err);
          if (this.child === proc) this.resetChild("worker_write_failed:" + err.message);
          else this.armHeadTimer();
          reject(new SemanticUnavailableError("worker_write_failed:" + err.message));
        });
      } catch (err) {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        if (entry.timer) clearTimeout(entry.timer);
        this.recordError("stdin_sync_write", err);
        if (this.child === proc) this.resetChild("worker_write_failed:" + (err instanceof Error ? err.message : String(err)));
        else this.armHeadTimer();
        reject(new SemanticUnavailableError("worker_write_failed"));
      }
    });
  }

  clearCache() {
    if (!this.child || this.child.exitCode !== null || this.child.killed) return;
    // Queue `clear_cache` directly onto the FIFO worker stdin stream so in-flight requests
    // finish cleanly without SIGKILLing warm Jina weights; fall back to reset only on failure.
    void this.request({ op: "clear_cache" }).catch(() => {
      if (this.child) this.resetChild("policy_epoch_changed");
    });
  }

  close() {
    this.closed = true;
    this.resetChild("semantic_client_closed");
  }
}

export function localMlxPlugin(options: LocalMlxOptions = {}): Plugin {
  const client = new LocalMlxClient(options);
  const channels: SemanticChannels = {
    revision: MLX_SEMANTIC_REVISION,
    maxChars: MLX_SEMANTIC_PAGE_CHARS,
    vectors: (query, visible) =>
      client.request({
        op: "vectors",
        query,
        texts: [...visible],
        ...(options.vectorFloor !== undefined && { floor: options.vectorFloor }),
      }),
    ...(options.rerank !== false && {
      rerank: (query, visible) =>
        client.request({
          op: "rerank",
          query,
          texts: [...visible],
          ...(options.rerankFloor !== undefined && { floor: options.rerankFloor }),
        }),
    }),
    clearCache: () => client.clearCache(),
  };
  const base = semanticPlugin(channels);
  return {
    ...base,
    install(host) {
      base.install(host);
      host.store.beforeClose(() => client.close());
      return () => client.close();
    },
  };
}
