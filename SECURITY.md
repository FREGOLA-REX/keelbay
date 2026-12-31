# Security Policy

## Local-First Security Architecture

Keelbay runs exclusively on `127.0.0.1` with zero cloud proxy, zero third-party telemetry, and local SQLite persistence (`~/.keelbay`). Sensitive security boundaries are enforced in the local daemon on every call:

- **One-time browser pairing & instant revocation**: Browser sessions authenticate via single-use pairing codes and revocable session cookies; disconnecting immediately clears active streams, caches, and DOM state.
- **Per-turn scoped MCP authorization**: Every `keelbay_*` MCP tool call is re-validated against the active session, binding epoch, room audience, and work revision.
- **Exact-version blind review**: Reviewers attest exact `(ref, contentHash)` originals (`409 stale_input` on drift) and cannot approve their own outputs.
- **Zero-plaintext memory revocation**: Forgotten memories are scrubbed from disk and blocked from silent revival via HMAC checks.
- **OS-sandboxed background execution**: Optional isolated background checks run under macOS Seatbelt deny-default profiles with loopback and credential-path restrictions.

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
