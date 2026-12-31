# Getting Started with Keelbay

[Back to README](../README.md) · [简体中文版本](zh-CN/GETTING-STARTED.md)

Keelbay connects your local coding agents (**Codex**, **Claude Code**, and **Antigravity**) into one local-first workspace running on `127.0.0.1` — keeping your existing accounts, subscriptions, and host sandboxes intact.

## Prerequisites

- **OS**: macOS or Linux
- **Runtime**: Node.js `22.13+` (Node 24 recommended) and `npm`
- **Git**: `git` available on `PATH` (for managed Git Worktree isolation)

## 1. Try the 30-Second Interactive Demo

Explore the full workbench with zero API keys or host configuration:

```bash
git clone https://github.com/FREGOLA-REX/keelbay.git
cd keelbay
npm ci
npm run demo
```

The demo boots on <http://127.0.0.1:8787> using an isolated directory (`~/.keelbay/demo`) and opens your browser automatically. Use `-- --no-open` to skip launching the OS browser and print a one-time pairing code in the terminal.

Inside the demo workspace you can immediately explore:

- **Workspace Overview**: Active attention queue (`Needs you`), Projects (`Payments Core`), managed Worktrees, and multi-host sessions.
- **Delivery & Live Git Worktree Diff**: Open **Checkout API** to inspect syntax-highlighted diffs in `src/settlement.ts` and `src/redaction.ts` side by side with the Markdown `settlement-summary` Reader and the independent blind review verdict.
- **Read-Only Ask Aside**: Switch the right pane to **Ask aside** and ask a question about the diff or verdict — answers cite exact authorized originals without waking agents or modifying the thread.
- **Governed Memory & Verified RSI**: Open **Context -> Learning** to inspect adopted project memories and ready-to-review Playbook proposals with live **Adopt** and **Withdraw** controls.

## 2. Connect Your Live Local Sessions

When you are ready to work on real repositories:

```bash
npm run up
```

1. **Pair your browser**: Keelbay opens <http://127.0.0.1:8787> with a one-time pairing fragment (or prints a one-time code with `--no-open`). Data is stored locally in `~/.keelbay` (`KEELBAY_HOME`).
2. **Discover local sessions**: Click **Find sessions** (`+` under **Sessions**), verify each host's provider, directory, and delivery channel, and attach your existing Codex, Claude Code, or Antigravity sessions.
3. **Create a room & assign work**: Click **+ New room**, add your sessions, and click **+ New work** to run parallel steps in isolated Git worktrees with optional independent blind review.
4. **Connect MCP (optional)**: Run `npm run mcp:config` (or `keelbay-mcp --print-config` when installed globally) to generate the MCP server stanza for compatible hosts.

## 3. Offline Package Install

Build and install a self-contained offline tarball (usable from an empty npm cache with zero registry access):

```bash
npm run package:local
npm install --global --offline ./dist/keelbay-workspace-1.1.1.tgz
keelbay --version
keelbay up
```

### Useful CLI Flags & Environment Variables

| Command / Env Var | Purpose |
| --- | --- |
| `keelbay demo [--no-open]` | Launch the preloaded isolated interactive demo (`~/.keelbay/demo`) |
| `keelbay up [--no-open] [--off]` | Start the local workspace; `--off` disables all background memory and RSI activity |
| `keelbay pair` | Issue a fresh one-time browser pairing code for a running daemon |
| `keelbay storage` | Preview unreferenced vault blobs before optional `--reclaim <hash>` |
| `KEELBAY_HOME` | Override the local workspace data directory (default `~/.keelbay`) |
| `KEELBAY_PORT` | Override the loopback HTTP port (default `8787`) |
| `KEELBAY_DISABLE_INTELLIGENCE=1` | Run pure multi-agent collaboration with zero background memory or RSI jobs |
| `KEELBAY_SEMANTIC_CACHE` | Optional Apple Silicon MLX local model cache path (default `~/.cache/keelbay/semantic`); SQLite FTS5 works out of the box without it |
| `KEELBAY_SEMANTIC_PYTHON` | Optional Python binary path for Apple Silicon local MLX semantic reranking |
| `KEELBAY_ISOLATED_CODEX_HOME` | Optional isolated Codex home directory for macOS Seatbelt sandboxed background checks |

## Upgrade & Backup

Before upgrading across releases, stop the running daemon and back up `~/.keelbay` privately. Keelbay enforces a fail-closed monotonic SQLite schema version check on startup and read-only vault inspection to prevent accidental downgrade corruption.
