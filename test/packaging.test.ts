/**
 * Packaging contract: the plugin imports pi-ai's `openai-responses` module at
 * runtime, so pi-ai must be a pinned production dependency. Declaring it as a
 * peer (or dev-only) lets the host satisfy the import with an incompatible
 * hoisted copy — observed as a stream-time crash when the host profile held
 * a different pi-ai than the code was built against.
 */

import { readFile } from 'node:fs/promises';

import { satisfies } from 'semver';
import { describe, expect, it } from 'vitest';

const PI_AI = '@earendil-works/pi-ai';
const PI_AI_VERSION = '1.1.0';

interface DependencySections {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface Manifest extends DependencySections {
  version: string;
  engines: { dsh: string };
}

interface LockPackage extends DependencySections {
  version?: string;
  dev?: boolean;
  engines?: { dsh?: string };
}

interface Lockfile {
  version: string;
  packages: Record<string, LockPackage | undefined>;
}

async function readRootJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), 'utf8')) as T;
}

describe('packaged dependency contract', () => {
  const supportedDshVersions = ['0.2.1-alpha.4', '0.2.1-rc.2'];
  const dshPeers = ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm-pi-ai'];

  it.each(supportedDshVersions)('admits DSH %s through engines and peer checks', async (version) => {
    const manifest = await readRootJson<Manifest>('package.json');
    // DSH uses includePrerelease when evaluating its plugin compatibility gate.
    expect(satisfies(version, manifest.engines.dsh, { includePrerelease: true })).toBe(true);
    for (const peer of dshPeers) {
      expect(satisfies(version, manifest.peerDependencies?.[peer] ?? '', { includePrerelease: true })).toBe(true);
    }
  });

  it.each(['0.2.1-alpha.3', '0.2.1-rc.1', '0.2.1-rc.3', '0.2.1', '0.2.2', '0.3.0'])(
    'does not claim unverified DSH %s compatibility', async (version) => {
      const manifest = await readRootJson<Manifest>('package.json');
      for (const range of [manifest.engines.dsh, ...dshPeers.map((peer) => manifest.peerDependencies?.[peer] ?? '')]) {
        expect(satisfies(version, range, { includePrerelease: true })).toBe(false);
      }
    },
  );

  it('locks development checks to rc.2 and preserves the packaged compatibility range', async () => {
    const manifest = await readRootJson<Manifest>('package.json');
    const lock = await readRootJson<Lockfile>('package-lock.json');
    const root = lock.packages[''];
    expect(root?.engines?.dsh).toBe(manifest.engines.dsh);
    for (const dependency of [...dshPeers, '@deepseek-ai/dsh-attachment']) {
      expect(manifest.devDependencies?.[dependency]).toBe('0.2.1-rc.2');
      expect(root?.devDependencies?.[dependency]).toBe('0.2.1-rc.2');
      expect(lock.packages[`node_modules/${dependency}`]?.version).toBe('0.2.1-rc.2');
    }
    for (const peer of dshPeers) {
      expect(root?.peerDependencies?.[peer]).toBe(manifest.peerDependencies?.[peer]);
    }
  });

  it('declares pi-ai as an exact production dependency, never peer or dev', async () => {
    const manifest = await readRootJson<Manifest>('package.json');
    // Exact pin: the plugin code is built and verified against this ABI.
    expect(manifest.dependencies?.[PI_AI]).toBe(PI_AI_VERSION);
    expect(manifest.peerDependencies?.[PI_AI]).toBeUndefined();
    expect(manifest.devDependencies?.[PI_AI]).toBeUndefined();
  });

  it('lockfile root agrees and installs pi-ai 1.1.0 as production', async () => {
    const lock = await readRootJson<Lockfile>('package-lock.json');
    const root = lock.packages[''];
    expect(root?.dependencies?.[PI_AI]).toBe(PI_AI_VERSION);
    expect(root?.peerDependencies?.[PI_AI]).toBeUndefined();
    expect(root?.devDependencies?.[PI_AI]).toBeUndefined();
    const installed = lock.packages[`node_modules/${PI_AI}`];
    expect(installed?.version).toBe(PI_AI_VERSION);
    // A dev-only flag would exclude pi-ai from production installs.
    expect(installed?.dev).not.toBe(true);
  });
});
