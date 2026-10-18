[English](README.md) | [日本語](README.ja.md)

# dsh-chatgpt-plan

Use your own ChatGPT plan in
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Install
this plugin into a DSH profile, sign in independently with **Continue with
ChatGPT**, authorize plan usage, and pick an eligible model from the
**ChatGPT Plan** provider in the DSH model selector.

This is an unofficial, MIT-licensed local plugin. Every user authorizes their
own account; the package contains no accounts, credentials, or shared quota.
It implements the publicly documented "Sign in with ChatGPT" protocol surface
for open-source applications: no API key is required, and it never reads or
imports other apps' credential files (Codex, Pi, or anything else).

## Requirements

| Component | Version / requirement |
| --- | --- |
| Node.js | **>= 22.19** (must support `AbortSignal.any`) |
| DeepSeek Harness | **0.2.1-alpha.4** or **0.2.1-rc.2** (only these exact versions) |
| ChatGPT account | A plan eligible for OpenAI's current app-integration program, with plan use granted during sign-in |
| Platform | macOS / Linux; the file vault refuses to run on Windows until ACL protection exists (fail-closed) |

Model availability and limits are whatever OpenAI returns for the signed-in
account — the plugin never infers paid status from email or token metadata.
Recheck compatibility after upgrading DSH.

`0.2.1-rc.2` has been exercised for **compatibility, Cordis Loader
composition, and mock SSE streaming only** — a real-account OAuth sign-in and
inference run on rc.2 has **not** been confirmed. The pre-release real-account
checklist (`docs/MANUAL-VERIFICATION.md`) therefore still applies before any
release. Retaining alpha.4 in the compatibility declaration does not imply
that real-account inference has been validated on it either.

## Install

From a packed or published `.tgz`/registry release, install into the DSH
profile you actually use (a DSH profile is the directory `dsh --profile
<name>` opens, e.g. `~/.dsh/profiles/<name>`):

```sh
dsh plugin --profile <profile> add dsh-chatgpt-plan-<version>.tgz
```

`dsh plugin add` records the package in the profile `package.json`
`dependencies`, appends `dsh-chatgpt-plan` to `dsh.profile.bundles`, and
installs it under the profile's `node_modules`. The bundle's
`cordis.patch.yml` then inserts the `chatgpt-plan` entry, which the Cordis
Loader resolves by bare package name at boot.

On rc.2, pnpm may stop with `ERR_PNPM_IGNORED_BUILDS` for pi-ai's unused
Google-provider dependencies. To explicitly deny those build scripts, add
`--allow-build '!@google/genai' --allow-build '!protobufjs'` to the install
command. If an earlier attempt failed, a successful retry may leave the
package installed but absent from `dsh.profile.bundles`; check that list and
add `dsh-chatgpt-plan` manually if missing (see below).

Equivalent manual edit (when not using `dsh plugin`): in the profile's
`package.json`, add `"dsh-chatgpt-plan": "<version-or-file-spec>"` to
`dependencies` and `"dsh-chatgpt-plan"` to `dsh.profile.bundles`, then run
the package manager inside the profile.

Quit DSH completely before installing or upgrading, then reopen it and check
the settings panel for the new section.

## First sign-in

1. Open **Settings → ChatGPT Plan** (the injected settings section) and click
   **Continue with ChatGPT**.
2. The loopback account page opens in your browser. Click **Continue with
   ChatGPT** again to start the OpenAI authorization flow.
3. On `auth.openai.com`, confirm the account and the application name
   **DeepSeek Harness ChatGPT Plan**, and allow plan usage when prompted.
   Signing in *without* granting plan usage stores the identity as
   plan-disabled — it cannot serve inference.
4. Back on the account page, the account shows as connected with its model
   count. If the model list is empty, use **Authorize plan use** (a sign-in
   with `prompt=consent`) or **Refresh model list**.
5. In a DSH session, open the model selector and choose a model under
   **ChatGPT Plan (Sign in with ChatGPT)**.

## Account management page

The plugin runs a management console on `http://127.0.0.1:<port>` (default
preferred port `18762`, falling back to an ephemeral port on conflict). Open
it only through the settings-panel link — the required CSRF token rotates
every launch, so a bookmarked URL alone is not enough.

From the page you can:

- **Continue with ChatGPT** — add an account; each registration stores its
  own tokens and model catalog and is never merged by email address.
- **Switch to this account** — pick the active account. Switching aborts the
  previous account's in-flight requests; exactly one account is active.
