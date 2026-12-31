# Security Policy

## Local-First Security Architecture

Keelbay runs exclusively on `127.0.0.1` with zero cloud proxy, zero third-party telemetry, and local SQLite persistence (`~/.keelbay`). Sensitive security boundaries are enforced in the local daemon on every call:

- **One-time browser pairing & instant revocation**: Browser sessions authenticate via single-use pairing codes and revocable session cookies; disconnecting immediately clears active streams, caches, and DOM state.
- **Per-turn scoped MCP authorization**: Every `keelbay_*` MCP tool call is re-validated against the active session, binding epoch, room audience, and work revision.
- **Exact-version blind review**: Reviewers attest exact `(ref, contentHash)` originals (`409 stale_input` on drift) and cannot approve their own outputs.
- **Live SQLite redaction & FTS5 purge with HMAC revival guard**: Forgotten memories have their active SQLite content redacted, FTS5 search entries purged, and silent revival blocked via keyed polarity-aware HMAC tombstones (uncheckpointed SQLite WAL/freelist pages, APFS snapshots, and SSD wear leveling sit outside userspace redaction).
- **OS-sandboxed background execution**: `NegativeGuard` checks run under deny-default OS sandboxes on both **macOS Seatbelt** (`sandbox-exec`) and **Linux `bwrap`** (blocking credential paths and loopback exfiltration; isolated background model CLI runs remain macOS Seatbelt-only).

See [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) for the full threat model and boundary specification.

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.1.x` | Yes |
| `< 1.1.0` | Upgrade to `1.1.x` |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories on the repository (`Security` -> `Advisories` -> `New draft security advisory`). Include:

1. A clear description of the boundary violation or exploit path.
2. Minimal reproduction steps (ideally against an isolated `KEELBAY_HOME` directory).
3. Affected version, OS, and Node.js version.

We aim to acknowledge reports within 48 hours and publish coordinated fixes with credit (unless you prefer anonymity).
