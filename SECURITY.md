# Security Policy

## Supported versions

Only the latest published minor line receives security fixes.

| Version | Supported |
| --- | --- |
| 0.2.x | ✅ |
| < 0.2 | ❌ |

## Reporting a vulnerability

Please report suspected vulnerabilities **privately** through the
repository's GitHub Security Advisory channel ("Report a vulnerability" on
the Security tab) rather than opening a public issue. Reports that matter
most: anything that could expose OAuth tokens or ID-token claims, widen the
loopback server's attack surface (DNS rebinding, CSRF, cross-origin reads),
or weaken the OAuth state/PKCE/nonce checks or the vault's permission model.

## Credential storage

- Credentials live in a per-profile vault at
  `<profile>/data/dsh-chatgpt-plan`; a non-`file:` Cordis base URL falls back
  to `~/.dsh/chatgpt-plan`.
- **OS keyring is the preferred backend.** When the optional
  `@napi-rs/keyring` dependency is installed, the whole state JSON is stored
  under service `dsh-chatgpt-plan` with an account key derived from the
  canonical vault path — per-profile isolation, no scanning or importing of
  other applications' credentials.
- **File backend fallback.** The vault root must be a real (non-symlink)
  user-owned directory with mode `0700`; credential files are `0600`, opened
  with `O_NOFOLLOW`, and checked for owner, hardlink count, and permission
  bits. Writes go through an exclusive `0600` temp file, fsync, atomic
  rename, and directory fsync. All access is serialized under a
  `proper-lockfile` lock so the read/decide/refresh/replace sequence is a
  single cross-process transaction.
- The file backend refuses `win32` outright (fail-closed) until ACL-based
  protection exists.
- Uninstalling the plugin does **not** delete the vault; credentials are
  user data. Delete the vault directory manually to erase them.

## Loopback management server

- Binds `127.0.0.1` only — it is never reachable off-machine.
- Every request must carry the pinned `Host` header for the bound port, and
  every state-changing request must pass the Origin allowlist plus a
  per-boot CSRF token (header or form field, constant-time compared). The
  token is handed to the UI through the `webserver/index-inject` global and
  rotates on every launch.
- OAuth callbacks are consumed exactly once; the redirect is always `303 /`
  so `code`/`state` never linger in browser history.

## Token and data hygiene

- No token material — access, refresh, or ID tokens; subjects; callback or
  authorization URLs — ever appears in HTML, API responses, or logs.
  `PlanError` carries only whitelisted fields (`code`, `status`, sanitized
  `providerCode`, `requestId`, `retryAt`).
- The plugin never imports tokens from other applications' files and never
  offers a "paste a token" path; sign-in is the only source of credentials.
- Inference goes only to the allowlisted `https://api.openai.com/v1`
  Responses endpoint (plus the fixed `auth.openai.com` OAuth endpoints); a
  401 triggers at most one forced refresh and retry, never a loop.
- Network configuration (`system`/`direct`/`proxy`) is validated at the
  management API and persisted inside the vault; proxy URLs must be bare
  HTTP(S) origins — no credentials, path, or query.

## Supply chain

- Runtime dependencies are few and pinned in `package-lock.json`; install
  with `npm ci` for a reproducible tree. See `THIRD_PARTY_NOTICES.md` for the
  full license list.
- `@napi-rs/keyring` is optional: when absent or unavailable the vault falls
  back to the locked file backend once, at first initialization, and records
  the choice so a later loss of the keyring never silently downgrades.
- OpenAI's `sign-in-with-chatgpt-devkit` is under a noncommercial license and
  was **not** incorporated: no code, assets, or protocol implementation was
  read or copied. This OAuth flow is implemented independently from the
  publicly documented protocol surface (see `docs/RESEARCH.md`).

This is an independent integration; it is not published by OpenAI or
DeepSeek.
