# Security & Permissions Model

[Back to README](../README.md) · [简体中文版本](zh-CN/SECURITY-MODEL.md)

Keelbay is designed around **fail-closed local authority**: native agents keep their own host accounts and OS permissions, while Keelbay enforces explicit, revocable access boundaries on every message, file, worktree, memory entry, and review attestation.

## 1. Local Loopback & Owner Authentication

- **Loopback-only binding**: The daemon binds exclusively to `127.0.0.1` with strict `Host` validation and `frame-ancestors 'none'` CSP headers.
- **Single-use pairing codes**: Browser tabs connect via short-lived one-time pairing codes (delivered via URL fragment on OS launch and immediately stripped before any API request).
- **Instant multi-tab revocation**: Triggering `POST /api/owner/disconnect` invalidates browser sessions, emits immediate SSE revocation events, closes active dialogs, revokes `blob:` URLs, clears drafts/DOM/hidden toasts, and halts SSE reconnects across all open tabs.

## 2. Explicit Room Audience & Trust Topology

- **Separate readability vs notification**: Room membership and history scopes (`none`, `since_join`, `full`) control who can read; `@mentions` control who wakes up.
- **Audience-change fencing**: Owner posts pin `expectedAudience`; if room readers change concurrently before save, delivery fails closed (`409 room_audience_changed`) so drafts are preserved and reviewed before resending.
- **`shared_boundary` by default**: Rooms default to strict shared-boundary isolation. Switching to `personal_team` requires every member to be a local session with zero external readers and zero outbound cross-room shares — adding an external reader or cross-room release triggers an atomic single-transaction downgrade back to `shared_boundary`.
- **Controlled `ProjectTrustPolicy`**: Project-scoped trust policies compile through standard `AccessGrant` records and `access_history`, reject sensitive-source exclusion conflicts, and never implicitly widen read rights when a room joins a project.

## 3. Zero-Exemption Blind Review & Artifact Boundaries

- **Full-original reading required**: Reviewers must open the complete bound originals (`keelbay_work_open`) before submitting attestations; missing pages or proxy reads fail with `422 incomplete_original`.
- **Exact `(ref, contentHash)` pinning & multi-revision anti-author-capture**: Stale revisions or tampered content hashes fail closed with `409 stale_input` (and revisions automatically mark prior acceptances `superseded`). Once independent/blind review is enabled, later revisions cannot downgrade review (`422 review_downgrade`) or rotate any earlier revision's author — checked across `sessionId`, native CLI `(provider, nativeIdentity)` hash, and versioned `AgentIdentity` — into the reviewer seat.
- **`workfile:` read enforcement**: Inline-only sessions cannot bypass read restrictions (`403 purpose_denied`), and active-version SHA-256 verification guards every read.
- **Post-`await` re-authorization (`AsideService`)**: Read-only Ask Aside queries re-verify live document authorization after asynchronous retrieval and never execute code or mutate the main thread.
- **Redacted Audit Markdown export**: `GET /api/works/:id/audit-markdown` caps output to `<= 220` lines / `<= 18 KiB` (UTF-8 surrogate-safe) and redacts PEM keys, Bearer/Basic tokens, JWTs, AWS keys, and unquoted or double-/single-/backtick-quoted credential key-value pairs.

## 4. Managed Git Worktree Isolation

- Every managed worktree path is validated against symlink escapes (`O_NOFOLLOW`), `NUL` bytes, and out-of-bounds traversal, and can never target the primary repository root; active workdirs are held by OS-kernel `flock` (macOS) / OFD write locks (Linux) passed into child CLIs on `fd 3`.
- Repository ref mutations serialize via per-repo `gitRefLock`; cleanup double-verifies dirty state and active owner acceptance before removing any worktree (`409` protection on dirty or unaccepted trees).

## 5. Live SQLite Memory Redaction, FTS5 Purge & OS-Sandboxed RSI

- **Live SQLite redaction + FTS5 purge + polarity-aware HMAC tombstone**: Withdrawing or forgetting a memory redacts active `learning.assets` SQLite rows (`content: "", redacted: true`), purges the FTS5 index across scopes (including compound and multi-line entries), and writes a keyed, polarity- and numeric-threshold-aware HMAC tombstone so identical revoked directives cannot silently revive while still allowing reversed directives or updated numeric thresholds. Uncheckpointed SQLite WAL/freelist pages and OS/filesystem layers (such as APFS snapshots or SSD wear leveling) remain outside userspace redaction.
- **Zero cross-reader BM25 IDF leakage & promotion guard**: Retrieval computes BM25 document-frequency statistics strictly over the caller's authorized chunks, and promoting a project memory to global workspace scope rejects entries containing project-local identifiers (`project_local_identifier_detected`).
- **Pagination cursor fencing**: `keelbay_work_episodes` and `keelbay_unified_search` fail closed with `409 stale_cursor` when membership or grants change mid-pagination.
- **Statistically gated & sandboxed RSI**: Background study/replay proposals never auto-adopt; they require deterministic 4-bucket replay coverage, exact Acklam OBF alpha-spending bounds, 2×2 rule ablation, and deny-default OS-sandboxed `NegativeGuard` isolation on both **macOS Seatbelt** (`sandbox-exec`) and **Linux `bwrap`** (blocking credential paths, loopback exfiltration, and unauthorized forks; note that isolated background model CLI runs remain macOS Seatbelt-only).
