import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  AGENT_NAME,
  AuthManager,
  AUTHORIZE_ENDPOINT,
  DISCOVERY_URL,
  INITIAL_CLIENT_ID,
  ISSUER,
  MODELS_URL,
  RESPONSES_URL,
  SCOPES,
  TOKEN_ENDPOINT,
} from '../src/oauth.ts';
import { openVault } from '../src/storage.ts';
import type { Vault } from '../src/storage.ts';
import { PlanError } from '../src/types.ts';
import {
  createFetchMock,
  createSigner,
  deferred,
  jsonResponse,
  tempRoot,
} from './helpers.ts';
import type { FetchCall, FetchHandler, Signer } from './helpers.ts';

const REDIRECT = 'http://127.0.0.1:40123/auth/callback';
const ISSUED_CLIENT = 'client-issued-abc';
const FULL_SCOPES = SCOPES.join(' ');
const REVOKE_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/revoke';
const NO_PLAN_SCOPES = 'openid profile email offline_access';

type TokenHandler = (
  form: URLSearchParams,
  init: RequestInit | undefined,
) => Promise<Response> | Response;

interface Harness {
  root: string;
  vault: Vault;
  manager: AuthManager;
  signer: Signer;
  calls: FetchCall[];
  tokenForms: URLSearchParams[];
  respondToken: (fn: TokenHandler) => void;
  respondDiscovery: (fn: () => Response | Promise<Response>) => void;
  respondRevoke: (fn: () => Response | Promise<Response>) => void;
  respondInference: (fn: FetchHandler) => void;
  respondModels: (fn: FetchHandler) => void;
  setNow: (ms: number) => void;
  getNow: () => number;
}

async function makeHarness(options?: {
  vault?: Vault;
  requestTimeoutMs?: number;
  authorizationTimeoutMs?: number;
  onChange?: () => void;
}): Promise<Harness> {
  const root = await tempRoot();
  const vault = options?.vault ?? (await openVault({ root, backend: 'file' }));
  const signer = await createSigner();
  let nowMs = 1_760_000_000_000;
  const tokenForms: URLSearchParams[] = [];
  let tokenHandler: TokenHandler = () => jsonResponse({ error: 'unexpected' }, 500);
  let discoveryHandler: () => Response | Promise<Response> = () =>
    jsonResponse({ revocation_endpoint: REVOKE_ENDPOINT });
  let revokeHandler: () => Response | Promise<Response> = () =>
    new Response(null, { status: 200 });
  let inferenceHandler: FetchHandler = () => jsonResponse({ error: 'unexpected' }, 500);
  let modelsHandler: FetchHandler = () => jsonResponse({ error: 'unexpected' }, 500);
  const { fetch: fetchMock, calls } = createFetchMock((url, init, input) => {
    if (url === TOKEN_ENDPOINT) {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      tokenForms.push(form);
      return tokenHandler(form, init);
    }
    if (url === DISCOVERY_URL) return discoveryHandler();
    if (url === REVOKE_ENDPOINT) return revokeHandler();
    if (url === RESPONSES_URL) return inferenceHandler(url, init, input);
    if (url === MODELS_URL) return modelsHandler(url, init, input);
    return jsonResponse({ error: 'unexpected' }, 500);
  });
  const manager = new AuthManager({
    vault,
    fetch: fetchMock,
    now: () => nowMs,
    jwks: signer.jwks,
    requestTimeoutMs: options?.requestTimeoutMs ?? 5_000,
    authorizationTimeoutMs: options?.authorizationTimeoutMs ?? 60_000,
    onChange: options?.onChange,
  });
  await manager.initialize();
  return {
    root,
    vault,
    manager,
    signer,
    calls,
    tokenForms,
    respondToken: (fn) => {
      tokenHandler = fn;
    },
    respondDiscovery: (fn) => {
      discoveryHandler = fn;
    },
    respondRevoke: (fn) => {
      revokeHandler = fn;
    },
    respondInference: (fn) => {
      inferenceHandler = fn;
    },
    respondModels: (fn) => {
      modelsHandler = fn;
    },
    setNow: (ms) => {
      nowMs = ms;
    },
    getNow: () => nowMs,
  };
}

async function beginAuth(
  manager: AuthManager,
  opts?: { accountId?: string; enablePlan?: boolean },
): Promise<{ url: URL; state: string; nonce: string; challenge: string }> {
  const authUrl = await manager.begin(REDIRECT, opts?.accountId, opts?.enablePlan);
  const url = new URL(authUrl);
  return {
    url,
    state: url.searchParams.get('state')!,
    nonce: url.searchParams.get('nonce')!,
    challenge: url.searchParams.get('code_challenge')!,
  };
}

function callbackUrl(query: Record<string, string>): URL {
  const url = new URL(REDIRECT);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url;
}

interface SignInOptions {
  accountId?: string;
  enablePlan?: boolean;
  subject?: string;
  clientId?: string;
  email?: string;
  scopes?: string;
  expiresIn?: number;
  accessToken?: string;
  refreshToken?: string;
  /** Control the client_id query parameter on the callback. */
  callbackClientId?: string | null;
  idTokenSpec?: Parameters<Signer['sign']>[0];
  tokenExtra?: Record<string, unknown>;
}

