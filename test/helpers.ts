import { mkdtemp, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateKeyPair, SignJWT } from 'jose';
import type { CryptoKey, JWTVerifyGetKey } from 'jose';

import { ISSUER } from '../src/oauth.ts';
import type { Keyring } from '../src/storage.ts';

/** Canonical realpath'd temp root (mkdtemp roots may sit under a symlink). */
export async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-'));
  return realpath(dir);
}

export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Deterministic injected keyring with fault injection points. */
export class MockKeyring implements Keyring {
  readonly store = new Map<string, string>();
  getError: Error | null = null;
  setError: Error | null = null;

  async get(key: string): Promise<string | null> {
    if (this.getError) throw this.getError;
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    if (this.setError) throw this.setError;
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export interface FetchCall {
  url: string;
  init: RequestInit | undefined;
  /** The raw fetch input — a `Request` carries headers/body not in `init`. */
  input: Parameters<typeof fetch>[0];
}

export type FetchHandler = (
  url: string,
  init: RequestInit | undefined,
  input: Parameters<typeof fetch>[0],
) => Promise<Response> | Response;

export function createFetchMock(handler: FetchHandler): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const mock = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init, input });
    return handler(url, init, input);
  }) as typeof fetch;
  return { fetch: mock, calls };
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Raw http.request wrapper: full control over Host/Origin/method/body. */
export function httpRequest(
  origin: string,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const url = new URL(options.path ?? '/', origin);
    const req = request(
      {
        hostname: '127.0.0.1',
        port: Number(url.port),
        path: url.pathname + url.search,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

export interface IdTokenSpec {
  sub?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  iat?: number;
  nonce?: string;
  azp?: string;
  email?: string;
}

export interface Signer {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  wrongPrivateKey: CryptoKey;
  jwks: JWTVerifyGetKey;
  sign(spec: IdTokenSpec): Promise<string>;
  signWith(key: CryptoKey, spec: IdTokenSpec): Promise<string>;
}

export async function createSigner(): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wrong = await generateKeyPair('RS256');
  const signWith = async (key: CryptoKey, spec: IdTokenSpec): Promise<string> => {
    const claims: Record<string, unknown> = {};
    if (spec.email !== undefined) claims.email = spec.email;
    if (spec.nonce !== undefined) claims.nonce = spec.nonce;
    if (spec.azp !== undefined) claims.azp = spec.azp;
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(spec.iss ?? ISSUER)
      .setAudience(spec.aud ?? 'client-issued')
      .setIssuedAt(spec.iat ?? Math.floor(Date.now() / 1000))
      .setExpirationTime(spec.exp ?? Math.floor(Date.now() / 1000) + 3600);
    if (spec.sub !== undefined) jwt.setSubject(spec.sub);
    return jwt.sign(key);
  };
  return {
    privateKey,
    publicKey,
    wrongPrivateKey: wrong.privateKey,
    jwks: async () => publicKey,
    sign: (spec) => signWith(privateKey, spec),
    signWith,
  };
}
