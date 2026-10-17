# Third-Party Notices

## Runtime dependencies

- **jose** (MIT) — JWT/JWS verification (RS256 ID-token validation).
- **zod** (MIT) — wire and persisted-state validation.
- **proper-lockfile** (MIT) — cross-process interstitial file locking.
- **undici** (MIT) — HTTP client dispatchers for the plugin's network seam
  (system/direct/proxy modes).

## Optional dependencies

- **@napi-rs/keyring** (MIT, optional) — OS credential store backend
  (keychain/libsecret/Windows Credential Manager).

## Peer / host-provided dependencies

These packages are supplied by the DeepSeek Harness host at runtime; they are
declared as peer dependencies and are not redistributed in this package:

- **@deepseek-ai/cordis** (MIT) — plugin framework: contexts, Loader,
  schemastery config surface.
- **@deepseek-ai/schemastery** (MIT) — `Config` schema for Loader defaults.
- **@deepseek-ai/dsh-llm** (MIT) — provider/adapter surface, retry policy
  and image-attachment resolution helpers.
- **@deepseek-ai/dsh-llm-pi-ai** (MIT) — `PiAiAdapter` bridge between the
  Harness LLM API and pi-ai providers.
- **@earendil-works/pi-ai** (MIT) — model provider implementations,
  including the `openai-responses` streamer this route drives.

## Dev dependencies

- **typescript**, **vitest**, **esbuild**, **@types/node**,
  **@types/proper-lockfile**, **@deepseek-ai/cordis-plugin-loader**,
  **@deepseek-ai/cordis-plugin-include**, **node-addon-require-builtin** —
  build and test tooling (see `package.json`).

## Adapted concepts

- **dsh-chatgpt-plan** (reference plugin, MIT, copyright DSH ChatGPT Plan
  contributors) — conventions, endpoint choices, and protocol decisions were
  ported or re-implemented from that MIT-licensed source.

## Explicitly NOT incorporated

`openai/sign-in-with-chatgpt-devkit` (OpenAI Noncommercial License v1.0) was
used only as a license/terms reference during research. **No devkit code,
assets, or protocol implementation was read, copied, or adapted.** The OAuth
flow in this package is implemented independently from the publicly
documented protocol surface.