/** Drive a complete mocked sign-in; returns the stored account id. */
async function signIn(h: Harness, opts: SignInOptions = {}): Promise<string> {
  const { state, nonce } = await beginAuth(h.manager, opts);
  const clientId = opts.clientId ?? ISSUED_CLIENT;
  const subject = opts.subject ?? 'user-sub-1';
  const idToken = await h.signer.sign({
    iss: ISSUER,
    aud: clientId,
    sub: subject,
    nonce,
    email: opts.email,
    ...opts.idTokenSpec,
  });
  h.respondToken(() =>
    jsonResponse({
      access_token: opts.accessToken ?? 'at-1',
      refresh_token: opts.refreshToken ?? 'rt-1',
      id_token: idToken,
      token_type: 'Bearer',
      expires_in: opts.expiresIn ?? 3600,
      scope: opts.scopes ?? FULL_SCOPES,
      client_id: clientId,
      ...opts.tokenExtra,
    }),
  );
  const query: Record<string, string> = { code: 'the-code', state };
  const callbackClientId = opts.callbackClientId === undefined ? clientId : opts.callbackClientId;
  if (callbackClientId !== null) query.client_id = callbackClientId;
  await h.manager.complete(callbackUrl(query));
  const view = h.manager.snapshot();
  return view.activeAccountId!;
}

describe('authorization request', () => {
  it('builds a first-time URL with the fixed DCR name and PKCE S256', async () => {
    const h = await makeHarness();
    const { url, challenge } = await beginAuth(h.manager);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE_ENDPOINT);
    const p = url.searchParams;
    expect(p.get('client_id')).toBe(INITIAL_CLIENT_ID);
    expect(p.get('agent_name_hint')).toBe(AGENT_NAME);
    expect(p.get('response_type')).toBe('code');
    expect(p.get('redirect_uri')).toBe(REDIRECT);
    expect(p.get('scope')).toBe(FULL_SCOPES);
    expect(p.get('resource')).toBe('https://api.openai.com/v1');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('state')).toBeTruthy();
    expect(p.get('nonce')).toBeTruthy();
    expect(p.get('prompt')).toBeNull();
    expect(p.get('force_reconsent')).toBeNull();
    expect(p.get('id_token_hint')).toBeNull();
    expect(p.get('ext_agent_host_id')).toBe((await h.vault.read()).hostId);

    // Complete the sign-in and verify the verifier satisfies the challenge.
    const nonce = p.get('nonce')!;
    const idToken = await h.signer.sign({ aud: ISSUED_CLIENT, sub: 'u1', nonce });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    await h.manager.complete(
      callbackUrl({ code: 'c', state: p.get('state')!, client_id: ISSUED_CLIENT }),
    );
    const verifier = h.tokenForms[0]!.get('code_verifier')!;
    expect(createHash('sha256').update(verifier, 'utf8').digest('base64url')).toBe(challenge);
    expect(h.tokenForms[0]!.get('grant_type')).toBe('authorization_code');
    expect(h.tokenForms[0]!.get('redirect_uri')).toBe(REDIRECT);
    // The exchange authenticates as the issued client, never the DCR placeholder.
    expect(h.tokenForms[0]!.get('client_id')).toBe(ISSUED_CLIENT);
    expect(h.tokenForms[0]!.get('resource')).toBe('https://api.openai.com/v1');
    await h.manager.close();
  });

  it('persists a stable urn:uuid host id before OAuth across restarts', async () => {
    const h = await makeHarness();
    const state = await h.vault.read();
    expect(state.hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    await h.vault.close();
    const vault2 = await openVault({ root: h.root, backend: 'file' });
    expect((await vault2.read()).hostId).toBe(state.hostId);
    await vault2.close();
  });

  it('returning sign-in uses the issued client_id, id_token_hint, and login_hint', async () => {
    const h = await makeHarness();
    const accountId = await signIn(h, { email: 'user@example.com' });
    const storedIdToken = (await h.manager.accountSnapshot())[0]!.tokens!.idToken;
    const { url } = await beginAuth(h.manager, { accountId });
    const p = url.searchParams;
    expect(p.get('client_id')).toBe(ISSUED_CLIENT);
    expect(p.get('agent_name_hint')).toBeNull();
    expect(p.get('id_token_hint')).toBe(storedIdToken);
    expect(p.get('login_hint')).toBe('user@example.com');
    await h.manager.close();
  });

  it('returning sign-in omits login_hint when the account has no email', async () => {
    const h = await makeHarness();
    const accountId = await signIn(h);
    const { url } = await beginAuth(h.manager, { accountId });
    expect(url.searchParams.get('login_hint')).toBeNull();
    expect(url.searchParams.get('id_token_hint')).toBeTruthy();
    await h.manager.close();
  });

  it('enablePlan adds prompt=consent and never sends force_reconsent', async () => {
    const h = await makeHarness();
    const { url } = await beginAuth(h.manager, { enablePlan: true });
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('force_reconsent')).toBeNull();
    const plain = await beginAuth(h.manager);
    expect(plain.url.searchParams.get('prompt')).toBeNull();
    await h.manager.close();
  });

  it('accepts only a bare http://127.0.0.1/auth/callback redirect URI', async () => {
    const h = await makeHarness();
    const rejected = [
      'http://localhost:40123/auth/callback',
      'https://127.0.0.1:40123/auth/callback',
      'http://[::1]:40123/auth/callback',
      'http://0.0.0.0:40123/auth/callback',
      'http://127.0.0.1:40123/other',
      'http://127.0.0.1:40123/auth/callback/extra',
      'http://user@127.0.0.1:40123/auth/callback',
      'http://user:pass@127.0.0.1:40123/auth/callback',
      'not a url',
      '',
    ];
    for (const uri of rejected) {
      await expect(h.manager.begin(uri)).rejects.toMatchObject({ code: 'misconfigured' });
    }
    await expect(h.manager.begin('http://127.0.0.1/auth/callback')).resolves.toContain(
      AUTHORIZE_ENDPOINT,
    );
    await expect(h.manager.begin(REDIRECT)).resolves.toContain(AUTHORIZE_ENDPOINT);
    // WHATWG IPv4 normalization makes these spellings of 127.0.0.1 equivalent
    await expect(h.manager.begin('http://127.1:40123/auth/callback')).resolves.toContain(
      AUTHORIZE_ENDPOINT,
    );
    await h.manager.close();
  });
});

