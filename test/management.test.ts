import { describe, expect, it } from 'vitest';

import {
  AuthManager,
  AUTHORIZE_ENDPOINT,
  DISCOVERY_URL,
  INITIAL_CLIENT_ID,
  MODELS_URL,
  RESOURCE,
  SCOPES,
  TOKEN_ENDPOINT,
} from '../src/oauth.ts';
import { startManagement } from '../src/management.ts';
import type { Management, ManagementStatus } from '../src/management.ts';
import { Network } from '../src/network.ts';
import { openVault } from '../src/storage.ts';
import type { Vault } from '../src/storage.ts';
import { createFetchMock, createSigner, httpRequest, jsonResponse, tempRoot } from './helpers.ts';
import type { FetchCall, HttpResult, Signer } from './helpers.ts';

const ISSUED_CLIENT = 'client-issued-mgmt';
const FULL_SCOPES = SCOPES.join(' ');
const REVOKE_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/revoke';

interface Harness {
  root: string;
  vault: Vault;
  manager: AuthManager;
  network: Network | undefined;
  signer: Signer;
  mgmt: Management;
  origin: string;
  csrf: string;
  calls: FetchCall[];
  respondToken: (fn: () => Response | Promise<Response>) => void;
  respondDiscovery: (fn: () => Response | Promise<Response>) => void;
  respondRevoke: (fn: () => Response | Promise<Response>) => void;
  respondModels: (fn: () => Response | Promise<Response>) => void;
  get(path: string, headers?: Record<string, string>): Promise<HttpResult>;
  post(
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<HttpResult>;
  postForm(
    path: string,
    form: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<HttpResult>;
  status(): Promise<ManagementStatus>;
  close(): Promise<void>;
}

async function makeHarness(options: { network?: boolean } = {}): Promise<Harness> {
  const root = await tempRoot();
  const vault = await openVault({ root, backend: 'file' });
  const signer = await createSigner();
  const network = options.network === true ? new Network({ vault }) : undefined;
  let tokenHandler: () => Response | Promise<Response> = () =>
    jsonResponse({ error: 'unexpected' }, 500);
  let discoveryHandler: () => Response | Promise<Response> = () =>
    jsonResponse({ revocation_endpoint: REVOKE_ENDPOINT });
  let revokeHandler: () => Response | Promise<Response> = () =>
    new Response(null, { status: 200 });
  let modelsHandler: () => Response | Promise<Response> = () =>
    jsonResponse({ error: 'unexpected' }, 500);
  const { fetch: fetchMock, calls } = createFetchMock((url) => {
    if (url === TOKEN_ENDPOINT) return tokenHandler();
    if (url === DISCOVERY_URL) return discoveryHandler();
    if (url === REVOKE_ENDPOINT) return revokeHandler();
    if (url === MODELS_URL) return modelsHandler();
    return jsonResponse({ error: 'unexpected' }, 500);
  });
  const manager = new AuthManager({ vault, fetch: fetchMock, jwks: signer.jwks });
  await manager.initialize();
  const mgmt = await startManagement(manager, {
    port: 0,
    network,
    profile: 'test-profile',
  });
  const { origin, csrf } = mgmt;
  const h: Harness = {
    root,
    vault,
    manager,
    network,
    signer,
    mgmt,
    origin,
    csrf,
    calls,
    respondToken: (fn) => {
      tokenHandler = fn;
    },
    respondDiscovery: (fn) => {
      discoveryHandler = fn;
    },
    respondRevoke: (fn) => {
      revokeHandler = fn;
    },
    respondModels: (fn) => {
      modelsHandler = fn;
    },
    get: (path, headers) =>
      httpRequest(origin, { path, headers: { 'x-dsh-csrf': csrf, ...headers } }),
    post: (path, body, headers) =>
      httpRequest(origin, {
        method: 'POST',
        path,
        headers: {
          origin,
          'x-dsh-csrf': csrf,
          'content-type': 'application/json',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
      }),
    postForm: (path, form, headers) =>
      httpRequest(origin, {
        method: 'POST',
        path,
        headers: {
          origin,
          'content-type': 'application/x-www-form-urlencoded',
          ...headers,
        },
        body: new URLSearchParams(form).toString(),
      }),
    status: async () =>
      JSON.parse((await h.get('/api/status')).body) as ManagementStatus,
    close: async () => {
      await mgmt.close();
      await manager.close();
      await network?.close();
    },
  };
  return h;
}

/** Drive the full browser sign-in through the loopback server. */
async function signIn(
  h: Harness,
  opts: { email?: string; subject?: string; scopes?: string } = {},
): Promise<{ accountId: string; state: string }> {
  const start = await h.postForm('/oauth/start', {
    csrf: h.csrf,
    profileId: '',
    newProfile: 'true',
    enablePlan: 'false',
  });
  expect(start.status).toBe(303);
  const location = new URL(start.headers.location as string);
  const state = location.searchParams.get('state')!;
  const nonce = location.searchParams.get('nonce')!;
  const idToken = await h.signer.sign({
    aud: ISSUED_CLIENT,
    sub: opts.subject ?? 'mgmt-user-1',
    nonce,
    email: opts.email,
  });
  h.respondToken(() =>
    jsonResponse({
      access_token: 'at-mgmt',
      refresh_token: 'rt-mgmt',
      id_token: idToken,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: opts.scopes ?? FULL_SCOPES,
      client_id: ISSUED_CLIENT,
    }),
  );
  const callback = await h.get(
    `/auth/callback?code=the-code&state=${encodeURIComponent(state)}&client_id=${ISSUED_CLIENT}`,
  );
  expect(callback.status).toBe(303);
  expect(callback.headers.location).toBe('/');
  const accountId = (await h.status()).activeAccountId!;
  return { accountId, state };
}

describe('document and security headers', () => {
  it('serves the English console with a CSP nonce and no token material', async () => {
    const h = await makeHarness();
    const res = await h.get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const csp = res.headers['content-security-policy'] as string;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'self' https://auth.openai.com");
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(res.body).toContain(`nonce="${nonce}"`);
    expect(res.body).toContain('DeepSeek Harness · ChatGPT Plan');
    expect(res.body).toContain('Continue with ChatGPT');
    expect(res.body).toContain('https://chatgpt.com/settings/usage');
    expect(res.body).toContain('rel="noreferrer"');
    expect(res.headers['referrer-policy']).toBe('same-origin');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    // The page carries the CSRF token but never credential material.
    expect(res.body).toContain('csrf');
    expect(res.body).not.toMatch(/access_token|refresh_token|id_token/);
    await h.close();
  });

  it('sends no-referrer on non-document responses', async () => {
    const h = await makeHarness();
    const res = await h.get('/api/status');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    await h.close();
  });

  it('rejects a foreign Host header', async () => {
    const h = await makeHarness();
    const res = await httpRequest(h.origin, {
      path: '/',
      headers: { host: 'example.com' },
    });
    expect(res.status).toBe(403);
    const api = await httpRequest(h.origin, {
      path: '/api/status',
      headers: { host: '127.0.0.1:9', 'x-dsh-csrf': h.csrf },
    });
    expect(api.status).toBe(403);
    await h.close();
  });
});

describe('origin and CSRF gates', () => {
  it('rejects POSTs with a missing or foreign Origin', async () => {
    const h = await makeHarness();
    const missing = await httpRequest(h.origin, {
      method: 'POST',
      path: '/api/cancel',
      headers: { 'x-dsh-csrf': h.csrf, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.status).toBe(403);
    const foreign = await h.post('/api/cancel', {}, { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    await h.close();
  });

  it('emits CORS headers only for allowlisted origins', async () => {
    const h = await makeHarness();
    const res = await h.post('/api/cancel', {});
    expect(res.headers['access-control-allow-origin']).toBe(h.origin);
    expect(res.headers['access-control-allow-headers']).toContain('X-DSH-CSRF');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers.vary).toContain('Origin');
    // The desktop webview origin is allowlisted too.
    const app = await h.post('/api/cancel', {}, { origin: 'dsh-app://app' });
    expect(app.status).toBe(200);
    expect(app.headers['access-control-allow-origin']).toBe('dsh-app://app');
    // Non-allowed origins get no CORS headers at all.
    const denied = await h.get('/api/status', { origin: 'https://evil.example' });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await h.close();
  });

  it('gates preflight on the origin allowlist', async () => {
    const h = await makeHarness();
    const ok = await httpRequest(h.origin, {
      method: 'OPTIONS',
      path: '/api/status',
      headers: { origin: h.origin },
    });
    expect(ok.status).toBe(204);
    const denied = await httpRequest(h.origin, {
      method: 'OPTIONS',
      path: '/api/status',
      headers: { origin: 'https://evil.example' },
    });
    expect(denied.status).toBe(403);
    await h.close();
  });

  it('rejects missing and wrong CSRF tokens on header and form paths', async () => {
    const h = await makeHarness();
    expect((await h.get('/api/status', { 'x-dsh-csrf': '' })).status).toBe(403);
    const none = await httpRequest(h.origin, { path: '/api/status' });
    expect(none.status).toBe(403);
    const wrong = await h.get('/api/status', { 'x-dsh-csrf': 'wrong-token' });
    expect(wrong.status).toBe(403);
    const formMissing = await h.postForm('/oauth/start', {
      profileId: '',
      enablePlan: 'false',
    });
    expect(formMissing.status).toBe(403);
    const formWrong = await h.postForm('/oauth/start', {
      csrf: 'wrong-token',
      profileId: '',
      enablePlan: 'false',
    });
    expect(formWrong.status).toBe(403);
    // A bad header cannot be bypassed by a correct form field.
    const bypass = await h.postForm(
      '/oauth/start',
      { csrf: h.csrf, profileId: '', enablePlan: 'false' },
      { 'x-dsh-csrf': 'wrong-token' },
    );
    expect(bypass.status).toBe(403);
    await h.close();
  });
});

describe('request body handling', () => {
  it('caps POST bodies at 8 KiB', async () => {
    const h = await makeHarness();
    const res = await h.post('/api/rename', `{"id":"x","label":"${'a'.repeat(9000)}"}`);
    expect(res.status).toBe(413);
    await h.close();
  });

  it('maps malformed JSON to a generic 400', async () => {
    const h = await makeHarness();
    const res = await h.post('/api/rename', '{definitely not json');
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toBe('Invalid request');
    await h.close();
  });
});

describe('oauth endpoints', () => {
  it('redirects /oauth/start to the provider with the full parameter set', async () => {
    const h = await makeHarness();
    const res = await h.postForm('/oauth/start', {
      csrf: h.csrf,
      profileId: '',
      newProfile: 'true',
      enablePlan: 'true',
    });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(AUTHORIZE_ENDPOINT);
    const p = location.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe(INITIAL_CLIENT_ID);
    expect(p.get('redirect_uri')).toBe(`${h.origin}/auth/callback`);
    expect(p.get('state')).toBeTruthy();
    expect(p.get('nonce')).toBeTruthy();
    expect(p.get('code_challenge')).toBeTruthy();
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('resource')).toBe(RESOURCE);
    expect(p.get('scope')).toBe(SCOPES.join(' '));
    expect(p.get('agent_name_hint')).toBeTruthy();
    expect(p.get('ext_agent_host_id')).toBe((await h.vault.read()).hostId);
    expect(p.get('prompt')).toBe('consent');
    // The start attempt is now pending and cancelable.
    expect((await h.status()).pending).toBe(true);
    const cancel = await h.post('/api/cancel', {});
    expect(cancel.status).toBe(200);
    expect((await h.status()).pending).toBe(false);
    await h.close();
  });

  it('turns a callback failure into a 303 plus a status notice', async () => {
    const h = await makeHarness();
    const res = await h.get('/auth/callback?code=c&state=nobody-knows-this');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    const status = await h.status();
    expect(status.notice).toBe('unknown or replayed sign-in state');
    await h.close();
  });
});

describe('account API', () => {
  it('returns safe account views and records sign-in via the loopback', async () => {
    const h = await makeHarness();
    const { accountId } = await signIn(h, { email: 'user@example.com' });
    const status = await h.status();
    expect(status.profile).toBe('test-profile');
    expect(status.pending).toBe(false);
    expect(status.activeAccountId).toBe(accountId);
    expect(status.accounts).toHaveLength(1);
    const account = status.accounts[0]!;
    expect(account).not.toHaveProperty('tokens');
    expect(account).not.toHaveProperty('subject');
    expect(account).not.toHaveProperty('accessToken');
    expect(account).not.toHaveProperty('refreshToken');
    expect(account).not.toHaveProperty('idToken');
    expect(account.hasTokens).toBe(true);
    expect(account.planEnabled).toBe(true);
    expect(account.status).toBe('connected');
    expect(account.clientId).toBe(ISSUED_CLIENT);
    expect(account.email).toBe('user@example.com');
    // The document never contains the stored secrets either.
    const page = await h.get('/');
    expect(page.body).not.toContain('at-mgmt');
    expect(page.body).not.toContain('rt-mgmt');
    await h.close();
  });

  it('selects, renames, and dismisses the welcome hint per account', async () => {
    const h = await makeHarness();
    const first = await signIn(h, { subject: 'user-1' });
    const second = await signIn(h, { subject: 'user-2' });
    let status = await h.status();
    expect(status.activeAccountId).toBe(second.accountId);
    const select = await h.post('/api/select', { id: first.accountId });
    expect(select.status).toBe(200);
    status = await h.status();
    expect(status.activeAccountId).toBe(first.accountId);
    expect(JSON.parse(select.body).activeAccountId).toBe(first.accountId);
    const rename = await h.post('/api/rename', { id: first.accountId, label: 'Work account' });
    expect(rename.status).toBe(200);
    expect(JSON.parse(rename.body).accounts.find((a: { id: string }) => a.id === first.accountId).label).toBe('Work account');
    const welcomed = await h.post('/api/welcomed', { id: first.accountId });
    expect(welcomed.status).toBe(200);
    const account = (await h.status()).accounts.find((a) => a.id === first.accountId)!;
    expect(account.welcomed).toBe(true);
    // Unknown ids are 400s, not silent no-ops.
    expect((await h.post('/api/select', { id: 'nope' })).status).toBe(400);
    expect((await h.post('/api/welcomed', { id: 'nope' })).status).toBe(400);
    // The flag is durable: reopen the vault and check the persisted record.
    await h.manager.close();
    const reopened = await openVault({ root: h.root, backend: 'file' });
    const persisted = (await reopened.read()).accounts.find((a) => a.id === first.accountId)!;
    expect(persisted.welcomed).toBe(true);
    await reopened.close();
    await h.close();
  });

  it('refreshes the model catalog for the active or named account', async () => {
    const h = await makeHarness();
    const { accountId } = await signIn(h);
    h.respondModels(() =>
      jsonResponse({
        models: [
          { slug: 'm-one', display_name: 'M One', visibility: 'list' },
          { slug: 'm-two', display_name: 'M Two', visibility: 'list' },
          { slug: 'hidden', display_name: 'Hidden', visibility: 'unlisted' },
        ],
      }),
    );
    const res = await h.post('/api/models', {});
    expect(res.status).toBe(200);
    const account = JSON.parse(res.body).accounts.find((a: { id: string }) => a.id === accountId);
    expect(account.models).toHaveLength(3);
    expect((await h.status()).accounts[0]!.models[0]!.slug).toBe('m-one');
    const named = await h.post('/api/models', { id: accountId });
    expect(named.status).toBe(200);
    expect((await h.post('/api/models', { id: 'nope' })).status).toBe(400);
    await h.close();
  });

  it('signs out: clears tokens and models while keeping the registration', async () => {
    const h = await makeHarness();
    const { accountId } = await signIn(h);
    h.respondModels(() => jsonResponse({ models: [{ slug: 'm', display_name: 'M', visibility: 'list' }] }));
    await h.post('/api/models', {});
    const res = await h.post('/api/signout', { id: accountId });
    expect(res.status).toBe(200);
    const account = (await h.status()).accounts.find((a) => a.id === accountId)!;
    expect(account.hasTokens).toBe(false);
    expect(account.status).toBe('signed-out');
    expect(account.models).toHaveLength(0);
    expect(account.clientId).toBe(ISSUED_CLIENT);
    expect((await h.vault.read()).accounts[0]!.clientId).toBe(ISSUED_CLIENT);
    await h.close();
  });

  it('removes an account registration entirely through /api/remove', async () => {
    const h = await makeHarness();
    const first = await signIn(h, { subject: 'user-1' });
    const second = await signIn(h, { subject: 'user-2' });
    const res = await h.post('/api/remove', { id: second.accountId });
    expect(res.status).toBe(200);
    const status = await h.status();
    expect(status.accounts.map((a: { id: string }) => a.id)).toEqual([first.accountId]);
    expect((await h.vault.read()).accounts).toHaveLength(1);
    // Removing the active account clears the selection rather than re-picking.
    const removed = await h.post('/api/remove', { id: first.accountId });
    expect(removed.status).toBe(200);
    expect((await h.status()).activeAccountId).toBeUndefined();
    expect((await h.post('/api/remove', { id: 'nope' })).status).toBe(400);
    await h.close();
  });
});

describe('network API', () => {
  it('saves a validated network configuration through the vault', async () => {
    const h = await makeHarness({ network: true });
    let status = await h.status();
    expect(status.network).toEqual({ mode: 'system' });
    const res = await h.post('/api/network', { mode: 'proxy', proxyUrl: 'http://127.0.0.1:7890/' });
    expect(res.status).toBe(200);
    status = await h.status();
    expect(status.network).toEqual({ mode: 'proxy', proxyUrl: 'http://127.0.0.1:7890' });
    expect((await h.vault.read()).network).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://127.0.0.1:7890',
    });
    expect((await h.post('/api/network', { mode: 'bogus' })).status).toBe(400);
    await h.close();
  });

  it('refuses the network route when no network seam exists', async () => {
    const h = await makeHarness();
    const res = await h.post('/api/network', { mode: 'direct' });
    expect(res.status).toBe(400);
    await h.close();
  });
});

describe('lifecycle', () => {
  it('binds an ephemeral port and falls back on EADDRINUSE', async () => {
    const first = await makeHarness();
    const port = Number(new URL(first.origin).port);
    expect(port).toBeGreaterThan(0);
    // A second server requesting the occupied port retries on port 0.
    const root = await tempRoot();
    const vault = await openVault({ root, backend: 'file' });
    const manager = new AuthManager({
      vault,
      fetch: createFetchMock(() => jsonResponse({})).fetch,
    });
    await manager.initialize();
    const retried = await startManagement(manager, { port });
    expect(retried.origin).not.toBe(first.origin);
    const res = await httpRequest(retried.origin, {
      path: '/api/status',
      headers: { 'x-dsh-csrf': retried.csrf },
    });
    expect(res.status).toBe(200);
    await retried.close();
    await manager.close();
    await first.close();
  });

  it('close() stops the listener and refuses later connections', async () => {
    const h = await makeHarness();
    await h.mgmt.close();
    // A socket just destroyed by closeAllConnections can answer the next
    // connect with ECONNRESET instead of ECONNREFUSED; either is a refused
    // connection — the listener is gone.
    await expect(httpRequest(h.origin, { path: '/' })).rejects.toMatchObject({
      code: expect.stringMatching(/^ECONN(RESET|REFUSED)$/),
    });
    // close() is idempotent.
    await h.mgmt.close();
    await h.manager.close();
  });
});