- **Rename** — attach a local label such as "Personal" or "Work".
- **Sign in again / Authorize plan use** — re-authenticate an account.
- **Refresh model list** — re-fetch the catalog from `api.openai.com`.
- **Sign out** — attempt remote refresh-token revocation, then clear local
  tokens. The account registration and its issued `client_id` stay so a
  returning sign-in is faster. To fully disconnect the application, use
  ChatGPT settings → security → *Sign in with ChatGPT* → *DeepSeek Harness
  ChatGPT Plan* → disconnect.
- **Network** — choose `system` (environment proxies `HTTP_PROXY`/
  `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`), `direct`, or a bare-origin HTTP(S)
  `proxy` such as `http://127.0.0.1:7890`. This affects only the plugin's
  traffic; the browser uses its own network.

## Security posture

- Credentials live in a per-profile vault at
  `<profile>/data/dsh-chatgpt-plan` (mode `0700`), either in the OS keyring
  (when `@napi-rs/keyring` is installed) or a `0600` state file guarded by a
  `proper-lockfile` lock, `O_NOFOLLOW`, owner/mode/nlink checks, and atomic
  fsync'd writes.
- The management server binds `127.0.0.1` only and gates every request on a
  pinned Host header, an Origin allowlist, and a per-boot CSRF token. No
  token material ever appears in pages, API responses, or logs.
- Uninstalling the plugin does **not** delete credentials; the vault is user
  data and survives removal/reinstall. Delete
  `<profile>/data/dsh-chatgpt-plan` yourself if you want it gone.

See [SECURITY.md](SECURITY.md) for the full policy and reporting channel.

## Limitations

The "Sign in with ChatGPT" integration is a preview program; the direct plan
route accepts a narrower request contract than the public API:

- **Streaming only** — every request is sent with `stream: true`.
- **`store: false` is forced** — nothing is persisted server-side under this
  route; there is no conversation state to resume (`previous_response_id`,
  `conversation`, `background` are dropped).
- **No `system` role items** — they are rewritten to `developer`.
- **Tools must be `function`/`custom`** — they are grouped under one `dsh`
  namespace; other tool types fail the request rather than being sent.
- **No sampling controls** — `temperature`, `top_p`, `top_logprobs`,
  `max_output_tokens`, `service_tier`, `metadata`, and other unsupported
  fields are dropped (see `UNSUPPORTED_REQUEST_KEYS` in `src/adapter.ts`).
- **No fallback** — this route uses only the plan; there is no billing or
  API-key fallback, and no account pooling or rotation (one active account).
- **Token lifetimes are the provider's** — refresh honours
  `earliest_refresh_at`; a lapsed or revoked grant requires signing in again.

## Development

```sh
npm install        # install dependencies
npm run typecheck  # strict TS for src/ and test/
npm test           # builds dist/ first, then runs the vitest suite
npm run build      # emit dist/
npm pack           # create the installable tarball
```

The suite covers the OAuth state machine (PKCE, state/nonce, JWKS negatives,
refresh rotation, revocation), the vault (locking, permissions, backends),
management-server request gates, adapter payload enforcement, real pi-ai
streaming over a local SSE server, and a real Cordis Loader composition that
boots the packaged plugin from a scratch profile, including registration,
refresh, and disposal against the real DSH LLM registry.

**All automated tests are mock-only**: OAuth/JWKS/token endpoints, the
Responses SSE stream, and the OS keyring are doubled. No test talks to a real
ChatGPT account; see `docs/MANUAL-VERIFICATION.md` for the real-account
checklist that must be run before release.

## Layout

```
src/types.ts       wire + persisted schemas (zod), token-free views, PlanError
src/storage.ts     credential vault: keyring or locked 0600 file, atomic writes
src/oauth.ts       AuthManager: PKCE sign-in, refresh, revocation, 401 retry
src/network.ts     per-plugin dispatcher: system/direct/proxy, persisted in vault
src/adapter.ts     PiAiAdapter wiring: catalog, planPayload enforcement, seams
src/management.ts  loopback console: Host/Origin/CSRF gates, token-free API
src/index.ts       Cordis function plugin: name/inject/Config/apply + teardown
client.js          settings-panel module (reads __DSH_CHATGPT_PLAN__ global)
test/              vitest suite incl. real Loader composition + SSE streams
docs/              RESEARCH.md, DESIGN.md, MANUAL-VERIFICATION.md
```

## License and attribution

MIT (see [LICENSE](LICENSE)). Concepts were ported from the MIT-licensed
reference plugin `dsh-chatgpt-plan` by DSH ChatGPT Plan contributors.
OpenAI's `sign-in-with-chatgpt-devkit` was **not** incorporated — it is under
a noncommercial license; no devkit code, assets, or protocol implementation
was read or copied. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