describe('callback validation', () => {
  it('rejects missing, unknown, and duplicate state', async () => {
    const h = await makeHarness();
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'callback-invalid' });

    const { state } = await beginAuth(h.manager);
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state: 'nope', client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'callback-invalid' });

    // duplicate security params are rejected before consumption
    const dup = new URL(`${REDIRECT}?code=c&state=${state}&state=${state}&client_id=${ISSUED_CLIENT}`);
    await expect(h.manager.complete(dup)).rejects.toMatchObject({ code: 'callback-invalid' });
    await h.manager.close();
  });

  it('consumes an attempt exactly once; a replayed callback fails', async () => {
    const h = await makeHarness();
    const { state, nonce } = await beginAuth(h.manager);
    const idToken = await h.signer.sign({ aud: ISSUED_CLIENT, sub: 'u1', nonce });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    const callback = callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT });
    await h.manager.complete(callback);
    await expect(h.manager.complete(callback)).rejects.toMatchObject({
      code: 'callback-invalid',
    });
    await h.manager.close();
  });

  it('rejects expired attempts', async () => {
    const h = await makeHarness({ authorizationTimeoutMs: 60_000 });
    const { state } = await beginAuth(h.manager);
    h.setNow(h.getNow() + 61_000);
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'callback-invalid' });
    await h.manager.close();
  });

  it('surfaces provider error params as sign-in-error', async () => {
    const h = await makeHarness();
    const { state } = await beginAuth(h.manager);
    await expect(
      h.manager.complete(
        callbackUrl({ error: 'access_denied', state, client_id: ISSUED_CLIENT }),
      ),
    ).rejects.toMatchObject({ code: 'sign-in-error', providerCode: 'access_denied' });
    await h.manager.close();
  });

  it('rejects initial callbacks without an issued client_id', async () => {
    const h = await makeHarness();
    const { state } = await beginAuth(h.manager);
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state })),
    ).rejects.toMatchObject({ code: 'callback-invalid' });
    await h.manager.close();
  });

  it('rejects the dynamic client_id as an issued client', async () => {
    const h = await makeHarness();
    await expect(
      signIn(h, { callbackClientId: INITIAL_CLIENT_ID }),
    ).rejects.toMatchObject({ code: 'callback-invalid' });
    await h.manager.close();
  });

  it('rejects issued client_id values outside the bounded charset', async () => {
    const h = await makeHarness();
    for (const clientId of ['', 'has space', 'with/slash', 'with.dot', 'x'.repeat(201)]) {
      const { state } = await beginAuth(h.manager);
      await expect(
        h.manager.complete(callbackUrl({ code: 'c', state, client_id: clientId })),
      ).rejects.toMatchObject({ code: 'callback-invalid' });
    }
    await h.manager.close();
  });

  it('accepts an issued client_id without the oaiapp_ prefix', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { clientId: 'plain-issued_client-1' });
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.clientId).toBe('plain-issued_client-1');
    await h.manager.close();
  });

  it('rejects a nonce mismatch in the ID token', async () => {
    const h = await makeHarness();
    const { state } = await beginAuth(h.manager);
    const idToken = await h.signer.sign({ aud: ISSUED_CLIENT, sub: 'u1', nonce: 'wrong' });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'identity-mismatch' });
    await h.manager.close();
  });
});

describe('ID token verification', () => {
  async function expectReject(
    h: Harness,
    idTokenSpec: Parameters<Signer['sign']>[0],
    signer?: Parameters<Signer['signWith']>[0],
  ): Promise<void> {
    const { state, nonce } = await beginAuth(h.manager);
    const spec = { aud: ISSUED_CLIENT, sub: 'u1', nonce, ...idTokenSpec };
    const idToken =
      signer !== undefined ? await h.signer.signWith(signer, spec) : await h.signer.sign(spec);
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'identity-mismatch' });
  }

  it('rejects an invalid signature', async () => {
    const h = await makeHarness();
    await expectReject(h, {}, h.signer.wrongPrivateKey);
    await h.manager.close();
  });

  it('rejects a wrong issuer', async () => {
    const h = await makeHarness();
    await expectReject(h, { iss: 'https://example.com' });
    await h.manager.close();
  });

  it('rejects a wrong audience', async () => {
    const h = await makeHarness();
    await expectReject(h, { aud: 'someone-else' });
    await h.manager.close();
  });

  it('rejects an expired token', async () => {
    const h = await makeHarness();
    await expectReject(h, { exp: 1 });
    await h.manager.close();
  });

  it('rejects a missing subject', async () => {
    const h = await makeHarness();
    const { state, nonce } = await beginAuth(h.manager);
    // No sub at all: requiredClaims enforcement must fail.
    const idToken = await h.signer.sign({ aud: ISSUED_CLIENT, nonce });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at',
        refresh_token: 'rt',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'identity-mismatch' });
    await h.manager.close();
  });

  it('rejects multi-audience tokens without matching azp', async () => {
    const h = await makeHarness();
    await expectReject(h, { aud: [ISSUED_CLIENT, 'other'] });
    await h.manager.close();
  });
});

