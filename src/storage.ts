import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import lockfile from 'proper-lockfile';
import { z } from 'zod';

import { PlanError, StateSchema } from './types.ts';
import type { State } from './types.ts';

/**
 * Credential vault: a whole-state snapshot guarded by one cross-process lock.
 *
 * The lock serialises the entire read/decide/(network)/write transaction
 * region, so a refresh that rotates a shared refresh token cannot interleave
 * with a second process doing the same. There is no module-level mutable
 * state; each Vault instance is self-contained.
 */
export interface Vault {
  /** Read the current persisted state (under the lock). */
  read(): Promise<State>;
  /**
   * Run `fn` against the freshest persisted state while holding the
   * cross-process lock, then atomically persist the (possibly mutated)
   * state. If `fn` throws, nothing is written.
   */
  transaction<T>(fn: (state: State) => Promise<T> | T): Promise<T>;
  /** Stop admitting work and await in-flight transactions. */
  close(): Promise<void>;
}

export type BackendKind = 'file' | 'keyring';

/**
 * Minimal credential-store surface. The default implementation wraps the
 * @napi-rs/keyring Entry API; tests inject a mock. Secrets only ever travel
 * through this interface, never through subprocess arguments.
 */
export interface Keyring {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export const KEYRING_SERVICE = 'dsh-chatgpt-plan';

/** Keyring backed by @napi-rs/keyring's AsyncEntry API (2.1.x). */
export class NapiKeyring implements Keyring {
  private readonly entries = new Map<string, import('@napi-rs/keyring').AsyncEntry>();

  private constructor(
    private readonly service: string,
    private readonly AsyncEntryImpl: typeof import('@napi-rs/keyring').AsyncEntry,
  ) {}

  static async create(service: string = KEYRING_SERVICE): Promise<NapiKeyring> {
    let mod: typeof import('@napi-rs/keyring');
    try {
      mod = await import('@napi-rs/keyring');
    } catch (err) {
      throw new PlanError('storage', 'OS keyring module @napi-rs/keyring is not available', {
        cause: err instanceof Error ? err : undefined,
      });
    }
    return new NapiKeyring(service, mod.AsyncEntry);
  }

  private entry(key: string): import('@napi-rs/keyring').AsyncEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = new this.AsyncEntryImpl(this.service, key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  get(key: string): Promise<string | null> {
    return this.entry(key).getPassword();
  }

  set(key: string, value: string): Promise<void> {
    return this.entry(key).setPassword(value);
  }

  async delete(key: string): Promise<void> {
    await this.entry(key).deletePassword();
  }
}

export interface VaultOptions {
  /** Vault root directory. Must be a real directory owned by the user with mode 0700. */
  root: string;
  /** Backend selection. 'auto' probes the keyring once at first init. */
  backend?: BackendKind | 'auto';
  /** Injected keyring (tests/mocks). Defaults to NapiKeyring when needed. */
  keyring?: Keyring;
  /** Overridable for tests. */
  platform?: NodeJS.Platform;
  uid?: number;
  /** Upper bound for any persisted file/value; guards against abuse. */
  maxStateBytes?: number;
  /** Total bounded time to wait for the cross-process lock. */
  lockAcquireMs?: number;
  /** Lock is considered abandoned only after this much silence. */
  lockStaleMs?: number;
  /** mtime heartbeat while holding the lock. */
  lockHeartbeatMs?: number;
}

const STATE_FILE = 'state.json';
const MARKER_FILE = 'backend.json';
const LOCK_FILE = 'vault.lock';
const TMP_SUFFIX = '.tmp';

const DEFAULT_MAX_STATE_BYTES = 8 * 1024 * 1024;
const DEFAULT_LOCK_ACQUIRE_MS = 20_000;
const DEFAULT_LOCK_STALE_MS = 15_000;
const DEFAULT_LOCK_HEARTBEAT_MS = 2_000;

const MarkerSchema = z.looseObject({
  backend: z.enum(['file', 'keyring']),
});

function initialState(): State {
  return { version: 1, hostId: `urn:uuid:${randomUUID()}`, accounts: [] };
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException).code === code;
}

function storageError(summary: string, cause?: unknown): PlanError {
  return new PlanError('storage', summary, {
    cause: cause instanceof Error ? cause : undefined,
  });
}

class VaultImpl implements Vault {
  private readonly root: string;
  private readonly platform: NodeJS.Platform;
  private readonly uid: number;
  private readonly posix: boolean;
  private readonly maxStateBytes: number;
  private readonly lockAcquireMs: number;
  private readonly lockStaleMs: number;
  private readonly lockHeartbeatMs: number;
  private readonly keyringOption?: Keyring;
  private readonly requestedBackend: BackendKind | 'auto';

