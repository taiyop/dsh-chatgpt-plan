# Design — dsh-chatgpt-plan

Status: feature-complete for the phase-2 surface. The package is a Cordis
function plugin (`name` / `inject` / `Config` / `apply` in `src/index.ts`)
that independently authorizes a ChatGPT account through OAuth/OIDC and
exposes eligible plan models through the DSH LLM provider route
`chatgpt-plan`.

## Boundaries

```
src/types.ts       wire + persisted schemas (zod), token-free views, PlanError
src/storage.ts     Vault: whole-state snapshot, cross-process lock, file/keyring
src/oauth.ts       AuthManager: sign-in lifecycle, refresh, logout, selection,
                   plan-route fetch (allowlist + bearer + single 401 rotation)
src/network.ts     Network: per-plugin undici dispatchers; config lives in
                   vault state (system | direct | bare-origin proxy)
src/adapter.ts     createAdapter → real PiAiAdapter: catalog projection,
                   planPayload request enforcement, attachment/fs seams
src/management.ts  loopback console: Host/Origin/CSRF gates, token-free API,
                   single effect-owned server lifetime
src/index.ts       Cordis apply(): vault open → network → auth → management
                   → adapter registration → index-inject → one teardown effect
client.js          settings-panel module; reads the __DSH_CHATGPT_PLAN__
                   index-inject global (management origin + per-boot CSRF)
test/              vitest; injected fetch/clock/JWKS, mock keyring, mkdtemp
                   roots, local SSE servers, real Loader composition
```

The vault root derives from `ctx.baseUrl`: a `file:` URL names the owning DSH
profile (`<profile>/data/dsh-chatgpt-plan`); anything else falls back to
`~/.dsh/chatgpt-plan` for standalone compositions.

## Protocol decisions

- Endpoints are compile-time constants (`src/oauth.ts`); they are not
  configurable in production wiring — injection points (`fetch`, `jwks`,
  `now`) exist for tests only.
- Authorization request always carries `response_type=code`, the full scope
  list, `resource`, PKCE `S256`, fresh `state` + `nonce`, and the persisted
  `ext_agent_host_id` (`urn:uuid:<UUIDv4>` created at vault open, i.e. before
  any OAuth). First-time sign-in sends `client_id=dynamic_agent_client` +
  `agent_name_hint="DeepSeek Harness ChatGPT Plan"`; returning sign-in uses
  the issued `client_id`, omits the hint name, and adds `id_token_hint` when
  a previous ID token was retained. `prompt=consent` only via the explicit
  enable-plan flag. `force_reconsent` is never emitted.
- The issued `client_id` is taken from the callback `client_id` parameter
  (required and non-dynamic on first sign-in; must match the account on
  returning sign-in). A `client_id` in the token response, when present, must
  match the resolved value.
- Callback validation: duplicate security parameters are rejected; the
  attempt is consumed exactly once via constant-time state comparison;
  expiry and generation are checked before the code exchange, and the
  generation is re-checked inside the commit transaction so a
  cancel/close/superseding `begin()` can never commit.
- ID tokens are verified with `jose` (RS256 only): fixed issuer, issued-client
  audience, required `sub`/`exp`/`iat`, nonce on sign-in (never on refresh),
  non-empty `sub`, and `azp` required when `aud` is multi-valued. A rotated
  refresh `id_token` whose subject does not match the account is rejected
  without touching stored credentials.
- Refresh policy: only when the access token is within 60 s of expiry, never
  before `earliest_refresh_at` (wire: epoch seconds or ISO string), never in
  the background. Terminal OAuth error codes clear tokens and mark the
  account `expired` — committed before the error surfaces — while transient
  failures preserve credentials.
- Scope handling follows standard OAuth: an omitted `scope` on refresh
  retains the previous list; an explicitly reduced list is honored and drops
  the model catalog when the plan scopes (`resource.invoke` +
  `chatgpt.tokens.use.direct`) are lost. Sign-in requires the `scope` field
  to be present. Absent plan scopes persist the identity as `plan-disabled`;
  nothing infers paid status from email or JWT metadata.
- Logout: aborts the account's bound requests first, awaits any in-flight
  refresh so it cannot resurrect tokens, then attempts remote revocation via
  the discovery `revocation_endpoint` — accepted only when it is exactly an
  `https://auth.openai.com` URL, redirects refused, at most two attempts on
  5xx/network — then clears tokens/models locally regardless and reports
  `remoteRevoked`. The host id and account↔client_id mapping survive logout.
- Nothing is logged that contains callback URLs, authorization URLs, PII,
  or token material. `PlanError` carries only a fixed summary plus
  whitelisted structured fields (`code`, `status`, sanitized `providerCode`,
  `requestId`, `retryAt`).

## Storage decisions

- One `proper-lockfile` lock on `<root>/vault.lock` covers both backend I/O
  and the whole read/decide/network-refresh/replace transaction. Stale
  detection is mtime-based (`stale`) plus a heartbeat (`update`); acquisition
  is bounded by `lockAcquireMs`. No PID-based stealing.
- Vault root must be a real (non-symlink) directory owned by the current
  user with mode `0700` on POSIX. Credential files are opened with
  `O_NOFOLLOW` and must be regular files with `nlink === 1`, matching owner,
  and no group/other permission bits. Writes go to an exclusive `0600` temp
  file, fsync, atomic rename, directory fsync, temp cleanup on failure.
  Persisted bytes are size-bounded and zod-validated.