describe('sign-in outcomes', () => {
  it('persists a connected account with derived opaque id', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { email: 'user@example.com' });
    const state = await h.vault.read();
    const account = state.accounts.find((a) => a.id === id)!;
    expect(account.issuer).toBe(ISSUER);
    expect(account.clientId).toBe(ISSUED_CLIENT);
    expect(account.subject).toBe('user-sub-1');
    expect(account.status).toBe('connected');
    expect(account.email).toBe('user@example.com');
    expect(account.tokens?.accessToken).toBe('at-1');
    expect(state.activeAccountId).toBe(id);
    await h.manager.close();
  });

  it('persists a plan-disabled identity when plan scopes are absent', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { scopes: NO_PLAN_SCOPES });
    const state = await h.vault.read();
    const account = state.accounts.find((a) => a.id === id)!;
    expect(account.status).toBe('plan-disabled');
    expect(account.tokens?.scopes).toEqual(NO_PLAN_SCOPES.split(' '));
    const view = h.manager.snapshot();
    const viewAccount = view.accounts.find((a) => a.id === id)!;
    expect(viewAccount.status).toBe('plan-disabled');
    expect(viewAccount.hasTokens).toBe(true);
    await h.manager.close();
  });

  it('snapshot never exposes tokens or subjects', async () => {
    const h = await makeHarness();
    await signIn(h, { email: 'hidden@example.com' });
    const view = h.manager.snapshot();
    const serialised = JSON.stringify(view);
    expect(serialised).not.toContain('at-1');
    expect(serialised).not.toContain('rt-1');
    expect(serialised).not.toContain('user-sub-1');
    expect(view.accounts[0]).not.toHaveProperty('tokens');
    expect(view.accounts[0]).not.toHaveProperty('subject');
    await h.manager.close();
  });

  it('rejects returning sign-in bound to a different subject, preserving both accounts', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a', accessToken: 'at-a' });
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b', accessToken: 'at-b' });
    // Returning sign-in for A whose ID token actually identifies B.
    await expect(
      signIn(h, { accountId: a, subject: 'sub-b', clientId: 'client-a', accessToken: 'at-evil' }),
    ).rejects.toMatchObject({ code: 'identity-mismatch' });
    const state = await h.vault.read();
    expect(state.accounts).toHaveLength(2);
    const accA = state.accounts.find((x) => x.id === a)!;
    const accB = state.accounts.find((x) => x.id === b)!;
    expect(accA.tokens?.accessToken).toBe('at-a');
    expect(accA.subject).toBe('sub-a');
    expect(accB.tokens?.accessToken).toBe('at-b');
    await h.manager.close();
  });

  it('canceled, closed, or superseded sign-ins cannot commit', async () => {
    const h = await makeHarness();
    // cancel
    const first = await beginAuth(h.manager);
    h.manager.cancel();
    await expect(
      h.manager.complete(
        callbackUrl({ code: 'c', state: first.state, client_id: ISSUED_CLIENT }),
      ),
    ).rejects.toMatchObject({ code: 'callback-invalid' });
    // superseded by a newer begin
    const second = await beginAuth(h.manager);
    const third = await beginAuth(h.manager);
    await expect(
      h.manager.complete(
        callbackUrl({ code: 'c', state: second.state, client_id: ISSUED_CLIENT }),
      ),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(third.state).toBeTruthy();
    await h.manager.close();
    await expect(h.manager.complete(callbackUrl({ code: 'c', state: 'x' }))).rejects.toMatchObject(
      { code: 'closed' },
    );
  });
});