  private backendKind: BackendKind = 'file';
  private keyring: Keyring | null = null;
  private readonly keyringAccount: string;
  private readonly lockPath: string;
  private readonly statePath: string;
  private readonly markerPath: string;

  private tail: Promise<unknown> = Promise.resolve();
  private readonly inflight = new Set<Promise<unknown>>();
  private closed = false;
  private compromised: Error | null = null;

  private constructor(root: string, options: VaultOptions, platform: NodeJS.Platform, uid: number) {
    this.root = root;
    this.platform = platform;
    this.uid = uid;
    this.posix = platform !== 'win32';
    this.maxStateBytes = options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES;
    this.lockAcquireMs = options.lockAcquireMs ?? DEFAULT_LOCK_ACQUIRE_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.lockHeartbeatMs = options.lockHeartbeatMs ?? DEFAULT_LOCK_HEARTBEAT_MS;
    this.keyringOption = options.keyring;
    this.requestedBackend = options.backend ?? 'auto';
    this.keyringAccount = `vault-${createHash('sha256').update(root, 'utf8').digest('hex').slice(0, 32)}`;
    this.lockPath = path.join(root, LOCK_FILE);
    this.statePath = path.join(root, STATE_FILE);
    this.markerPath = path.join(root, MARKER_FILE);
  }

  static async open(options: VaultOptions): Promise<VaultImpl> {
    const platform = options.platform ?? process.platform;
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    const root = await VaultImpl.ensureRoot(options.root, platform, uid);
    const vault = new VaultImpl(root, options, platform, uid);
    await vault.prepare();
    return vault;
  }

  private static async ensureRoot(root: string, platform: NodeJS.Platform, uid: number): Promise<string> {
    let lst: Stats | null = null;
    try {
      lst = await lstat(root);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw storageError(`cannot inspect vault root: ${root}`, err);
    }
    if (lst && lst.isSymbolicLink()) {
      throw new PlanError('storage', 'vault root must not be a symlink');
    }
    if (!lst) {
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
      } catch (err) {
        throw storageError(`cannot create vault root: ${root}`, err);
      }
    }
    let canonical: string;
    try {
      canonical = await realpath(root);
    } catch (err) {
      throw storageError(`cannot resolve vault root: ${root}`, err);
    }
    const st = await lstat(canonical);
    if (!st.isDirectory()) {
      throw new PlanError('storage', 'vault root is not a directory');
    }
    if (platform !== 'win32') {
      if (st.uid !== uid) {
        throw new PlanError('storage', 'vault root must be owned by the current user');
      }
      if ((st.mode & 0o777) !== 0o700) {
        throw new PlanError('storage', 'vault root must have mode 0700');
      }
    }
    return canonical;
  }

  private async prepare(): Promise<void> {
    await this.ensureLockFile();
    const marker = await this.readMarker();
    if (marker) {
      if (this.requestedBackend !== 'auto' && this.requestedBackend !== marker.backend) {
        throw new PlanError(
          'misconfigured',
          `vault backend marker says '${marker.backend}' but '${this.requestedBackend}' was requested`,
        );
      }
      this.backendKind = marker.backend;
    } else if (this.requestedBackend !== 'auto') {
      this.backendKind = this.requestedBackend;
    } else {
      this.backendKind = (await this.keyringAvailable()) ? 'keyring' : 'file';
    }
    if (this.backendKind === 'file' && this.platform === 'win32') {
      // Fail closed: no ACL implementation exists for the file backend yet.
      throw new PlanError('storage', 'file vault backend is not supported on Windows; use the keyring backend');
    }
    if (this.backendKind === 'keyring') {
      await this.ensureKeyring();
    }
    await this.initialise();
  }

