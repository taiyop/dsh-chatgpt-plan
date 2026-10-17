/**
 * Real Loader composition: boot a file-backed `cordis.yml` through the
 * published `@deepseek-ai/cordis-plugin-loader` + `-include` machinery inside
 * a scratch profile directory. The plugin module itself is resolved by name
 * from a `node_modules/dsh-chatgpt-plan` symlink — exactly how an installed
 * bundle resolves — so this exercises the built `dist/` artifact, the
 * schemastery `Config` surface, real service injection, and real teardown.
 *
 * Only the `llm` capability service is stubbed (a recording double); every
 * other moving part — vault, network seam, management server, adapter,
 * index-inject listener — is the shipped code path.
 */

import { existsSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import { afterEach, describe, expect, it } from 'vitest';

import { PROVIDER } from '../src/adapter.ts';
import type { ManagementStatus } from '../src/management.ts';
import { ISSUER } from '../src/oauth.ts';
import { openVault } from '../src/storage.ts';
import { REQUIRED_PLAN_SCOPES } from '../src/types.ts';
import { httpRequest, tempRoot } from './helpers.ts';

/** This package's root (the directory the profile's node_modules links to). */
const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST_ENTRY = join(PKG_ROOT, 'dist', 'index.js');

interface Registration {
  providers: string[];
  adapter: unknown;
}

/** Recording stand-in for the `llm` capability service. */
function stubLlm() {
  const registrations: Registration[] = [];
  const replaced: string[][] = [];
  let released = 0;
  const llm = {
    registerAdapter(providers: string[], adapter: unknown) {
      registrations.push({ providers: [...providers], adapter });
      const handle = (): void => {
        released += 1;
      };
      handle.replace = (providers: string[]): void => {
        replaced.push([...providers]);
      };
      return handle;
    },
  };
  return { llm, registrations, replaced, released: () => released };
}

describe('real Loader composition', () => {
  let context: Context | undefined;

  afterEach(async () => {
    await context?.fiber.dispose();
    context = undefined;
  });

  it('boots the packaged plugin from a file-backed cordis.yml', { timeout: 60_000 }, async () => {
    // The shipped artifact is the unit under test; `npm test` builds first,
    // so a missing dist means the script order was bypassed.
    if (!existsSync(DIST_ENTRY)) {
      throw new Error('dist/index.js is missing — run `npm run build` before this suite');
    }

    const root = await tempRoot();
    const vaultDir = join(root, 'data', 'dsh-chatgpt-plan');

    // The plugin resolves its vault from ctx.baseUrl. Pre-seeding with the
    // file backend fixes backend selection (the auto probe would otherwise
    // depend on a real OS keyring) and gives onChange something to observe.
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

    // A real install resolves the bundle name through the profile's own
    // node_modules; the symlink reproduces that without a network install.
    await mkdir(join(root, 'node_modules'));
    await symlink(PKG_ROOT, join(root, 'node_modules', 'dsh-chatgpt-plan'), 'dir');

    context = new Context();
    context.baseUrl = pathToFileURL(root).href + '/';

    // The only capability seam the plugin requires; provided before the entry
    // activates so the inject gate passes on first activation.
    const { llm, registrations, replaced, released } = stubLlm();
    context.provide('llm', llm as never);

    await context.plugin(Loader, { baseUrl: context.baseUrl });
    context.loader.builtins.include = Include;

    // Bare-name resolution needs the Node internals loader (present when the
    // optional node-addon-require-builtin peer is installed). Without it the
    // loader's documented fallback resolves `./…` names against baseUrl, so
    // the same symlinked package is exercised either way.
    const entryName = context.loader.internal
      ? 'dsh-chatgpt-plan'
      : './node_modules/dsh-chatgpt-plan/dist/index.js';
    await writeFile(
      join(root, 'cordis.yml'),
      [
        '- id: chatgpt-plan',
        `  name: ${entryName}`,
        '  config:',
        '    managementPort: 0',
        '',
      ].join('\n'),
    );

    // `create`'s declared signature omits `id` (the tree auto-assigns one),
    // but `ensureId` honours a supplied id — EntryOptions keeps it typed.
    const includeOptions: EntryOptions = {
      id: 'include',
      name: 'cordis:include',
      config: { path: pathToFileURL(join(root, 'cordis.yml')).href },
    };
    await context.loader.create(includeOptions);
    await context.loader.await();

    // A silent import or apply failure leaves the entry fiber-less; assert
    // every enabled entry is running before probing behavior.
    const stalled = [...context.loader.entries()].filter(
      (entry) => entry.fiber === undefined && !entry.disabled,
    );
    expect(stalled.map((entry) => entry.options.name)).toEqual([]);

    expect(registrations).toHaveLength(1);
    expect(registrations[0]!.providers).toEqual([PROVIDER]);
    expect(registrations[0]!.adapter).toBeInstanceOf(PiAiAdapter);

    // The webserver/index-inject listener contributes the management origin +
    // per-boot CSRF token — and nothing else (no token material).
    const table: { kind: string; name: string; value: { origin: string; csrf: string } }[] = [];
    (context.emit as (name: string, ...args: unknown[]) => void)(
      'webserver/index-inject',
      table,
    );
    expect(table).toHaveLength(1);
    const row = table[0]!;
    expect(row.kind).toBe('global');
    expect(row.name).toBe('__DSH_CHATGPT_PLAN__');
    expect(row.value.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(row.value.csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { origin, csrf } = row.value;

    // The management server is live for real loopback HTTP.
    const statusRes = await fetch(`${origin}/api/status`, {
      headers: { 'x-dsh-csrf': csrf },
    });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as ManagementStatus;
    expect(status.profile).toBe(basename(root));
    expect(status.accounts.map((a) => a.id)).toEqual(['acct-seed']);
    expect(status.accounts[0]!.hasTokens).toBe(true);
    expect(status.network).toEqual({ mode: 'system' });
    // The safe view never carries token material.
    expect(statusRes.headers.get('content-type')).toContain('application/json');
    expect(JSON.stringify(status)).not.toContain('seed-at');

    // Vault changes surface through the route replace hook.
    const renameRes = await fetch(`${origin}/api/rename`, {
      method: 'POST',
      headers: {
        origin,
        'x-dsh-csrf': csrf,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'acct-seed', label: 'Renamed via loader test' }),
    });
    expect(renameRes.status).toBe(200);
    expect(replaced).toEqual([[PROVIDER]]);

    // Removing the entry disposes the plugin fiber: the adapter releases its
    // route, the loopback server stops, and the vault lock is released.
    const group = context.loader.resolveGroup('include');
    const entry = context.loader.resolve('include:chatgpt-plan');
    const fiber = entry.fiber;
    group.remove('chatgpt-plan');
    await fiber?.dispose();

    expect(released()).toBe(1);
    await expect(fetch(`${origin}/api/status`)).rejects.toThrowError();

    const verify = await openVault({ root: vaultDir });
    const restored = await verify.read();
    expect(restored.accounts[0]!.label).toBe('Renamed via loader test');
    await verify.close();
  });

  it('re-creating the entry on the same profile restores the persisted account', {
    timeout: 60_000,
  }, async () => {
    if (!existsSync(DIST_ENTRY)) {
      throw new Error('dist/index.js is missing — run `npm run build` before this suite');
    }
    const root = await tempRoot();
    const vaultDir = join(root, 'data', 'dsh-chatgpt-plan');
    const seed = await openVault({ root: vaultDir, backend: 'file' });
    await seed.transaction((state) => {
      state.accounts.push({
        id: 'acct-keep',
        issuer: ISSUER,
        subject: 'sub-keep',
        clientId: 'client-keep',
        label: 'Kept account',
        tokens: {
          accessToken: 'keep-at',
          refreshToken: 'keep-rt',
          idToken: 'keep-it',
          scopes: [...REQUIRED_PLAN_SCOPES],
          expiresAt: Date.now() + 3_600_000,
        },
        models: [],
        status: 'connected',
      });
    });
    await seed.close();
    await mkdir(join(root, 'node_modules'));
    await symlink(PKG_ROOT, join(root, 'node_modules', 'dsh-chatgpt-plan'), 'dir');

    context = new Context();
    context.baseUrl = pathToFileURL(root).href + '/';
    const { llm, registrations } = stubLlm();
    context.provide('llm', llm as never);
    await context.plugin(Loader, { baseUrl: context.baseUrl });
    context.loader.builtins.include = Include;

    const entryName = context.loader.internal
      ? 'dsh-chatgpt-plan'
      : './node_modules/dsh-chatgpt-plan/dist/index.js';
    const configPath = join(root, 'cordis.yml');
    await writeFile(
      configPath,
      [
        '- id: chatgpt-plan',
        `  name: ${entryName}`,
        '  config:',
        '    managementPort: 0',
        '',
      ].join('\n'),
    );
    const includeOptions: EntryOptions = {
      id: 'include',
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    };
    await context.loader.create(includeOptions);
    await context.loader.await();
    expect(registrations).toHaveLength(1);

    // Uninstall the plugin entry: the process goes away but the vault is the
    // user's data — it stays, untouched.
    const entry = context.loader.resolve('include:chatgpt-plan');
    const fiber = entry.fiber;
    context.loader.resolveGroup('include').remove('chatgpt-plan');
    await fiber?.dispose();
    expect(existsSync(join(vaultDir, 'state.json'))).toBe(true);

    // Reinstall: recreating the entry must produce a fresh registration that
    // sees the persisted account — credentials survive removal.
    const reinstallOptions: EntryOptions = {
      id: 'chatgpt-plan',
      name: entryName,
      config: { managementPort: 0 },
    };
    await context.loader.resolveGroup('include').create(reinstallOptions);
    await context.loader.await();
    expect(registrations).toHaveLength(2);
    expect(registrations[1]!.adapter).toBeInstanceOf(PiAiAdapter);

    const table: { value: { origin: string; csrf: string } }[] = [];
    (context.emit as (name: string, ...args: unknown[]) => void)(
      'webserver/index-inject',
      table,
    );
    const latest = table.at(-1)!;
    const statusRes = await fetch(`${latest.value.origin}/api/status`, {
      headers: { 'x-dsh-csrf': latest.value.csrf },
    });
    const status = (await statusRes.json()) as ManagementStatus;
    expect(status.accounts.map((a) => a.id)).toEqual(['acct-keep']);
    expect(status.accounts[0]!.planEnabled).toBe(true);
  });
});