describe('access and refresh', () => {
  it('returns the cached token while it is fresh', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    const { token, signal } = await h.manager.access(id);
    expect(token).toBe('at-1');
    expect(signal.aborted).toBe(false);
    expect(h.tokenForms.filter((f) => f.get('grant_type') === 'refresh_token')).toHaveLength(0);
    await h.manager.close();
  });

  it('refreshes near expiry and rotates stored tokens', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-2',
        refresh_token: 'rt-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    const { token } = await h.manager.access(id);
    expect(token).toBe('at-2');
    const refreshCall = h.tokenForms.find((f) => f.get('grant_type') === 'refresh_token')!;
    expect(refreshCall.get('refresh_token')).toBe('rt-1');
    expect(refreshCall.get('client_id')).toBe(ISSUED_CLIENT);
    expect(refreshCall.get('resource')).toBe('https://api.openai.com/v1');
    const state = await h.vault.read();
    const account = state.accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-2');
    expect(account.tokens?.refreshToken).toBe('rt-2');
    await h.manager.close();
  });

  it('two vault instances over one root perform exactly one rotation', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    const vault2 = await openVault({ root: h.root, backend: 'file' });
    const fetchInvoked = deferred();
    const release = deferred();
    let tokenCalls = 0;
    const { fetch: fetch2, calls: calls2 } = createFetchMock((url, init) => {
      void init;
      if (url === TOKEN_ENDPOINT) {
        tokenCalls += 1;
        fetchInvoked.resolve();
        return release.promise.then(() =>
          jsonResponse({
            access_token: 'at-rotated',
            refresh_token: 'rt-rotated',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: FULL_SCOPES,
          }),
        );
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    void calls2;
    const manager2 = new AuthManager({
      vault: vault2,
      fetch: fetch2,
      now: () => h.getNow(),
      jwks: h.signer.jwks,
    });
    await manager2.initialize();
    const p1 = manager2.access(id);
    await fetchInvoked.promise; // manager2 holds the lock inside its refresh
    const p2 = h.manager.access(id); // blocks on the lock, then re-reads fresh state
    release.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.token).toBe('at-rotated');
    expect(r2.token).toBe('at-rotated');
    expect(tokenCalls).toBe(1);
    expect(h.tokenForms.filter((f) => f.get('grant_type') === 'refresh_token')).toHaveLength(0);
    await manager2.close();
    await h.manager.close();
  });

  it('clears tokens on terminal refresh errors but preserves them on transient ones', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    // transient first
    h.respondToken(() => jsonResponse({ error: 'server_error' }, 500));
    await expect(h.manager.access(id)).rejects.toMatchObject({ code: 'provider-error' });
    let account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-1');
    expect(account.status).toBe('connected');
    // terminal now
    h.respondToken(() => jsonResponse({ error: 'invalid_grant' }, 400));
    await expect(h.manager.access(id)).rejects.toMatchObject({ code: 'session-expired' });
    account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens).toBeUndefined();
    expect(account.status).toBe('expired');
    expect(account.clientId).toBe(ISSUED_CLIENT); // mapping retained
    await h.manager.close();
  });

  it('honours reduced scopes on refresh and clears the model catalog', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    await h.vault.transaction((state) => {
      const acc = state.accounts.find((a) => a.id === id)!;
      acc.models = [
        {
          slug: 'gpt-x',
          display_name: 'GPT X',
          visibility: 'visible',
        },
      ];
    });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-3',
        refresh_token: 'rt-3',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: NO_PLAN_SCOPES,
      }),
    );
    const { token } = await h.manager.access(id);
    expect(token).toBe('at-3');
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.scopes).toEqual(NO_PLAN_SCOPES.split(' '));
    expect(account.models).toEqual([]);
    expect(account.status).toBe('plan-disabled');
    await h.manager.close();
  });

  it('refuses refresh before earliest_refresh_at with an actionable error', async () => {
    const h = await makeHarness();
    const futureSec = Math.floor(h.getNow() / 1000) + 3600;
    const id = await signIn(h, { expiresIn: 30, tokenExtra: { earliest_refresh_at: futureSec } });
    h.respondToken(() => jsonResponse({ error: 'unexpected' }, 500));
    await expect(h.manager.access(id)).rejects.toMatchObject({
      code: 'refresh-too-early',
      retryAt: futureSec * 1000,
    });
    expect(h.tokenForms.filter((f) => f.get('grant_type') === 'refresh_token')).toHaveLength(0);
    await h.manager.close();
  });

  it('rejects a rotated id_token with a foreign subject without overwriting tokens', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    const evil = await h.signer.sign({ aud: ISSUED_CLIENT, sub: 'attacker-sub' });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-evil',
        refresh_token: 'rt-evil',
        id_token: evil,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    await expect(h.manager.access(id)).rejects.toMatchObject({ code: 'identity-mismatch' });
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-1');
    expect(account.tokens?.refreshToken).toBe('rt-1');
    await h.manager.close();
  });
});

