import { chmod, link, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MockKeyring, tempRoot } from './helpers.ts';
import { openVault } from '../src/storage.ts';
import { PlanError } from '../src/types.ts';
import type { Account } from '../src/types.ts';

const POSIX = process.platform !== 'win32';

function sampleAccount(id: string): Account {
  return {
    id,
    issuer: 'https://auth.openai.com',
    subject: `sub-${id}`,
    clientId: `client-${id}`,
    label: `account ${id}`,
    models: [],
    status: 'signed-out',
  };
}

describe('vault root hardening', () => {
  it.runIf(POSIX)('rejects a symlink root', async () => {
    const root = await tempRoot();
    const real = join(root, 'real');
    await mkdir(real, { mode: 0o700 });
    const linkPath = join(root, 'link');
    await symlink(real, linkPath);
    await expect(openVault({ root: linkPath, backend: 'file' })).rejects.toMatchObject({
      code: 'storage',
    });
  });

  it.runIf(POSIX)('rejects a root that is not mode 0700', async () => {
    const root = await tempRoot();
    const wide = join(root, 'wide');
    await mkdir(wide, { mode: 0o700 });
    await chmod(wide, 0o755);
    await expect(openVault({ root: wide, backend: 'file' })).rejects.toMatchObject({
      code: 'storage',
    });
  });

  it('creates a private root and initial state', async () => {
    const root = await tempRoot();
    const vaultRoot = join(root, 'vault');
    const vault = await openVault({ root: vaultRoot, backend: 'file' });
    const state = await vault.read();
    expect(state.version).toBe(1);
    expect(state.hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(state.accounts).toEqual([]);
    if (POSIX) {
      const st = await lstat(vaultRoot);
      expect(st.mode & 0o777).toBe(0o700);
    }
    await vault.close();
  });
});

describe('credential file hardening', () => {
  it.runIf(POSIX)('rejects a state file with hard links', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.close();
    await link(join(root, 'state.json'), join(root, 'state-copy.json'));
    await expect(openVault({ root, backend: 'file' })).rejects.toMatchObject({
      code: 'storage',
    });
  });

  it.runIf(POSIX)('rejects a group/other-accessible state file', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.close();
    await chmod(join(root, 'state.json'), 0o644);
    await expect(openVault({ root, backend: 'file' })).rejects.toMatchObject({
      code: 'storage',
    });
  });

  it.runIf(POSIX)('rejects a symlinked state file', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.close();
    const statePath = join(root, 'state.json');
    const elsewhere = join(root, 'elsewhere.json');
    await writeFile(elsewhere, '{}', { mode: 0o600 });
    await rm(statePath);
    await symlink(elsewhere, statePath);
    await expect(openVault({ root, backend: 'file' })).rejects.toMatchObject({
      code: 'storage',
    });
  });
});

describe('transactions and atomicity', () => {
  it('serialises concurrent transactions across vault instances', async () => {
    const root = await tempRoot();
    const a = await openVault({ root, backend: 'file' });
    const b = await openVault({ root, backend: 'file' });
    const add = (vault: typeof a, id: string) =>
      vault.transaction((state) => {
        state.accounts.push(sampleAccount(id));
      });
    await Promise.all([
      add(a, 'a1'),
      add(b, 'b1'),
      add(a, 'a2'),
      add(b, 'b2'),
      add(a, 'a3'),
      add(b, 'b3'),
    ]);
    const state = await a.read();
    expect(state.accounts.map((acc) => acc.id).sort()).toEqual([
      'a1',
      'a2',
      'a3',
      'b1',
      'b2',
      'b3',
    ]);
    await a.close();
    await b.close();
  });

  it('persists writes atomically without temp residue', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.transaction((state) => {
      state.accounts.push(sampleAccount('x'));
    });
    const names = await readdir(root);
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([]);
    const state = await vault.read();
    expect(state.accounts).toHaveLength(1);
    await vault.close();
  });

  it('rejects work after close', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.close();
    await expect(vault.read()).rejects.toMatchObject({ code: 'closed' });
    await expect(vault.transaction(() => undefined)).rejects.toMatchObject({ code: 'closed' });
  });
});

describe('backend selection', () => {
  it('auto-selects keyring at first init and stores the whole state there', async () => {
    const root = await tempRoot();
    const keyring = new MockKeyring();
    const vault = await openVault({ root, backend: 'auto', keyring });
    const state = await vault.read();
    expect(state.hostId).toMatch(/^urn:uuid:/);
    // Marker records the selection; no state.json is created on disk.
    const marker = JSON.parse(await readFile(join(root, 'backend.json'), 'utf8'));
    expect(marker.backend).toBe('keyring');
    expect([...keyring.store.keys()].every((k) => k.startsWith('vault-'))).toBe(true);
    expect(keyring.store.size).toBe(1);
    await vault.close();
  });

  it('auto falls back to file only when keyring is unavailable at first init', async () => {
    const root = await tempRoot();
    const keyring = new MockKeyring();
    keyring.getError = new Error('keyring locked');
    const vault = await openVault({ root, backend: 'auto', keyring });
    const marker = JSON.parse(await readFile(join(root, 'backend.json'), 'utf8'));
    expect(marker.backend).toBe('file');
    await vault.close();
  });

  it('never silently downgrades an established keyring backend', async () => {
    const root = await tempRoot();
    const good = new MockKeyring();
    const vault = await openVault({ root, backend: 'auto', keyring: good });
    await vault.close();
    const failing = new MockKeyring();
    failing.getError = new Error('keyring inaccessible');
    await expect(openVault({ root, backend: 'auto', keyring: failing })).rejects.toMatchObject({
      code: 'storage',
    });
  });

  it('refuses an explicit backend that contradicts the marker', async () => {
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    await vault.close();
    await expect(
      openVault({ root, backend: 'keyring', keyring: new MockKeyring() }),
    ).rejects.toMatchObject({ code: 'misconfigured' });
  });

  it('keeps state inside the keyring across restarts (uninstall-safe)', async () => {
    const root = await tempRoot();
    const keyring = new MockKeyring();
    const first = await openVault({ root, backend: 'auto', keyring });
    const hostId = (await first.read()).hostId;
    await first.transaction((state) => {
      state.accounts.push(sampleAccount('persisted'));
    });
    await first.close();
    const second = await openVault({ root, backend: 'auto', keyring });
    const state = await second.read();
    expect(state.hostId).toBe(hostId);
    expect(state.accounts[0]?.id).toBe('persisted');
    await second.close();
  });

  it('refuses the file backend on Windows', async () => {
    const root = await tempRoot();
    await expect(
      openVault({ root, backend: 'file', platform: 'win32', uid: -1 }),
    ).rejects.toMatchObject({ code: 'storage' });
  });
});
