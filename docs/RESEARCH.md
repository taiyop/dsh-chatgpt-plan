# Research log

Date: 2026-10-16. Research checkout root:
`/Users/taiyop/repos/oss/dsh-chatgpt-plan/research-x7k2p9qm` (not committed; gitignored).

## Sources

| Source | URL | Revision / version | License | Use |
|---|---|---|---|---|
| deepseek-harness (target product) | https://github.com/deepseek-ai/deepseek-harness | `86a402200d95fecef4529d969836f1fe13c6cb0d` (v0.2.1-alpha.4) | MIT | Integration target; read for architecture only in later phases |
| deepseek-harness (target product, rc) | https://github.com/deepseek-ai/deepseek-harness | tag `dsh-v0.2.1-rc.2`, commit `687f282e8625c6b8d11ff58211a90524be2e4317` (npm `0.2.1-rc.2`) | MIT | Second supported release; checked for compatibility / Loader / mock stream (see below) |
| WillQvQ/dsh-chatgpt-plan (reference plugin) | https://github.com/WillQvQ/dsh-chatgpt-plan | `7d1ce4b0e61fdaa5dca8136fb2f352834ae42b8a` (v0.1.3) | MIT, copyright DSH ChatGPT Plan contributors | Reference for conventions; any adapted portions keep MIT attribution |
| openai/sign-in-with-chatgpt-devkit | https://github.com/openai/sign-in-with-chatgpt-devkit | `0a36fefeb913055c8c7a1a29b63d82b96b2e841a` | **OpenAI Noncommercial License v1.0** | LICENSE/README inspected only. **No code or assets were read, copied, or adapted.** |

## DSH 0.2.1-rc.2 (added 2026-10-18)

- Source: tag `dsh-v0.2.1-rc.2`, commit
  `687f282e8625c6b8d11ff58211a90524be2e4317`; the same version is published on
  npm as `@deepseek-ai/dsh@0.2.1-rc.2`.
- Supported range is the exact union `0.2.1-alpha.4 || 0.2.1-rc.2`; future
  versions are not auto-accepted.
- `engines.dsh` check (verified empirically): with the published npm rc.2
  package, the CLI's `engines.dsh` check **rejects** a bare exact pin of
  `0.2.1-alpha.4` (exact mismatch) and **accepts** the union
  `0.2.1-alpha.4 || 0.2.1-rc.2`. Keeping the old exact pin therefore fails at
  boot.
- Verification scope for rc.2 is **compatibility, Cordis Loader composition,
  and mock SSE streaming only**. No real-account OAuth sign-in or inference run
  has been done on rc.2; that remains the pre-release checklist in
  `docs/MANUAL-VERIFICATION.md`.
- Retaining alpha.4's compatibility declaration does not imply a completed
  real-account checklist for either version.

### Verification results

- `npm ci`: clean install succeeds, no peer-resolution overrides used.
- `npm run typecheck`: passes against the rc.2 development dependencies.
- `npm test`: 9 suites, 145 tests pass. Includes real Cordis Loader +
  `LlmRuntime` route registration, replacement on account rename, and route /
  management-server disposal; provider endpoints remain local test doubles.
- `npm pack`: succeeds. The actual tarball installed in an isolated
  `DSH_HOME` with the published rc.2 CLI; `--dump-config` contains the
  `chatgpt-plan` / `dsh-chatgpt-plan` entry without a version exemption.
- Installation caveat: bundled pnpm 12.11.2 requires explicit build decisions
  for `@google/genai` and `protobufjs`. Denying both scripts using
  `--allow-build '!@google/genai' --allow-build '!protobufjs'` allowed a fresh
  install. A retry after a failed add can leave the dependency installed but
  unlisted in `dsh.profile.bundles` (upstream CLI reconciliation only promotes
  newly added dependencies); verify the bundle list after retrying.

To repeat the packaged CLI check without touching a normal profile (macOS /
Linux; run from this repository after `npm test`):

```sh
verify_root=$(mktemp -d)
npm install --prefix "$verify_root/cli" @deepseek-ai/dsh@0.2.1-rc.2
npm pack --pack-destination "$verify_root"
export DSH_HOME="$verify_root/home"
"$verify_root/cli/node_modules/.bin/dsh" --version
"$verify_root/cli/node_modules/.bin/dsh" plugin --profile verify-chatgpt add \
  "$verify_root/dsh-chatgpt-plan-0.2.3.tgz" \
  --allow-build '!@google/genai' --allow-build '!protobufjs'
"$verify_root/cli/node_modules/.bin/dsh" --profile verify-chatgpt --dump-config
```

`--dump-config` verifies bundle composition, not a full desktop/web startup
or real-account inference. The Loader tests exercise plugin activation
separately. No real-account OAuth, inference, or OS-keyring verification was
performed in this compatibility check.

## OpenAI terms context (read 2026-10-16)

- The terms page direct fetch returned HTTP 403; terms content was read via
  the indexed official search surface instead of the raw page (limitation
  noted, wording may drift).
- Terms dated 2026-09-29 require, in substance: our own app name (fixed
  "DeepSeek Harness ChatGPT Plan", no rename setting), a user-controlled
  local runtime, no charging for plan integration, express authorization for
  background use, and not acting as a generic API proxy.

## Protocol facts used (public OAuth/OIDC surface)

- Issuer: `https://auth.openai.com`
- Authorize: `/api/accounts/authorize`; token: `/api/accounts/oauth/token`
- JWKS: `/.well-known/jwks.json`; discovery: `/.well-known/openid-configuration`
- Resource: `https://api.openai.com/v1`
- Scope set: `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`
- First-time sign-in uses `client_id=dynamic_agent_client` plus a fixed
  `agent_name_hint`; the issued `client_id` arrives on the callback and must
  be non-dynamic. Returning sign-in uses the issued `client_id`, omits
  `agent_name_hint`, and may include `id_token_hint`.
- `ext_agent_host_id` is a stable `urn:uuid:<UUIDv4>` persisted before OAuth.
- Loopback redirect `http://127.0.0.1:<ephemeral>/auth/callback`, reused
  verbatim in the code exchange. `response_type=code`, PKCE S256, fresh
  `state`/`nonce`, `resource` and the full scope set on every attempt.
- `prompt=consent` only for an explicit enable-plan action; never
  `force_reconsent`.

## Limitations

- Devkit internals are unknown by policy; the flow here is implemented from
  the documented protocol surface only. Unknown wire details (e.g. exact
  catalog endpoints, `earliest_refresh_at` shape) are coded defensively and
  verified in phase 2+.
- No real-account OAuth or OS keyring verification in phase 1 (not approved);
  tests use an injected fetch, injected JWKS, and a mock keyring.