describe('selection, logout and lifecycle', () => {
  it('switching accounts aborts bound request signals', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b' });
    await h.manager.select(a);
    const { signal } = await h.manager.access(a);
    await h.manager.select(b);
    expect(signal.aborted).toBe(true);
    await h.manager.close();
  });

  it('logout revokes remotely, clears tokens and keeps the client mapping', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    const { remoteRevoked } = await h.manager.logout(id);
    expect(remoteRevoked).toBe(true);
    const revokeCall = h.calls.find((c) => c.url === REVOKE_ENDPOINT)!;
    const form = new URLSearchParams(revokeCall.init?.body as string);
    expect(form.get('token')).toBe('rt-1');
    expect(form.get('token_type_hint')).toBe('refresh_token');
    expect(form.get('client_id')).toBe(ISSUED_CLIENT);
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens).toBeUndefined();
    expect(account.models).toEqual([]);
    expect(account.status).toBe('signed-out');
    expect(account.clientId).toBe(ISSUED_CLIENT);
    await h.manager.close();
  });

  it('reports unconfirmed revocation but still clears locally', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondRevoke(() => jsonResponse({ error: 'server_error' }, 500));
    h.respondRevoke(() => new Response(null, { status: 500 }));
    const { remoteRevoked } = await h.manager.logout(id);
    expect(remoteRevoked).toBe(false);
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.status).toBe('signed-out');
    await h.manager.close();
  });

  it('rejects revocation endpoints outside auth.openai.com', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondDiscovery(() => jsonResponse({ revocation_endpoint: 'https://evil.example.com/x' }));
    const { remoteRevoked } = await h.manager.logout(id);
    expect(remoteRevoked).toBe(false);
    expect(h.calls.filter((c) => c.url.includes('evil.example.com'))).toHaveLength(0);
    await h.manager.close();
  });

  it('logout during an in-flight refresh prevents token resurrection', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { expiresIn: 30 });
    const release = deferred();
    const invoked = deferred();
    h.respondToken(async (_form, init) => {
      invoked.resolve();
      await release.promise;
      if (init?.signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      return jsonResponse({
        access_token: 'at-resurrected',
        refresh_token: 'rt-resurrected',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      });
    });
    const accessPromise = h.manager.access(id);
    await invoked.promise; // refresh request is in flight holding the lock
    const logoutPromise = h.manager.logout(id);
    release.resolve();
    await expect(accessPromise).rejects.toMatchObject({ code: 'aborted' });
    const { remoteRevoked } = await logoutPromise;
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens).toBeUndefined();
    expect(account.status).toBe('signed-out');
    expect(remoteRevoked).toBe(true);
    await h.manager.close();
  });

  it('remove deletes the registration and clears the active selection without picking another', async () => {
    const h = await makeHarness();
    const a = await signIn(h, {
      subject: 'sub-a',
      clientId: 'client-a',
      refreshToken: 'rt-a',
    });
    const b = await signIn(h, {
      subject: 'sub-b',
      clientId: 'client-b',
      refreshToken: 'rt-b',
    });
    await h.manager.select(a);
    await h.manager.remove(a);
    const state = await h.vault.read();
    expect(state.accounts.map((acc) => acc.id)).toEqual([b]);
    expect(state.activeAccountId).toBeUndefined();
    const revokeCall = h.calls.find((c) => c.url === REVOKE_ENDPOINT)!;
    const form = new URLSearchParams(revokeCall.init?.body as string);
    expect(form.get('token')).toBe('rt-a');
    expect(form.get('client_id')).toBe('client-a');
    await expect(h.manager.remove(a)).rejects.toMatchObject({ code: 'not-found' });
    await h.manager.close();
  });

  it('remove of a non-active account keeps the selection and skips revocation when signed out', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    const b = await signIn(h, {
      subject: 'sub-b',
      clientId: 'client-b',
      refreshToken: 'rt-b',
    });
    await h.manager.select(a);
    await h.manager.logout(b);
    const revokeCount = h.calls.filter((c) => c.url === REVOKE_ENDPOINT).length;
    await h.manager.remove(b);
    const state = await h.vault.read();
    expect(state.accounts.map((acc) => acc.id)).toEqual([a]);
    expect(state.activeAccountId).toBe(a);
    expect(h.calls.filter((c) => c.url === REVOKE_ENDPOINT)).toHaveLength(revokeCount);
    await h.manager.close();
  });

  it('remove invalidates a pending re-auth bound to the account', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    const { state } = await beginAuth(h.manager, { accountId: id });
    await h.manager.remove(id);
    await expect(
      h.manager.complete(callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT })),
    ).rejects.toMatchObject({ code: 'callback-invalid' });
    await h.manager.close();
  });

  it('never stores the callback URL or secrets in errors', async () => {
    const h = await makeHarness();
    const { state } = await beginAuth(h.manager);
    const secret = `supersecret-${state}`;
    h.respondToken(() => jsonResponse({ error: 'invalid_grant', error_description: secret }, 400));
    try {
      await h.manager.complete(
        callbackUrl({ code: 'c', state, client_id: ISSUED_CLIENT }),
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(PlanError);
      const text = JSON.stringify(err);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(REDIRECT);
    }
    await h.manager.close();
  });
});

describe('account labels and views', () => {
  it('rename persists a trimmed label and fires onChange', async () => {
    let changes = 0;
    const h = await makeHarness({
      onChange: () => {
        changes += 1;
      },
    });
    const id = await signIn(h);
    changes = 0;
    await h.manager.rename(id, '  work account  ');
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.label).toBe('work account');
    expect(changes).toBe(1);
    expect(h.manager.activeAccount()!.label).toBe('work account');
    // boundary: exactly 200 characters is accepted
    await h.manager.rename(id, 'x'.repeat(200));
    expect((await h.vault.read()).accounts[0]!.label).toBe('x'.repeat(200));
    await h.manager.close();
  });

  it('rename rejects overlong labels, control characters, and unknown accounts', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    for (const label of ['x'.repeat(201), 'a\nb', 'a\tb', 'a\x7fb']) {
      await expect(h.manager.rename(id, label)).rejects.toMatchObject({
        code: 'misconfigured',
      });
    }
    await expect(h.manager.rename('no-such-account', 'x')).rejects.toMatchObject({
      code: 'not-found',
    });
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.label).toBe('user-sub-1');
    await h.manager.close();
  });

  it('activeAccount returns the cached token-free view', async () => {
    const h = await makeHarness();
    expect(h.manager.activeAccount()).toBeUndefined();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a', email: 'u@x.com' });
    const view = h.manager.activeAccount()!;
    expect(view.id).toBe(a);
    expect(view.planEnabled).toBe(true);
    expect(view.hasTokens).toBe(true);
    expect(view).not.toHaveProperty('tokens');
    expect(view).not.toHaveProperty('subject');
    expect(view).not.toHaveProperty('scopes');
    expect(JSON.stringify(view)).not.toContain('resource.invoke');
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b' });
    expect(h.manager.activeAccount()!.id).toBe(b);
    await h.manager.select(a);
    expect(h.manager.activeAccount()!.id).toBe(a);
    await h.manager.close();
  });

  it('accountSignal aborts on switch and logout and stays aborted after close', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b' });
    await h.manager.select(a);
    const sigA = h.manager.accountSignal(a);
    expect(sigA.aborted).toBe(false);
    await h.manager.select(b);
    expect(sigA.aborted).toBe(true);
    const sigA2 = h.manager.accountSignal(a); // a fresh generation goes live
    expect(sigA2.aborted).toBe(false);
    await h.manager.logout(a);
    expect(sigA2.aborted).toBe(true);
    await h.manager.close();
    expect(h.manager.accountSignal(a).aborted).toBe(true);
  });

  it('returning sign-in exchanges the code as the saved issued client', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    await signIn(h, { accountId: a, clientId: 'client-a', subject: 'sub-a' });
    const exchanges = h.tokenForms.filter((f) => f.get('grant_type') === 'authorization_code');
    expect(exchanges.at(-1)!.get('client_id')).toBe('client-a');
    expect(exchanges.at(-1)!.get('resource')).toBe('https://api.openai.com/v1');
    await h.manager.close();
  });
});

