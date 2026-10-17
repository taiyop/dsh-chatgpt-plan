import type { Agent, Dispatcher, EnvHttpProxyAgent, ProxyAgent } from 'undici';

import type { Vault } from './storage.ts';
import { PlanError } from './types.ts';
import type { NetworkConfig } from './types.ts';

/**
 * Per-plugin network transport. The plugin owns private undici dispatchers —
 * the process-wide fetch and global dispatcher are never touched.
 *
 * Configuration persists in the vault state (`network` field), so reads and
 * writes ride the vault's existing cross-process lock and atomic write path.
 */

/** The surface a dispatcher must expose to this plugin; mocks satisfy it. */
export interface DispatcherLike {
  close(): Promise<void>;
}

/** The three undici agent classes this plugin may construct. */
export interface NetworkAgents {
  Agent: new (options?: Agent.Options) => DispatcherLike;
  ProxyAgent: new (options: string | ProxyAgent.Options) => DispatcherLike;
  EnvHttpProxyAgent: new (options?: EnvHttpProxyAgent.Options) => DispatcherLike;
}

export interface NetworkOptions {
  vault: Vault;
  /** Fetch implementation to wrap; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Environment source for 'system' proxy discovery; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Agent module loader; injectable so tests substitute a fake undici. */
  agents?: () => Promise<NetworkAgents>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Validate a network configuration value. `system` reads proxy environment
 * variables through undici's EnvHttpProxyAgent; `direct` uses a plain Agent;
 * `proxy` uses a ProxyAgent pointed at a bare http(s) origin — credentials,
 * paths, queries, and fragments are refused because a proxy URL is config,
 * not a credential store.
 */
export function validateNetworkConfig(value: unknown): NetworkConfig {
  const record =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const mode = record.mode ?? 'system';
  if (mode !== 'system' && mode !== 'direct' && mode !== 'proxy') {
    throw new PlanError(
      'misconfigured',
      'network mode must be "system", "direct", or "proxy"',
    );
  }
  if (mode !== 'proxy') return { mode };
  const proxyUrl = record.proxyUrl;
  if (typeof proxyUrl !== 'string' || proxyUrl === '') {
    throw new PlanError('misconfigured', 'proxy mode requires a proxy URL');
  }
  let url: URL;
  try {
    url = new URL(proxyUrl);
  } catch (err) {
    void err;
    throw new PlanError('misconfigured', 'proxy URL is not a valid URL');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/'
  ) {
    throw new PlanError(
      'misconfigured',
      'proxy URL must be a bare http(s) origin without credentials, path, or query',
    );
  }
  return { mode, proxyUrl: url.origin };
}

export class Network {
  private readonly vault: Vault;
  private readonly fetchImpl: typeof fetch;
  private readonly env: Record<string, string | undefined>;
  private readonly agents: () => Promise<NetworkAgents>;

  private config: NetworkConfig = { mode: 'system' };
  /** Lazy dispatcher for the current config; replaced on configure(). */
  private pendingDispatcher: Promise<DispatcherLike> | null = null;
  /** Superseded dispatchers awaiting drain-and-close. */
  private retired: Promise<DispatcherLike>[] = [];
  private closed = false;

  constructor(options: NetworkOptions) {
    this.vault = options.vault;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.env = options.env ?? process.env;
    this.agents = options.agents ?? (() => import('undici'));
  }

  /** Load the persisted network config; an invalid stored value fails loud. */
  async initialize(): Promise<void> {
    const state = await this.vault.read();
    if (state.network !== undefined) {
      this.config = validateNetworkConfig(state.network);
    }
  }

  /** Current effective configuration. */
  status(): NetworkConfig {
    return { ...this.config };
  }

  /**
   * Validate and persist a new configuration, then retire the previous
   * dispatcher. A retired dispatcher closes only after its promise settles —
   * Agent.close() itself drains in-flight requests before releasing sockets.
   */
  async configure(value: unknown): Promise<NetworkConfig> {
    if (this.closed) throw new PlanError('closed', 'network is closed');
    const next = validateNetworkConfig(value);
    await this.vault.transaction((state) => {
      state.network = next;
    });
    if (this.pendingDispatcher) this.retired.push(this.pendingDispatcher);
    this.pendingDispatcher = null;
    this.config = next;
    for (const pending of this.retired.splice(0)) {
      void pending.then(
        (agent) => agent.close(),
        () => undefined,
      );
    }
    return this.status();
  }

  /** Memoized dispatcher construction for the current configuration. */
  private dispatcher(): Promise<DispatcherLike> {
    if (!this.pendingDispatcher) {
      const config = this.config;
      const env = this.env;
      const pending = this.agents().then(({ Agent, ProxyAgent, EnvHttpProxyAgent }) => {
        if (config.mode === 'direct') return new Agent();
        if (config.mode === 'proxy') {
          const proxyUrl = config.proxyUrl;
          if (proxyUrl === undefined) {
            throw new PlanError('misconfigured', 'proxy mode requires a proxy URL');
          }
          return new ProxyAgent(proxyUrl);
        }
        return new EnvHttpProxyAgent({
          httpProxy:
            env.http_proxy ?? env.HTTP_PROXY ?? env.all_proxy ?? env.ALL_PROXY ?? '',
          httpsProxy:
            env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY ?? '',
          noProxy: env.no_proxy ?? env.NO_PROXY ?? '',
        });
      });
      this.pendingDispatcher = pending;
      pending.catch(() => {
        if (this.pendingDispatcher === pending) this.pendingDispatcher = null;
      });
    }
    return this.pendingDispatcher;
  }

  /**
   * Plugin-scoped fetch. Loopback targets (the OAuth callback listener) never
   * touch the dispatcher; everything else rides the configured agent with
   * redirects refused, matching the account manager's policy.
   */
  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    if (this.closed) {
      throw new PlanError('closed', 'network is closed');
    }
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    try {
      const dispatcher = loopback ? undefined : await this.dispatcher();
      return await this.fetchImpl(input, {
        ...init,
        redirect: 'error',
        ...(dispatcher === undefined ? {} : { dispatcher: dispatcher as Dispatcher }),
      });
    } catch (err) {
      if (
        init?.signal?.aborted ||
        (input instanceof Request && input.signal.aborted)
      ) {
        throw err;
      }
      if (err instanceof PlanError) throw err;
      throw new PlanError('provider-unreachable', 'network request failed', {
        cause: err instanceof Error ? err : undefined,
      });
    }
  };

  /** Close every live and retired dispatcher after their work settles. */
  async close(): Promise<void> {
    this.closed = true;
    const pending = this.retired.splice(0);
    if (this.pendingDispatcher) pending.push(this.pendingDispatcher);
    this.pendingDispatcher = null;
    await Promise.allSettled(pending.map(async (p) => (await p).close()));
  }
}
