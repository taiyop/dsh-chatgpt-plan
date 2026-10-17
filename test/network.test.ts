import { describe, expect, it } from 'vitest';

import { Network, validateNetworkConfig } from '../src/network.ts';
import type { DispatcherLike, NetworkAgents } from '../src/network.ts';
import { openVault } from '../src/storage.ts';
import type { Vault } from '../src/storage.ts';
import { PlanError } from '../src/types.ts';
import { createFetchMock, deferred, tempRoot } from './helpers.ts';
import type { FetchCall } from './helpers.ts';

class FakeDispatcher implements DispatcherLike {
  closed = 0;
  async close(): Promise<void> {
    this.closed += 1;
  }
}

class FakeAgent extends FakeDispatcher {
  constructor(readonly options?: unknown) {
    super();
  }
}

class FakeProxyAgent extends FakeDispatcher {
  static constructed: (string | object)[] = [];
  constructor(readonly options: string | object) {
    super();
    FakeProxyAgent.constructed.push(options);
  }
}

class FakeEnvAgent extends FakeDispatcher {
  static constructed: (object | undefined)[] = [];
  constructor(readonly options?: object) {
    super();
    FakeEnvAgent.constructed.push(options);
  }
}

function fakeAgents(): () => Promise<NetworkAgents> {
  return async () => ({
    Agent: FakeAgent,
    ProxyAgent: FakeProxyAgent,
    EnvHttpProxyAgent: FakeEnvAgent,
  });
}

interface Harness {
  vault: Vault;
  net: Network;
  calls: FetchCall[];
}

