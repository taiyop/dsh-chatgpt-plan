import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';

import { PROVIDER } from '../src/adapter.ts';
import { apply, Config, inject, name } from '../src/index.ts';
import type { ManagementStatus } from '../src/management.ts';
import { Network } from '../src/network.ts';
import { AuthManager, ISSUER } from '../src/oauth.ts';
import { openVault } from '../src/storage.ts';
import { REQUIRED_PLAN_SCOPES } from '../src/types.ts';
import { httpRequest, tempRoot } from './helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('plugin manifest surface', () => {
  it('exports the Cordis function-plugin contract', () => {
    expect(name).toBe('chatgpt-plan');
    expect(inject).toEqual(['llm']);
    expect(Config({})).toEqual({ managementPort: 18762 });
    expect(() => Config({ managementPort: 1.5 })).toThrow();
    expect(() => Config({ managementPort: 70000 })).toThrow();
  });
});

describe('apply', () => {
  it('registers the provider, index injection, and ordered teardown', async () => {
    const root = await tempRoot();
    // Pre-seed the vault at exactly the root a file: baseUrl resolves to so
    // the onChange → replace path is observable through the live server.
    const vaultDir = join(root, 'my-profile', 'data', 'dsh-chatgpt-plan');
    const seed = await openVault({ root: vaultDir, backend: 'file' });
    await seed.transaction((state) => {
      state.accounts.push({
        id: 'acct-seed',
        issuer: ISSUER,
        subject: 'sub-seed',
        clientId: 'client-seed',
        label: 'Seed account',
        tokens: {
          accessToken: 'seed-at',
          refreshToken: 'seed-rt',
          idToken: 'seed-it',
          scopes: [...REQUIRED_PLAN_SCOPES],
          expiresAt: Date.now() + 3_600_000,
        },
        models: [],
        status: 'connected',
      });
    });
    await seed.close();

    // Teardown-order markers: the adapter handle records directly; the
    // management server is observed through the auth.cancel() it performs;
    // auth and network close are spied at the prototype (still calling through).
    const order: string[] = [];
    const authClose = AuthManager.prototype.close;
    const authCancel = AuthManager.prototype.cancel;
    const netClose = Network.prototype.close;
    vi.spyOn(AuthManager.prototype, 'close').mockImplementation(async function (
      this: AuthManager,
    ) {
      order.push('auth');
      await authClose.call(this);
    });
    vi.spyOn(AuthManager.prototype, 'cancel').mockImplementation(function (
      this: AuthManager,
    ) {
      order.push('management');
      authCancel.call(this);
    });
    vi.spyOn(Network.prototype, 'close').mockImplementation(async function (
      this: Network,
    ) {
      order.push('network');
      await netClose.call(this);
    });

    const registered: { providers?: string[]; adapter?: unknown } = {};
    const listeners = new Map<string, Array<(table: unknown[]) => void>>();
    const effects: Array<{ execute: () => unknown; label?: string }> = [];
    const handleCalls: string[] = [];
    const handle = Object.assign(
      () => {
        order.push('adapter');
      },
      {
        replace(providers: string[]): void {
          handleCalls.push(`replace:${providers.join(',')}`);
        },
      },
    );
    // Test-double boundary: the fake implements only the members apply uses.
    const ctx = {
      baseUrl: pathToFileURL(join(root, 'my-profile') + '/').toString() as
        | string
        | undefined,
      llm: {
        registerAdapter(providers: string[], adapter: unknown): typeof handle {
          registered.providers = providers;
          registered.adapter = adapter;
          return handle;
        },
      },
      on(event: string, listener: (table: unknown[]) => void): () => boolean {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => true;
      },
      get(): undefined {
        return undefined;
      },
      effect(execute: () => unknown, label?: string): () => Promise<void> {
        effects.push({ execute, label });
        return async () => undefined;
      },
    } as unknown as Context;

    await apply(ctx, { managementPort: 0 });

    // Provider route registration.
    expect(registered.providers).toEqual([PROVIDER]);
    expect(registered.adapter).toBeInstanceOf(PiAiAdapter);

    // The index-inject listener contributes the management origin + CSRF row.
    const injectListeners = listeners.get('webserver/index-inject');
    expect(injectListeners).toHaveLength(1);
    const table: unknown[] = [];
    injectListeners![0]!(table);
    expect(table).toHaveLength(1);
    const row = table[0] as {
      kind: string;
      name: string;
      value: { origin: string; csrf: string };
    };
    expect(row.kind).toBe('global');
    expect(row.name).toBe('__DSH_CHATGPT_PLAN__');
    expect(row.value.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(row.value.csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The injected credentials drive the live loopback API.
    const { origin, csrf } = row.value;
    const status = await httpRequest(origin, {
      path: '/api/status',
      headers: { 'x-dsh-csrf': csrf },
    });
    const body = JSON.parse(status.body) as ManagementStatus;
    expect(body.profile).toBe('my-profile');
    expect(body.accounts).toHaveLength(1);

    // A state change refreshes the route through handle.replace.
    const renamed = await httpRequest(origin, {
      method: 'POST',
      path: '/api/rename',
      headers: {
        origin,
        'x-dsh-csrf': csrf,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'acct-seed', label: 'Renamed account' }),
    });
    expect(renamed.status).toBe(200);
    expect(handleCalls).toEqual([`replace:${PROVIDER}`]);

    // Effect-owned teardown runs adapter → listener → vault → dispatchers.
    const teardown = effects.find((e) => e.label === 'chatgpt-plan: teardown');
    expect(teardown).toBeDefined();
    const disposer = teardown!.execute();
    expect(typeof disposer).toBe('function');
    await (disposer as () => Promise<void>)();
    expect(order).toEqual(['adapter', 'management', 'auth', 'network']);
    // A socket just destroyed by closeAllConnections can answer the next
    // connect with ECONNRESET instead of ECONNREFUSED; either is a refused
    // connection — the listener is gone.
    await expect(
      httpRequest(origin, { path: '/api/status', headers: { 'x-dsh-csrf': csrf } }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^ECONN(RESET|REFUSED)$/) });

    // The vault lock is released and the rename above was persisted.
    const verify = await openVault({ root: vaultDir, backend: 'file' });
    expect((await verify.read()).accounts[0]!.label).toBe('Renamed account');
    await verify.close();
  });
});