- Backend selection is persisted in `backend.json`. `auto` probes the keyring
  once at first initialization and falls back to `file` only then; an
  established `keyring` marker never downgrades silently. The file backend
  refuses `win32` (fail-closed until ACL protection exists).
- The keyring backend stores the whole state JSON under service
  `dsh-chatgpt-plan`, account key = sha256 of the canonical vault root, so
  state survives uninstall/reinstall and never scans or imports other apps'
  data (incl. Codex).
- `close()` stops admission and awaits in-flight transactions. There is no
  module-level mutable state; tests may create any number of vaults.
- `network` configuration is a field of the vault state (`system` /
  `direct` / `proxy`), not a separate file, so it moves with the account
  data and changes are committed atomically with everything else.

## Provider route

- `createAdapter` builds a real `PiAiAdapter` whose profile map is memoized
  on the token-free `AccountView` fingerprint: any account status, model
  list, or label change produces a fresh immutable profile for the next
  operation (and `handle.replace` refreshes selectors).
- Signed-in profiles route `stream`/`streamSimple` through pi-ai's real
  `openai-responses` implementation. The injected `fetch` is
  `auth.fetchInference`: URL allowlist (`api.openai.com/v1/responses`
  exactly), bearer injection from the vault, at most one forced
  refresh+retry on 401, and the per-account generation signal composed with
  the caller's signal — switching or signing out aborts bound streams.
- `planPayload` enforces the direct-plan contract on whatever pi-ai
  assembled: `store:false` + `stream:true` forced, the unsupported-key list
  dropped, `input` required to be a full array, `system` items rewritten to
  `developer`, and `function`/`custom` tools grouped under one `dsh`
  namespace (already-grouped namespaces pass through; any other tool type
  fails the request).
- The pi-ai credential store is deliberately inert — the vault owns all
  durable credential material, so `modify` fails loud instead of splitting
  ownership.
- Image input flows through the host's attachment seams only:
  `resolveAttachments` reads `ctx.get('attachments')` and
  `resolveImageAccess` maps host paths through `ctx.get('fs')`; absent
  services degrade to pi-ai's own `UNSUPPORTED_CONTENT` error, never a
  silent fallback.

## Management server

- Loopback-only HTTP server (`127.0.0.1`, preferred port 18762, ephemeral on
  conflict) owned entirely by the plugin effect.
- Gates, in order: pinned `Host` → `OPTIONS` on the Origin allowlist →
  document routes → `Origin` on POSTs → CSRF (header `x-dsh-csrf` or form
  `csrf`, constant-time, duplicates rejected).
- `/api/*` projections are token-free account/network/status views. HTML is
  a fixed English document with a CSP nonce; `/auth/callback` consumes the
  OAuth attempt once and always `303 /`.
- `webserver/index-inject` contributes one `global` row per render —
  `__DSH_CHATGPT_PLAN__ = { origin, csrf }` — which `client.js` uses to reach
  the console; no token material crosses that boundary either.
- `close()` cancels a pending sign-in, destroys open connections, and awaits
  the server close so teardown is quiescent.

## Lifecycle

`apply()` opens the vault, constructs the network seam and `AuthManager`
(its `onChange` hook later calls the registration's `replace`), starts the
management server, registers `[chatgpt-plan]` with `ctx.llm`, subscribes the
index-inject listener, and returns a single `ctx.effect` disposer that runs
adapter release → management close → auth close → network close in order.
Cordis has no `dispose` event; the effect disposer is awaited inside
`Fiber._unload`, so teardown is both sequential and complete before the
fiber is considered dead. Uninstall therefore stops the server, releases the
route, and drops the vault lock — while leaving the vault bytes on disk so a
reinstall sees the same accounts.

## Test phases

Phase 1–2 unit/integration suites cover: PKCE S256 correctness, fixed DCR
name and persistent host id, returning-client hints, callback
state/nonce/duplicate/replay/expiry validation, RS256 JWKS negative cases
(signature/iss/aud/exp/sub/azp), plan-disabled persistence, wrong-account
reauth preservation, dynamic client_id rejection, per-account abort on
switch, cross-instance single rotation via barriered fetch, terminal vs
transient refresh, scope reduction, logout/refresh overlap,
cancel/close/supersede non-commit, symlink/mode/hardlink refusal, atomic
write, keyring fallback rules, view safety, host/client mapping persistence
across restarts, management Host/Origin/CSRF gates and body caps, network
config validation, `planPayload` enforcement, catalog projection, inert
credential store, and the attachment/fs seam wiring.

Real-composition coverage (policy-required for a product-visible plugin):

- `test/loader.test.ts` boots the packaged `dist/` through the published
  `@deepseek-ai/cordis-plugin-loader` + `-include` inside an `mkdtemp`
  profile whose `node_modules/dsh-chatgpt-plan` is a symlink — the same
  resolution an installed bundle gets. It asserts adapter registration,
  loopback `/api/status`, the index-inject global, `onChange → replace`
  through a real `/api/rename` POST, listener removal and port refusal on
  teardown, vault lock release, and uninstall/reinstall persistence.
- `test/stream.test.ts` drives `PiAiAdapter.stream` over a local SSE server
  through pi-ai's real `openai-responses` streamer and the real
  `fetchInference` path: text deltas + usage-before-finish ordering,
  truncated-stream error finish, caller abort, the single 401 → locked
  refresh → retry with the rotated token (other accounts untouched), and
  refresh-failure surfacing the original 401.

Mock-only caveat: no automated test reaches a real account; the manual
checklist in `MANUAL-VERIFICATION.md` covers the real-account path and must
run before release.