async function makeHarness(options?: {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}): Promise<Harness> {
  const root = await tempRoot();
  const vault = await openVault({ root, backend: 'file' });
  const { fetch, calls } = createFetchMock(() => new Response('{}', { status: 200 }));
  const net = new Network({
    vault,
    fetch: options?.fetch ?? fetch,
    env: options?.env ?? {},
    agents: fakeAgents(),
  });
  await net.initialize();
  return { vault, net, calls };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('validateNetworkConfig', () => {
  it('defaults to system and accepts direct', () => {
    expect(validateNetworkConfig(undefined)).toEqual({ mode: 'system' });
    expect(validateNetworkConfig({})).toEqual({ mode: 'system' });
    expect(validateNetworkConfig({ mode: 'system' })).toEqual({ mode: 'system' });
    expect(validateNetworkConfig({ mode: 'direct' })).toEqual({ mode: 'direct' });
  });

  it('rejects unknown modes', () => {
    expect(() => validateNetworkConfig({ mode: 'tunnel' })).toThrowError(PlanError);
    expect(() => validateNetworkConfig({ mode: 'proxy' })).toThrowError(PlanError);
  });

  it('accepts bare http(s) proxy origins and normalizes to the origin', () => {
    expect(validateNetworkConfig({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080' })).toEqual(
      { mode: 'proxy', proxyUrl: 'http://proxy.local:8080' },
    );
    expect(
      validateNetworkConfig({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080/' }),
    ).toEqual({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080' });
    expect(
      validateNetworkConfig({ mode: 'proxy', proxyUrl: 'HTTPS://PROXY.LOCAL:8443/' }),
    ).toEqual({ mode: 'proxy', proxyUrl: 'https://proxy.local:8443' });
  });

  it('rejects proxy URLs with credentials, paths, queries, hashes, or bad schemes', () => {
    const bad = [
      'http://user@proxy.local:8080',
      'http://user:pass@proxy.local:8080',
      'http://proxy.local:8080/path',
      'http://proxy.local:8080/?q=1',
      'http://proxy.local:8080/#f',
      'socks5://proxy.local:1080',
      'not a url',
      '',
    ];
    for (const proxyUrl of bad) {
      expect(() => validateNetworkConfig({ mode: 'proxy', proxyUrl })).toThrowError(PlanError);
    }
  });
});

describe('Network', () => {
  it('dispatches remote requests through the system env agent and skips loopback', async () => {
    FakeEnvAgent.constructed = [];
    const { net, calls } = await makeHarness({
      env: { http_proxy: 'http://h:1', https_proxy: 'https://s:2', no_proxy: 'internal' },
    });
    await net.fetch('https://api.openai.com/v1/responses');
    const init = calls[0]!.init as { dispatcher?: unknown; redirect?: string };
    expect(init.redirect).toBe('error');
    expect(init.dispatcher).toBeInstanceOf(FakeEnvAgent);
    const options = FakeEnvAgent.constructed[0] as {
      httpProxy: string;
      httpsProxy: string;
      noProxy: string;
    };
    expect(options.httpProxy).toBe('http://h:1');
    expect(options.httpsProxy).toBe('https://s:2');
    expect(options.noProxy).toBe('internal');

    // loopback never touches the dispatcher (the OAuth callback listener)
    for (const loopback of [
      'http://127.0.0.1:40123/auth/callback',
      'http://localhost:40123/auth/callback',
      'http://[::1]:40123/auth/callback',
    ]) {
      const before = calls.length;
      await net.fetch(loopback);
      expect((calls[before]!.init as { dispatcher?: unknown }).dispatcher).toBeUndefined();
    }
    // exactly one dispatcher was built for all of the above
    expect(FakeEnvAgent.constructed).toHaveLength(1);
    await net.close();
  });

  it('builds a plain Agent in direct mode and a ProxyAgent in proxy mode', async () => {
    FakeProxyAgent.constructed = [];
    const { net, calls, vault } = await makeHarness();
    await net.configure({ mode: 'direct' });
    await net.fetch('https://api.openai.com/x');
    expect((calls.at(-1)!.init as { dispatcher?: unknown }).dispatcher).toBeInstanceOf(FakeAgent);

    await net.configure({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080' });
    await net.fetch('https://api.openai.com/y');
    const dispatcher = (calls.at(-1)!.init as { dispatcher?: unknown }).dispatcher;
    expect(dispatcher).toBeInstanceOf(FakeProxyAgent);
    expect(FakeProxyAgent.constructed).toEqual(['http://proxy.local:8080']);
    expect((await vault.read()).network).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://proxy.local:8080',
    });
    await net.close();
  });

  it('persists the config in vault state and reloads it on initialize', async () => {
    const { net, vault } = await makeHarness();
    await net.configure({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080' });
    const net2 = new Network({ vault, fetch: async () => new Response('{}'), agents: fakeAgents() });
    await net2.initialize();
    expect(net2.status()).toEqual({ mode: 'proxy', proxyUrl: 'http://proxy.local:8080' });
    await net.close();
    await net2.close();
  });

  it('retires the old dispatcher on reconfigure and closes it after drain', async () => {
    const { net, calls } = await makeHarness();
    await net.fetch('https://api.openai.com/x'); // builds dispatcher #1
    const first = (calls.at(-1)!.init as { dispatcher?: DispatcherLike }).dispatcher!;
    await net.configure({ mode: 'direct' });
    await tick(); // the retired dispatcher closes once its promise settles
    expect((first as FakeDispatcher).closed).toBeGreaterThan(0);
    await net.fetch('https://api.openai.com/y');
    const second = (calls.at(-1)!.init as { dispatcher?: DispatcherLike }).dispatcher!;
    expect(second).toBeInstanceOf(FakeAgent);
    expect(second).not.toBe(first);
    await net.close();
    expect((second as FakeDispatcher).closed).toBeGreaterThan(0);
  });

  it('preserves abort errors and wraps other failures', async () => {
    const { net } = await makeHarness({
      fetch: async () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      net.fetch('https://api.openai.com/x', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const failure = new Error('socket hangup');
    const net2 = new Network({
      vault: await openVault({ root: await tempRoot(), backend: 'file' }),
      fetch: async () => {
        throw failure;
      },
      env: {},
      agents: fakeAgents(),
    });
    await net2.initialize();
    await expect(net2.fetch('https://api.openai.com/x')).rejects.toMatchObject({
      code: 'provider-unreachable',
    });
    await net.close();
    await net2.close();
  });

  it('waits for pending requests before the dispatcher closes', async () => {
    const release = deferred<Response>();
    const { net } = await makeHarness({
      fetch: () => release.promise,
    });
    const inFlight = net.fetch('https://api.openai.com/x');
    await tick();
    release.resolve(new Response('{}'));
    await inFlight;
    await net.close();
  });

  it('rejects work after close', async () => {
    const { net } = await makeHarness();
    await net.close();
    await expect(net.fetch('https://api.openai.com/x')).rejects.toMatchObject({
      code: 'closed',
    });
    await expect(net.configure({ mode: 'direct' })).rejects.toMatchObject({ code: 'closed' });
  });
});
