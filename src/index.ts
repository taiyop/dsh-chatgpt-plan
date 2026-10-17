export {
  AccountSchema,
  AccountStatusSchema,
  CatalogModelSchema,
  NetworkConfigSchema,
  PlanError,
  REQUIRED_PLAN_SCOPES,
  StateSchema,
  TokenSetSchema,
  deriveAccountId,
  hasPlanScopes,
  providerErrorCode,
  toAccountView,
  toStatusView,
} from './types.ts';
export type {
  Account,
  AccountStatus,
  AccountView,
  CatalogModel,
  NetworkConfig,
  PlanErrorCode,
  PlanErrorOptions,
  State,
  StatusView,
  TokenSet,
} from './types.ts';

export { KEYRING_SERVICE, NapiKeyring, openVault } from './storage.ts';
export type { BackendKind, Keyring, Vault, VaultOptions } from './storage.ts';

export {
  AGENT_NAME,
  AUTHORIZE_ENDPOINT,
  AuthManager,
  DISCOVERY_URL,
  INITIAL_CLIENT_ID,
  ISSUER,
  JWKS_URI,
  MODELS_URL,
  RESOURCE,
  RESPONSES_URL,
  SCOPES,
  TOKEN_ENDPOINT,
} from './oauth.ts';
export type { AuthManagerOptions } from './oauth.ts';

export { Network, validateNetworkConfig } from './network.ts';
export type { DispatcherLike, NetworkAgents, NetworkOptions } from './network.ts';

export { DISPLAY_NAME, PROVIDER, catalogModels, createAdapter, planPayload } from './adapter.ts';
export type { AdapterContext, AdapterDeps, PlanAuthSource, ResponsesApi } from './adapter.ts';

export { equalSecret, USAGE_URL } from './oauth.ts';
export { managementHtml, startManagement } from './management.ts';
export type { Management, ManagementOptions, ManagementStatus } from './management.ts';

// ---- Cordis function plugin ----------------------------------------------------

import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Context } from '@deepseek-ai/cordis';
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import z from '@deepseek-ai/schemastery';
import * as responses from '@earendil-works/pi-ai/api/openai-responses';

import { createAdapter, PROVIDER } from './adapter.ts';
import type { Management } from './management.ts';
import { startManagement } from './management.ts';
import { Network } from './network.ts';
import { AuthManager } from './oauth.ts';
import { openVault } from './storage.ts';

/**
 * Structured index injection row, mirrored from
 * `@deepseek-ai/dsh-host-webserver` (`src/injections.ts`) so the
 * `webserver/index-inject` listener stays typed without depending on that
 * package; this plugin only ever contributes `global` rows.
 */
type WebserverIndexInjection =
  | { kind: 'global'; name: string; value: unknown }
  | { kind: 'script'; placement: 'head' | 'body'; text: string }
  | { kind: 'script-src'; placement: 'head' | 'body'; src: string }
  | { kind: 'script-preload'; src: string }
  | { kind: 'style'; text: string }
  | { kind: 'html'; placement: 'head' | 'body'; html: string };

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Collect the structured index injection table. Emitted on every index
     * render and every worker boot-payload request; listeners push their
     * current rows, so a row's data is read fresh at emit time.
     * @param table - Mutable row table; listeners append in activation order.
     * @mode emit
     */
    'webserver/index-inject'(table: WebserverIndexInjection[]): void;
  }
}

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'chatgpt-plan';
/** The only capability service this plugin requires: the LLM registry. */
export const inject = ['llm'];

/** Deployment-tunable plugin configuration. */
export interface Config {
  /** Preferred loopback port for the management server; 0 picks ephemeral. */
  managementPort?: number;
}

/** Schemastery config for Loader defaults and generated configuration docs. */
export const Config: z<Config> = z.object({
  managementPort: z.number().step(1).min(0).max(65535).default(18762),
});

interface StorageLocation {
  directory: string;
  profile: string;
}

/**
 * Resolve the vault root from the Cordis base URL: a `file:` URL names the
 * owning DSH profile so credentials follow it; any other base URL (or none)
 * falls back to the legacy machine-wide directory used by standalone
 * compositions. Profile paths belong to DSH — never borrow another profile's.
 */
function profileStorage(baseUrl: string | undefined): StorageLocation {
  if (typeof baseUrl === 'string' && baseUrl.startsWith('file:')) {
    const root = fileURLToPath(baseUrl);
    return { directory: join(root, 'data', 'dsh-chatgpt-plan'), profile: basename(root) };
  }
  return { directory: join(homedir(), '.dsh', 'chatgpt-plan'), profile: 'local' };
}

/**
 * Open the vault, network seam, account manager, and loopback console, then
 * register the `chatgpt-plan` LLM route. Teardown rides one effect disposer —
 * Cordis has no `dispose` event; a returned effect disposer runs inside
 * `Fiber._unload`, which awaits each disposable, so the ordered sequence
 * (adapter routes → listener → account manager/vault → dispatchers) is both
 * sequential and quiescent.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const location = profileStorage(ctx.baseUrl);
  const vault = await openVault({ root: location.directory });
  const network = new Network({ vault });
  let replace: (() => void) | undefined;
  const auth = new AuthManager({
    vault,
    fetch: network.fetch,
    onChange: () => replace?.(),
  });
  let management: Management;
  try {
    await network.initialize();
    await auth.initialize();
    management = await startManagement(auth, {
      port: config.managementPort,
      network,
      profile: location.profile,
    });
  } catch (error) {
    // Close everything the open sequence reached; each close is idempotent
    // and the original error is the actionable failure.
    await Promise.allSettled([auth.close(), network.close()]);
    throw error;
  }
  const adapter = createAdapter(auth, {
    PiAiAdapter,
    responses,
    resolveImageAttachmentAccess,
    resolveRetryPolicy,
  }, ctx);
  const handle = ctx.llm.registerAdapter([PROVIDER], adapter);
  // Model pickers refresh on the same event as native provider updates.
  replace = () => handle.replace([PROVIDER]);
  ctx.on('webserver/index-inject', (table) => {
    table.push({
      kind: 'global',
      name: '__DSH_CHATGPT_PLAN__',
      value: { origin: management.origin, csrf: management.csrf },
    });
  });
  ctx.effect(() => async () => {
    handle();
    await management.close();
    await auth.close();
    await network.close();
  }, 'chatgpt-plan: teardown');
}
