# Manual verification — real ChatGPT account

The automated suite is **mock-only**: every OAuth, JWKS, token, catalog, and
Responses endpoint is doubled, the OS keyring is mocked, and the LLM service
is a recording stub in the Loader test. Before publishing or upgrading the
`engines.dsh` range, run this checklist against a real account on a scratch
profile. Do not use a daily-driver profile.

## Prerequisites

- Node.js >= 22.19, npm.
- A DeepSeek Harness `0.2.1-alpha.4` install with the `dsh` CLI on PATH (the
  desktop app's bundled CLI works too).
- A ChatGPT account eligible for OpenAI's current plan-integration program.

## Checklist

1. **Build and pack**

   ```sh
   npm ci
   npm run typecheck
   npm test          # builds dist/, then runs the suite
   npm pack          # produces dsh-chatgpt-plan-<version>.tgz
   ```

   Expected: all steps exit 0; `npm pack --dry-run` lists only `dist/`,
   `client.js`, `cordis.patch.yml`, `README.md`, `LICENSE`, `SECURITY.md`,
   `THIRD_PARTY_NOTICES.md`, `package.json`.

2. **Install into a scratch profile**

   ```sh
   dsh plugin --profile verify-chatgpt add dsh-chatgpt-plan-<version>.tgz
   ```

   Expected: the profile's `package.json` gains the dependency and lists
   `dsh-chatgpt-plan` under `dsh.profile.bundles`; the package lands in the
   profile's `node_modules`. If the profile does not exist yet, create it
   with the `add` command or let `dsh --profile verify-chatgpt` initialize
   it once, quit, then install.

3. **Launch the profile**

   ```sh
   dsh --profile verify-chatgpt web   # or the desktop app on this profile
   ```

   Expected: startup has no `skipping profile bundle` warnings; the plugin
   entry `chatgpt-plan` activates (Loader diagnostics show no stalled
   entry).

4. **Open the settings panel**

   Expected: Settings shows a **ChatGPT Plan** section injected by
   `client.js` with "No ChatGPT plan connected" and a **Continue with
   ChatGPT** link. No tokens or account internals appear anywhere.

5. **Open the management page**

   Click the link. Expected: a browser opens `http://127.0.0.1:<port>/`
   showing the English account console (accounts list, network section,
   Continue with ChatGPT button). Reloading works; copying the URL into a
   fresh tab may show an Invalid CSRF notice — that is expected (the token
   is per-page through the injected global).

6. **Browser sign-in**

   Click **Continue with ChatGPT** on the management page. Expected:
   redirect to `auth.openai.com` showing application name **DeepSeek Harness
   ChatGPT Plan**; approve the account and grant plan usage; the browser
   lands back on the console and the account appears as connected with a
   model count. Check that the address bar no longer carries `code`/`state`.

7. **Verify the model list**

   Expected: the account row shows `Using your ChatGPT plan · N models`. In
   a DSH session, the model selector lists those models under **ChatGPT
   Plan (Sign in with ChatGPT)**. Click **Refresh model list** on the
   console to confirm the catalog re-fetch works.

8. **Inference**

   Send "Reply with exactly: ok". Expected: streamed response arrives; DSH
   renders text deltas and a clean finish. No `store`, `temperature`, or
   `system`-role rejection errors.

9. **Tool call**

   In a session with tools enabled (e.g. a workspace task), prompt something
   that requires a local tool. Expected: the model emits a function call
   inside the `dsh` namespace, DSH executes it, and the answer completes —
   no "unsupported tool type" error.

10. **Switch account**

    On the console, add a second account (or the same identity again) with
    **Add account · Continue with ChatGPT**, then **Switch to this
    account**. Expected: the model selector refreshes to the new account's
    catalog; an in-flight request on the old account aborts cleanly.
    Switching back restores the first account's models.

11. **Sign out and revoke**

    On the console, **Sign out** the active account. Expected: the account
    shows "Signed out" (registration kept), inference requests now fail with
    an AUTH error, and — when the network allowed it — the refresh token was
    revoked remotely. To fully disconnect, visit ChatGPT settings →
    security → *Sign in with ChatGPT* → *DeepSeek Harness ChatGPT Plan* →
    disconnect; the console's sign-out alone clears local credentials.

12. **Persistence across reinstall**

    Quit DSH, `dsh plugin --profile verify-chatgpt remove dsh-chatgpt-plan`,
    then `add` the tarball again and relaunch. Expected: the previously
    authorized accounts are still listed (the vault at
    `<profile>/data/dsh-chatgpt-plan` survives removal) and the active
    account's models are back without re-signing-in. Removing the vault
    directory is the only credential-deletion path.

13. **Vault permissions spot-check**

    ```sh
    ls -ld <profile>/data/dsh-chatgpt-plan
    ls -l  <profile>/data/dsh-chatgpt-plan
    ```

    Expected: directory `0700` owned by you; `state.json` `0600` (or absent
    when the keyring backend was selected — check `backend.json`).

## Notes

- Keep the scratch profile. If a later alpha bumps the wire format, repeat
  the checklist on it instead of mutating a profile you care about.
- Any deviation — a stalled plugin entry, an empty catalog after consent, a
  401 loop, a hanging stream — is a release blocker; capture the management
  page's notice text and the DSH logs before filing.
