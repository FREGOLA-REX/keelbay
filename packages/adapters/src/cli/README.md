# CLI process adapters

This directory connects Keelbay to an already running CLI. See the [runtime guide](../../../../docs/ARCHITECTURE.md) for the daemon and the [security model](../../../../docs/SECURITY-MODEL.md) for access boundaries and state invariants.

- `process-discovery.ts` finds live Codex and Claude Code CLI processes and produces endpoints with `pid-<pid>` identities. It skips zombies, desktop processes, app servers and MCP children. A process ID is a discovery hint only. A registered inbox needs an explicit session binding. A new read-only client can call `keelbay_pair` and request owner confirmation in Context.
- `file-inbox-adapter.ts` writes the compiled input under `$KEELBAY_HOME/inbox/<provider>/<nativeIdentity>/`. The default home is `~/.keelbay`. A successful write proves submission. A later inbox acknowledgement or correlated reply can provide `agent_ack`.
- FileInbox stages both files on the same local filesystem. It publishes the envelope first, then the complete text, using hard links that cannot overwrite existing files. On recovery, `verify` checks the pair against the frozen payload and recipient. New envelopes also identify the exact submission. A missing, incomplete or mismatched pair returns `unknown` and blocks automatic resubmission. See the [architecture guide](../../../../docs/ARCHITECTURE.md).

The [native adapter](../native) handles transcript discovery and read-back. Codex and Claude Code support headless turns. Antigravity terminal sessions can resume through ACP with explicit authorization. Its IDE sessions remain read-only. The owner may queue a plain Codex direct message into an existing client. The client controls its own tool configuration.