  private async ensureLockFile(): Promise<void> {
    let fh: FileHandle | null = null;
    try {
      fh = await open(this.lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    } catch (err) {
      if (isErrno(err, 'ELOOP')) {
        throw new PlanError('storage', 'vault lock path must not be a symlink');
      }
      if (!isErrno(err, 'EEXIST')) throw storageError('cannot create vault lock file', err);
    } finally {
      await fh?.close();
    }
    const st = await lstat(this.lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new PlanError('storage', 'vault lock path must be a regular file');
    }
  }

  private async initialise(): Promise<void> {
    await this.enqueue(() =>
      this.withLock(async () => {
        // Re-resolve under the lock: another process may have initialised first.
        const marker = await this.readMarker();
        if (marker && marker.backend !== this.backendKind) {
          await this.adoptBackend(marker.backend);
        }
        if (!marker) {
          // Preserve data over preference: an existing state file wins.
          if (this.backendKind === 'keyring' && (await this.fileRead(this.statePath)) !== null) {
            this.backendKind = 'file';
          }
          await this.fileWriteAtomic(this.markerPath, Buffer.from(JSON.stringify({ backend: this.backendKind }), 'utf8'));
        }
        const state = await this.backendRead();
        if (!state) {
          await this.backendWrite(initialState());
        }
      }),
    );
  }

  private async adoptBackend(kind: BackendKind): Promise<void> {
    if (kind === 'file' && this.platform === 'win32') {
      throw new PlanError('storage', 'file vault backend is not supported on Windows; use the keyring backend');
    }
    this.backendKind = kind;
    if (kind === 'keyring') await this.ensureKeyring();
  }

  private async keyringAvailable(): Promise<boolean> {
    try {
      await this.ensureKeyring();
      await this.keyring!.get(this.keyringAccount);
      return true;
    } catch (err) {
      void err; // probe failure just means "keyring unavailable" at first init
      return false;
    }
  }

  private async ensureKeyring(): Promise<void> {
    if (this.keyring) return;
    if (this.keyringOption) {
      this.keyring = this.keyringOption;
      return;
    }
    this.keyring = await NapiKeyring.create();
  }

  // ---- secure file primitives -------------------------------------------------

  private assertSecureFile(st: Stats, target: string): void {
    if (!st.isFile()) {
      throw new PlanError('storage', `vault file is not a regular file: ${path.basename(target)}`);
    }
    if (st.nlink !== 1) {
      throw new PlanError('storage', `vault file has unexpected hard links: ${path.basename(target)}`);
    }
    if (this.posix) {
      if (st.uid !== this.uid) {
        throw new PlanError('storage', `vault file is owned by another user: ${path.basename(target)}`);
      }
      if ((st.mode & 0o077) !== 0) {
        throw new PlanError('storage', `vault file is group/other accessible: ${path.basename(target)}`);
      }
    }
    if (st.size > this.maxStateBytes) {
      throw new PlanError('storage', `vault file exceeds size bound: ${path.basename(target)}`);
    }
  }

  private async fileRead(target: string): Promise<Buffer | null> {
    let fh: FileHandle;
    try {
      fh = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return null;
      if (isErrno(err, 'ELOOP')) {
        throw new PlanError('storage', `refusing to read symlink: ${path.basename(target)}`);
      }
      throw storageError(`cannot read vault file: ${path.basename(target)}`, err);
    }
    try {
      const st = await fh.stat();
      this.assertSecureFile(st, target);
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  }

  /** Exclusive 0600 temp file, fsync, atomic rename, temp cleanup on failure. */
  private async fileWriteAtomic(target: string, data: Buffer): Promise<void> {
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}${TMP_SUFFIX}`;
    let fh: FileHandle | null = null;
    try {
      fh = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      await fh.writeFile(data);
      await fh.sync();
      await fh.close();
      fh = null;
      await rename(tmp, target);
      await this.dirFsync();
    } catch (err) {
      if (fh) await fh.close().catch(() => undefined);
      await rm(tmp, { force: true }).catch(() => undefined);
      if (err instanceof PlanError) throw err;
      throw storageError(`cannot write vault file: ${path.basename(target)}`, err);
    }
  }

  private async dirFsync(): Promise<void> {
    try {
      const dh = await open(this.root, 'r');
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch (err) {
      void err; // directory fsync is best-effort durability
    }
  }

  // ---- backend dispatch ---------------------------------------------------------

  private async backendRead(): Promise<State | null> {
    if (this.backendKind === 'keyring') {
      let value: string | null;
      try {
        value = await this.keyring!.get(this.keyringAccount);
      } catch (err) {
        throw storageError('cannot read vault state from OS keyring', err);
      }
      if (value === null) return null;
      return this.parseState(Buffer.from(value, 'utf8'), 'keyring entry');
    }
    const buf = await this.fileRead(this.statePath);
    if (buf === null) return null;
    return this.parseState(buf, STATE_FILE);
  }

  private async backendWrite(state: State): Promise<void> {
    const data = Buffer.from(JSON.stringify(state), 'utf8');
    if (data.byteLength > this.maxStateBytes) {
      throw new PlanError('storage', 'vault state exceeds size bound');
    }
    if (this.backendKind === 'keyring') {
      try {
        await this.keyring!.set(this.keyringAccount, data.toString('utf8'));
      } catch (err) {
        throw storageError('cannot write vault state to OS keyring', err);
      }
      return;
    }
    await this.fileWriteAtomic(this.statePath, data);
  }

  private parseState(buf: Buffer, source: string): State {
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      void err;
      throw new PlanError('storage', `vault state in ${source} is not valid JSON`);
    }
    const parsed = StateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PlanError('storage', `vault state in ${source} failed validation`);
    }
    return parsed.data;
  }

  private async readMarker(): Promise<{ backend: BackendKind } | null> {
    const buf = await this.fileRead(this.markerPath);
    if (buf === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      void err;
      throw new PlanError('storage', 'vault backend marker is not valid JSON');
    }
    const parsed = MarkerSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PlanError('storage', 'vault backend marker failed validation');
    }
    return parsed.data;
  }

  // ---- locking / admission ------------------------------------------------------

  private async acquireLock(): Promise<() => Promise<void>> {
    try {
      return await lockfile.lock(this.lockPath, {
        realpath: true,
        stale: this.lockStaleMs,
        update: Math.min(this.lockHeartbeatMs, Math.max(500, Math.floor(this.lockStaleMs / 2))),
        retries: {
          retries: Math.max(1, Math.ceil(this.lockAcquireMs / 200)),
          minTimeout: 25,
          maxTimeout: 200,
          factor: 1.3,
        },
        onCompromised: (err) => {
          this.compromised = err instanceof Error ? err : new Error('vault lock compromised');
        },
      });
    } catch (err) {
      throw new PlanError('storage', 'timed out acquiring the vault lock', {
        cause: err instanceof Error ? err : undefined,
      });
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock();
    try {
      return await fn();
    } finally {
      try {
        await release();
      } catch (err) {
        void err; // release failure after completion must not mask the result
      }
    }
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new PlanError('closed', 'vault is closed'));
    }
    const run = this.tail.then(job);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.add(run);
    run.then(
      () => this.inflight.delete(run),
      () => this.inflight.delete(run),
    );
    return run;
  }

  // ---- public API -----------------------------------------------------------------

  read(): Promise<State> {
    return this.enqueue(() =>
      this.withLock(async () => {
        const state = await this.backendRead();
        if (!state) {
          throw new PlanError('storage', 'vault state is missing');
        }
        return state;
      }),
    );
  }

  transaction<T>(fn: (state: State) => Promise<T> | T): Promise<T> {
    return this.enqueue(() =>
      this.withLock(async () => {
        let state = await this.backendRead();
        if (!state) state = initialState();
        const result = await fn(state);
        if (this.compromised) {
          const err = this.compromised;
          this.compromised = null;
          throw new PlanError('storage', 'vault lock was compromised during transaction', { cause: err });
        }
        await this.backendWrite(state);
        return result;
      }),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.inflight];
    await Promise.allSettled(pending);
    await this.tail;
  }
}

/** Open (creating if needed) a credential vault rooted at `options.root`. */
export async function openVault(options: VaultOptions): Promise<Vault> {
  return VaultImpl.open(options);
}