describe('plan inference route', () => {
  const post: RequestInit = { method: 'POST' };

  it('accepts only the exact responses endpoint', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    for (const url of [
      'https://api.openai.com/v1/models',
      'https://api.openai.com/v1/responses/extra',
      'https://api.openai.com/v1/responses?x=1',
      'http://api.openai.com/v1/responses',
      'https://evil.example.com/v1/responses',
    ]) {
      await expect(h.manager.fetchInference(id, url, post)).rejects.toMatchObject({
        code: 'misconfigured',
      });
    }
    await h.manager.close();
  });

  it('sends the bearer token and forbids redirects', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondInference(() => jsonResponse({ ok: true }));
    const res = await h.manager.fetchInference(id, RESPONSES_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"input":[]}',
    });
    expect(res.status).toBe(200);
    const call = h.calls.find((c) => c.url === RESPONSES_URL)!;
    const sent = call.input as Request;
    expect(sent.headers.get('authorization')).toBe('Bearer at-1');
    expect(sent.method).toBe('POST');
    expect(call.init?.redirect).toBe('error');
    expect(await sent.text()).toBe('{"input":[]}');
    await h.manager.close();
  });

  it('refreshes once on 401 and retries the untouched request clone', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    let inferenceCalls = 0;
    h.respondInference(() => {
      inferenceCalls += 1;
      return inferenceCalls === 1
        ? new Response('stale', { status: 401 })
        : jsonResponse({ ok: true });
    });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-2',
        refresh_token: 'rt-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    const res = await h.manager.fetchInference(id, RESPONSES_URL, {
      method: 'POST',
      body: 'payload-body',
    });
    expect(res.status).toBe(200);
    const calls = h.calls.filter((c) => c.url === RESPONSES_URL);
    expect(calls).toHaveLength(2);
    const retried = calls[1]!.input as Request;
    expect(retried.headers.get('authorization')).toBe('Bearer at-2');
    // the retried request is a pristine clone: its body was never consumed
    expect(await retried.text()).toBe('payload-body');
    const refreshes = h.tokenForms.filter((f) => f.get('grant_type') === 'refresh_token');
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.get('client_id')).toBe(ISSUED_CLIENT);
    expect(refreshes[0]!.get('resource')).toBe('https://api.openai.com/v1');
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-2');
    await h.manager.close();
  });

  it('returns the original 401 when the forced refresh fails and never retries twice', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondInference(() => new Response('still 401', { status: 401 }));
    // the forced refresh itself is rejected with a transient error
    h.respondToken(() => jsonResponse({ error: 'server_error' }, 500));
    const res = await h.manager.fetchInference(id, RESPONSES_URL, post);
    expect(res.status).toBe(401);
    expect(h.calls.filter((c) => c.url === RESPONSES_URL)).toHaveLength(1);
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-1');
    await h.manager.close();
  });

  it('does not retry a second consecutive 401', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondInference(() => new Response('still 401', { status: 401 }));
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-2',
        refresh_token: 'rt-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    const res = await h.manager.fetchInference(id, RESPONSES_URL, post);
    expect(res.status).toBe(401);
    expect(h.calls.filter((c) => c.url === RESPONSES_URL)).toHaveLength(2);
    expect(h.tokenForms.filter((f) => f.get('grant_type') === 'refresh_token')).toHaveLength(1);
    await h.manager.close();
  });

  it('aborts an in-flight request when the account is switched away', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b' });
    await h.manager.select(a);
    const invoked = deferred();
    h.respondInference(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          invoked.resolve();
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    );
    const pending = h.manager.fetchInference(a, RESPONSES_URL, post);
    await invoked.promise;
    // attach the handler before the abort lands so the rejection is never unhandled
    const assertion = expect(pending).rejects.toMatchObject({ code: 'aborted' });
    await h.manager.select(b);
    await assertion;
    await h.manager.close();
  });

  it('maps provider error codes onto account status without touching tokens or selection', async () => {
    const h = await makeHarness();
    const a = await signIn(h, { subject: 'sub-a', clientId: 'client-a' });
    const b = await signIn(h, { subject: 'sub-b', clientId: 'client-b' });
    const cases: readonly [unknown, string][] = [
      [{ error: { code: 'chatpass_v2_not_eligible' } }, 'ineligible'],
      [{ error: 'subscription_sharing_user_not_eligible' }, 'ineligible'],
      [{ detail: 'monthly_usage_limit_exceeded' }, 'quota-limited'],
      [{ detail: { code: 'chatpass_v2_blocked' } }, 'ineligible'],
      [{ error: { code: 'unrelated_code' } }, 'connected'],
    ];
    for (const [body, expected] of cases) {
      h.respondInference(() => jsonResponse(body, 403));
      const res = await h.manager.fetchInference(a, RESPONSES_URL, post);
      expect(res.status).toBe(403);
      const state = await h.vault.read();
      const acc = state.accounts.find((x) => x.id === a)!;
      expect(acc.status).toBe(expected);
      expect(acc.tokens?.accessToken).toBe('at-1');
      expect(state.activeAccountId).toBe(b);
      await h.vault.transaction((s) => {
        s.accounts.find((x) => x.id === a)!.status = 'connected';
      });
    }
    await h.manager.close();
  });
});

describe('model catalog refresh', () => {
  const catalogEntry = {
    slug: 'gpt-a',
    display_name: 'GPT A',
    visibility: 'list',
    context_window: 256_000,
  };
  const hiddenEntry = { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hidden' };

  it('fetches the catalog with the bearer token and persists valid entries in order', async () => {
    let changes = 0;
    const h = await makeHarness({
      onChange: () => {
        changes += 1;
      },
    });
    const id = await signIn(h);
    changes = 0;
    h.respondModels(() =>
      jsonResponse({ models: [catalogEntry, { slug: '' }, hiddenEntry, 'junk'] }),
    );
    const models = await h.manager.refreshModels(id);
    expect(models.map((m) => m.slug)).toEqual(['gpt-a', 'gpt-hidden']);
    const call = h.calls.find((c) => c.url === MODELS_URL)!;
    const sent = call.input as Request;
    expect(sent.method).toBe('GET');
    expect(sent.headers.get('authorization')).toBe('Bearer at-1');
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.models.map((m) => m.slug)).toEqual(['gpt-a', 'gpt-hidden']);
    expect(account.status).toBe('connected');
    expect(changes).toBe(1);
    await h.manager.close();
  });

  it('accepts a catalog larger than the default response bound', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    const large = { ...catalogEntry, display_name: 'x'.repeat(128 * 1024) };
    h.respondModels(() => jsonResponse({ models: [large, catalogEntry] }));
    const models = await h.manager.refreshModels(id);
    expect(models.map((m) => m.slug)).toEqual(['gpt-a', 'gpt-a']);
    await h.manager.close();
  });

  it('rejects a catalog larger than the catalog bound', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    const huge = { ...catalogEntry, display_name: 'x'.repeat(4 * 1024 * 1024) };
    h.respondModels(() => jsonResponse({ models: [huge] }));
    await expect(h.manager.refreshModels(id)).rejects.toMatchObject({
      code: 'provider-error',
    });
    await h.manager.close();
  });

  it('rejects a malformed top-level body', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    for (const body of [{ models: 'nope' }, { other: 1 }, 'not-an-object']) {
      h.respondModels(() => jsonResponse(body));
      await expect(h.manager.refreshModels(id)).rejects.toMatchObject({
        code: 'provider-error',
      });
    }
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.models).toEqual([]);
    await h.manager.close();
  });

  it('surfaces a PlanError on 401 without clearing tokens', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondModels(() => new Response('unauthorized', { status: 401 }));
    // the forced refresh fails too, so the original 401 stands
    h.respondToken(() => jsonResponse({ error: 'server_error' }, 500));
    await expect(h.manager.refreshModels(id)).rejects.toMatchObject({
      code: 'provider-error',
      status: 401,
    });
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-1');
    expect(account.status).toBe('connected');
    await h.manager.close();
  });

  it('retries once after a successful rotation on 401', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    let calls = 0;
    h.respondModels(() => {
      calls += 1;
      return calls === 1
        ? new Response('stale', { status: 401 })
        : jsonResponse({ models: [catalogEntry] });
    });
    h.respondToken(() =>
      jsonResponse({
        access_token: 'at-2',
        refresh_token: 'rt-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: FULL_SCOPES,
      }),
    );
    const models = await h.manager.refreshModels(id);
    expect(models.map((m) => m.slug)).toEqual(['gpt-a']);
    const requests = h.calls.filter((c) => c.url === MODELS_URL);
    expect(requests).toHaveLength(2);
    expect((requests[1]!.input as Request).headers.get('authorization')).toBe('Bearer at-2');
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.tokens?.accessToken).toBe('at-2');
    await h.manager.close();
  });

  it('maps provider error codes onto status and still reports the failure', async () => {
    const h = await makeHarness();
    const id = await signIn(h);
    h.respondModels(() => jsonResponse({ detail: { code: 'chatpass_v2_blocked' } }, 403));
    await expect(h.manager.refreshModels(id)).rejects.toMatchObject({
      code: 'provider-error',
      providerCode: 'chatpass_v2_blocked',
      status: 403,
    });
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.status).toBe('ineligible');
    expect(account.tokens?.accessToken).toBe('at-1');
    await h.manager.close();
  });

  it('keeps plan-disabled status when the catalog succeeds without plan scopes', async () => {
    const h = await makeHarness();
    const id = await signIn(h, { scopes: NO_PLAN_SCOPES });
    h.respondModels(() => jsonResponse({ models: [catalogEntry] }));
    const models = await h.manager.refreshModels(id);
    expect(models).toHaveLength(1);
    const account = (await h.vault.read()).accounts.find((a) => a.id === id)!;
    expect(account.status).toBe('plan-disabled');
    expect(h.manager.activeAccount()!.planEnabled).toBe(false);
    await h.manager.close();
  });
});
