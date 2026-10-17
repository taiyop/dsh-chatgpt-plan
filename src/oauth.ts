import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { z } from 'zod';

import type { Vault } from './storage.ts';
import {
  CatalogModelSchema,
  PlanError,
  deriveAccountId,
  hasPlanScopes,
  providerErrorCode,
  toStatusView,
} from './types.ts';
import type {
  Account,
  AccountStatus,
  AccountView,
  CatalogModel,
  StatusView,
  TokenSet,
} from './types.ts';

export { REQUIRED_PLAN_SCOPES } from './types.ts';

// Fixed protocol constants (public OAuth/OIDC surface). Endpoints are not
// configurable: deployments never get to redirect these flows elsewhere.
export const ISSUER = 'https://auth.openai.com';
export const AUTHORIZE_ENDPOINT = `${ISSUER}/api/accounts/authorize`;
export const TOKEN_ENDPOINT = `${ISSUER}/api/accounts/oauth/token`;
export const JWKS_URI = `${ISSUER}/.well-known/jwks.json`;
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
export const RESOURCE = 'https://api.openai.com/v1';
export const RESPONSES_URL = `${RESOURCE}/responses`;
export const MODELS_URL = `${RESOURCE}/models`;
export const SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  'chatgpt.tokens.use.direct',
] as const;
export const INITIAL_CLIENT_ID = 'dynamic_agent_client';
export const AGENT_NAME = 'DeepSeek Harness ChatGPT Plan';
/** Where the provider lets the user review and cap plan usage for this app. */
export const USAGE_URL = 'https://chatgpt.com/settings/usage';

const REFRESH_WINDOW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_AUTHORIZATION_TIMEOUT_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;

/** OAuth refresh error codes that permanently retire the stored grant. */
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

/** Callback query keys that must appear at most once. */
const CALLBACK_SECURITY_PARAMS = [
  'code',
  'state',
  'error',
  'error_description',
  'iss',
  'client_id',
] as const;

/**
 * Charset/length bound for an issued `client_id`. The `oaiapp_` prefix seen in
 * documentation examples is illustrative, not normative, so it is not
 * required — but the value is still bounded and credential-free.
 */
const ISSUED_CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

const ModelsResponseSchema = z.looseObject({
  models: z.array(z.unknown()),
});

/**
 * Provider plan-management error codes mapped to the persisted account
 * status. `chatpass_v2_*` covers the whole eligibility family. These codes
 * change only the account's status — never tokens, selection, or billing.
 */
function planStatusForProviderCode(code: string): AccountStatus | undefined {
  if (code === 'subscription_sharing_user_not_eligible' || code.startsWith('chatpass_v2_')) {
    return 'ineligible';
  }
  if (code.endsWith('usage_limit_exceeded')) {
    return 'quota-limited';
  }
  return undefined;
}

const TokenResponseSchema = z.looseObject({
  access_token: z.string().optional(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  token_type: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  client_id: z.string().optional(),
  earliest_refresh_at: z.union([z.number(), z.string()]).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const DiscoverySchema = z.looseObject({
  revocation_endpoint: z.string().optional(),
});

interface PendingAttempt {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  /** client_id to use at token exchange (issued id for returning sign-in). */
  clientId: string;
  accountId?: string;
  generation: number;
  createdAt: number;
}

interface HttpResult {
  status: number;
  body: unknown;
  requestId?: string;
}

export interface AuthManagerOptions {
  vault: Vault;
  fetch?: typeof fetch;
  now?: () => number;
  /** Injectable JWKS getter for tests; defaults to the live issuer JWKS URI. */
  jwks?: JWTVerifyGetKey;
  onChange?: () => void;
  requestTimeoutMs?: number;
  authorizationTimeoutMs?: number;
}

function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time equality for bearer-grade secrets; non-strings never match. */
export function equalSecret(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

function splitScopes(scope: string): string[] {
  return scope.split(/\s+/).filter((s) => s.length > 0);
}

/** earliest_refresh_at on the wire is epoch seconds or an ISO string. */
function parseEarliestRefreshAt(value: number | string | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export class AuthManager {
  private readonly vault: Vault;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly jwks: JWTVerifyGetKey;
  private readonly onChange?: () => void;
  private readonly requestTimeoutMs: number;
  private readonly authorizationTimeoutMs: number;

  private readonly pending = new Map<string, PendingAttempt>();
  private generation = 0;
  private closed = false;
  private view: StatusView | null = null;

  /** In-process coalescing of refreshes per account. */
  private readonly refreshing = new Map<string, Promise<string>>();
  /** Per-account abort generation: bound requests die on switch/logout/close. */
  private readonly controllers = new Map<string, AbortController>();
  private readonly managerAbort = new AbortController();

  constructor(options: AuthManagerOptions) {
    this.vault = options.vault;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.now = options.now ?? (() => Date.now());
    this.jwks = options.jwks ?? createRemoteJWKSet(new URL(JWKS_URI));
    this.onChange = options.onChange;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.authorizationTimeoutMs =
      options.authorizationTimeoutMs ?? DEFAULT_AUTHORIZATION_TIMEOUT_MS;
  }

  private assertOpen(): void {
    if (this.closed) throw new PlanError('closed', 'auth manager is closed');
  }

  async initialize(): Promise<void> {
    this.assertOpen();
    this.view = toStatusView(await this.vault.read());
  }

  /** Cached, token-free status projection. Requires initialize(). */
  snapshot(): StatusView {
    if (!this.view) {
      throw new PlanError('misconfigured', 'AuthManager.initialize() has not completed');
    }
    return structuredClone(this.view);
  }

  /** Full account records including secrets — backend use only. */
  async accountSnapshot(): Promise<readonly Account[]> {
    this.assertOpen();
    return structuredClone((await this.vault.read()).accounts);
  }

  /**
   * Start a sign-in. Returns the authorization URL. With `accountId` this is a
   * returning sign-in (issued client_id, id_token_hint when available);
   * otherwise a first-time dynamic-agent-client registration.
   */
  async begin(redirectUri: string, accountId?: string, enablePlan?: boolean): Promise<string> {
    this.assertOpen();
    // Loopback-only redirect contract: plain http on 127.0.0.1 (never the
    // `localhost` name, which can resolve elsewhere) at the fixed callback
    // path, with no embedded credentials.
    let redirect: URL;
    try {
      redirect = new URL(redirectUri);
    } catch (err) {
      void err;
      throw new PlanError('misconfigured', 'redirect URI is not a valid URL');
    }
    if (
      redirect.protocol !== 'http:' ||
      redirect.hostname !== '127.0.0.1' ||
      redirect.pathname !== '/auth/callback' ||
      redirect.username !== '' ||
      redirect.password !== ''
    ) {
      throw new PlanError(
        'misconfigured',
        'redirect URI must be http://127.0.0.1[:port]/auth/callback',
      );
    }
    this.prunePending();
    // hostId was persisted when the vault was opened — before any OAuth use.
    const state = await this.vault.read();
    const hostId = state.hostId;
    let clientId = INITIAL_CLIENT_ID;
    let idTokenHint: string | undefined;
    let loginHint: string | undefined;
    if (accountId !== undefined) {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) throw new PlanError('not-found', 'no such account');
      clientId = account.clientId;
      idTokenHint = account.tokens?.idToken;
      loginHint = account.email;
    }
    // A new begin supersedes every earlier pending attempt.
    this.generation += 1;
    const attempt: PendingAttempt = {
      state: randomToken(),
      nonce: randomToken(),
      codeVerifier: randomToken(),
      redirectUri,
      clientId,
      accountId,
      generation: this.generation,
      createdAt: this.now(),
    };
    this.pending.set(attempt.state, attempt);
    const url = new URL(AUTHORIZE_ENDPOINT);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', SCOPES.join(' '));
    url.searchParams.set('state', attempt.state);
    url.searchParams.set('nonce', attempt.nonce);
    url.searchParams.set('code_challenge', pkceChallenge(attempt.codeVerifier));
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('resource', RESOURCE);
    url.searchParams.set('ext_agent_host_id', hostId);
    if (accountId === undefined) {
      url.searchParams.set('agent_name_hint', AGENT_NAME);
    }
    if (idTokenHint !== undefined) {
      url.searchParams.set('id_token_hint', idTokenHint);
    }
    if (loginHint !== undefined) {
      url.searchParams.set('login_hint', loginHint);
    }
    if (enablePlan === true) {
      url.searchParams.set('prompt', 'consent');
    }
    return url.toString();
  }

  /**
   * Complete a sign-in from the loopback callback URL. The attempt is consumed
   * exactly once: any failure makes the callback unreplayable.
   */
  async complete(callback: URL): Promise<void> {
    this.assertOpen();
    const params = callback.searchParams;
    for (const name of CALLBACK_SECURITY_PARAMS) {
      if (params.getAll(name).length > 1) {
        throw new PlanError('callback-invalid', `duplicate callback parameter: ${name}`);
      }
    }
    const stateParam = params.get('state');
    if (stateParam === null || stateParam === '') {
      throw new PlanError('callback-invalid', 'callback is missing state');
    }
    const attempt = this.consumeAttempt(stateParam);
    if (!attempt) {
      throw new PlanError('callback-invalid', 'unknown or replayed sign-in state');
    }
    if (this.now() - attempt.createdAt > this.authorizationTimeoutMs) {
      throw new PlanError('callback-invalid', 'sign-in attempt expired');
    }
    if (attempt.generation !== this.generation) {
      throw new PlanError('aborted', 'sign-in attempt was canceled or superseded');
    }
    const errorParam = params.get('error');
    if (errorParam !== null) {
      throw new PlanError('sign-in-error', 'provider returned an error during sign-in', {
        providerCode: errorParam,
      });
    }
    const code = params.get('code');
    if (code === null || code === '') {
      throw new PlanError('callback-invalid', 'callback is missing code');
    }

    const prior = await this.loadAttemptAccount(attempt);
    const cbClientId = params.get('client_id');
    let issuedClientId: string;
    if (attempt.accountId === undefined) {
      if (
        cbClientId === null ||
        cbClientId === INITIAL_CLIENT_ID ||
        !ISSUED_CLIENT_ID_PATTERN.test(cbClientId)
      ) {
        throw new PlanError(
          'callback-invalid',
          'initial sign-in callback lacks a valid issued client_id',
        );
      }
      issuedClientId = cbClientId;
    } else {
      if (cbClientId !== null && prior!.clientId !== cbClientId) {
        throw new PlanError('identity-mismatch', 'callback client_id does not match the account');
      }
      issuedClientId = prior!.clientId;
    }

    // The exchange authenticates as the ISSUED client, never the dynamic
    // registration placeholder, and re-states the target resource.
    const response = await this.postForm(
      TOKEN_ENDPOINT,
      {
        grant_type: 'authorization_code',
        client_id: issuedClientId,
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.codeVerifier,
        resource: RESOURCE,
      },
      this.opSignal(),
    );
    if (response.status < 200 || response.status >= 300) {
      throw new PlanError('sign-in-error', 'token exchange failed', {
        status: response.status,
        providerCode: providerErrorCode(response.body),
        requestId: response.requestId,
      });
    }
    const parsed = TokenResponseSchema.safeParse(response.body);
    if (!parsed.success) {
      throw new PlanError('provider-error', 'token exchange returned a malformed response', {
        status: response.status,
        requestId: response.requestId,
      });
    }
    const data = parsed.data;
    if (
      data.token_type === undefined ||
      data.token_type.toLowerCase() !== 'bearer' ||
      typeof data.expires_in !== 'number' ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 ||
      data.access_token === undefined ||
      data.access_token === ''
    ) {
      throw new PlanError('provider-error', 'token exchange returned an unusable response', {
        status: response.status,
        requestId: response.requestId,
      });
    }
    if (data.client_id !== undefined && data.client_id !== issuedClientId) {
      throw new PlanError('identity-mismatch', 'token response client_id does not match the callback');
    }
    if (data.id_token === undefined) {
      throw new PlanError('provider-error', 'token exchange response is missing id_token', {
        status: response.status,
        requestId: response.requestId,
      });
    }
    const scopeField = data.scope;
    if (scopeField === undefined) {
      throw new PlanError('provider-error', 'token exchange response is missing scope', {
        status: response.status,
        requestId: response.requestId,
      });
    }
    const refreshToken = data.refresh_token ?? prior?.tokens?.refreshToken;
    if (refreshToken === undefined) {
      throw new PlanError('provider-error', 'token exchange response is missing refresh_token', {
        status: response.status,
        requestId: response.requestId,
      });
    }

    const payload = await this.verifyIdToken(data.id_token, {
      clientId: issuedClientId,
      nonce: attempt.nonce,
      subject: prior?.subject,
    });

    const scopes = splitScopes(scopeField);
    const email = typeof payload.email === 'string' ? payload.email : undefined;
    const tokens: TokenSet = {
      accessToken: data.access_token,
      refreshToken,
      idToken: data.id_token,
      scopes,
      expiresAt: this.now() + data.expires_in * 1000,
    };
    const earliestRefreshAt = parseEarliestRefreshAt(data.earliest_refresh_at);
    if (earliestRefreshAt !== undefined) tokens.earliestRefreshAt = earliestRefreshAt;
    const status: Account['status'] = hasPlanScopes(scopes) ? 'connected' : 'plan-disabled';

    await this.vault.transaction((state) => {
      // Final gate: a cancel/close/new begin during the exchange must not commit.
      if (attempt.generation !== this.generation) {
        throw new PlanError('aborted', 'sign-in attempt was canceled or superseded');
      }
      if (attempt.accountId === undefined) {
        const id = deriveAccountId(ISSUER, issuedClientId, payload.sub!);
        const existing = state.accounts.find((a) => a.id === id);
        if (existing) {
          existing.tokens = tokens;
          existing.status = status;
          existing.label = email ?? existing.label;
          if (email !== undefined) existing.email = email;
        } else {
          const account: Account = {
            id,
            issuer: ISSUER,
            subject: payload.sub!,
            clientId: issuedClientId,
            label: email ?? payload.sub!,
            tokens,
            models: [],
            status,
          };
          if (email !== undefined) account.email = email;
          state.accounts.push(account);
        }
        state.activeAccountId = id;
      } else {
        const account = state.accounts.find((a) => a.id === attempt.accountId);
        if (!account) throw new PlanError('not-found', 'account disappeared during sign-in');
        account.tokens = tokens;
        account.status = status;
        if (email !== undefined) {
          account.email = email;
          account.label = email;
        }
        state.activeAccountId = account.id;
      }
    });
    await this.markChanged();
  }

  /** Invalidate every pending sign-in attempt. */
  cancel(): void {
    this.generation += 1;
    this.pending.clear();
  }

  /** Whether any sign-in attempt is still awaiting its callback. */
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /**
   * Return a usable access token, refreshing only when within 60s of expiry.
   * Never refreshes before earliestRefreshAt; concurrent callers coalesce.
   * `force` skips the expiry recheck (a 401 already proved the stored token
   * stale); `failedToken` lets a forced caller reuse a token rotated by
   * someone else while it waited.
   */
  async access(
    accountId: string,
    options?: { force?: boolean; failedToken?: string },
  ): Promise<{ token: string; signal: AbortSignal }> {
    this.assertOpen();
    const state = await this.vault.read();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) throw new PlanError('not-found', 'no such account');
    if (account.tokens === undefined) {
      throw new PlanError('not-authorized', 'account has no tokens; sign in again');
    }
    if (options?.force !== true && account.tokens.expiresAt - REFRESH_WINDOW_MS > this.now()) {
      return { token: account.tokens.accessToken, signal: this.signalFor(accountId) };
    }
    let pending = this.refreshing.get(accountId);
    if (!pending) {
      pending = this.performRefresh(accountId, options);
      this.refreshing.set(accountId, pending);
      pending.then(
        () => this.refreshing.delete(accountId),
        () => this.refreshing.delete(accountId),
      );
    }
    const token = await pending;
    await this.markChanged();
    return { token, signal: this.signalFor(accountId) };
  }

  /**
   * The per-account generation signal: requests bound to it abort on account
   * switch, logout, and manager close. Safe to compose into fetch signals.
   */
  accountSignal(accountId: string): AbortSignal {
    // On a closed manager every account controller was aborted and cleared;
    // hand out the manager signal, which is already aborted, rather than
    // minting a fresh live one.
    if (this.closed) return this.managerAbort.signal;
    return this.signalFor(accountId);
  }

  /** Active account projection off the cached view, or undefined. */
  activeAccount(): AccountView | undefined {
    const view = this.view;
    if (view?.activeAccountId === undefined) return undefined;
    const account = view.accounts.find((a) => a.id === view.activeAccountId);
    return account === undefined ? undefined : structuredClone(account);
  }

  /** Update one account's display label (bounded, control-character free). */
  async rename(accountId: string, label: string): Promise<void> {
    this.assertOpen();
    if (label.length > 200 || /[\x00-\x1f\x7f]/.test(label)) {
      throw new PlanError(
        'misconfigured',
        'account label must be at most 200 characters without control characters',
      );
    }
    const trimmed = label.trim();
    await this.vault.transaction((state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) throw new PlanError('not-found', 'no such account');
      account.label = trimmed;
    });
    await this.markChanged();
  }

  /**
   * Persist the post-authorization hint dismissal for one account. The flag
   * is monotonic, so a repeated dismissal skips the vault write entirely.
   */
  async markWelcomed(accountId: string): Promise<void> {
    this.assertOpen();
    const state = await this.vault.read();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) throw new PlanError('not-found', 'no such account');
    if (account.welcomed === true) return;
    await this.vault.transaction((s) => {
      const current = s.accounts.find((a) => a.id === accountId);
      if (current) current.welcomed = true;
    });
    await this.markChanged();
  }

  /**
   * Send one request on the plan route with the account's bearer token. The
   * target must be exactly the allowlisted responses endpoint. A 401 triggers
   * one forced refresh and one retry of the still-unstarted request — a body
   * whose streaming has begun is never replayed. When the refresh itself
   * fails, the original 401 response is returned untouched.
   */
  async fetchInference(
    accountId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> {
    this.assertOpen();
    const template = new Request(input, init);
    this.throwIfAborted(template.signal);
    if (template.url !== RESPONSES_URL) {
      throw new PlanError(
        'misconfigured',
        'plan requests must target https://api.openai.com/v1/responses',
      );
    }
    return this.sendPlanRequest(accountId, template);
  }

  /**
   * Fetch the plan model catalog (`GET /v1/models`) and persist it on the
   * account, preserving server order and dropping entries that fail the wire
   * schema. Provider eligibility codes update the persisted status; a 401
   * surfaces a PlanError without clearing the stored tokens.
   */
  async refreshModels(accountId: string): Promise<readonly CatalogModel[]> {
    this.assertOpen();
    const template = new Request(MODELS_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    const response = await this.sendPlanRequest(accountId, template);
    const result = await this.readBody(response, MAX_MODELS_BYTES);
    if (result.status < 200 || result.status >= 300) {
      throw new PlanError(
        'provider-error',
        result.status === 401
          ? 'stored credentials were rejected during model catalog refresh'
          : 'model catalog request was rejected',
        {
          status: result.status,
          providerCode: providerErrorCode(result.body),
          requestId: result.requestId,
        },
      );
    }
    const parsed = ModelsResponseSchema.safeParse(result.body);
    if (!parsed.success) {
      throw new PlanError('provider-error', 'model catalog response was malformed', {
        status: result.status,
        requestId: result.requestId,
      });
    }
    const models: CatalogModel[] = [];
    for (const entry of parsed.data.models) {
      const item = CatalogModelSchema.safeParse(entry);
      if (item.success) models.push(item.data);
    }
    await this.vault.transaction((state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) throw new PlanError('not-found', 'no such account');
      account.models = models;
      if (account.tokens !== undefined && hasPlanScopes(account.tokens.scopes)) {
        account.status = 'connected';
      }
    });
    await this.markChanged();
    return models;
  }

  /** Select the active account; bound requests to the previous one abort. */
  async select(accountId: string): Promise<void> {
    this.assertOpen();
    let previous: string | undefined;
    await this.vault.transaction((state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) throw new PlanError('not-found', 'no such account');
      previous = state.activeAccountId;
      state.activeAccountId = accountId;
    });
    if (previous !== undefined && previous !== accountId) {
      this.abortAccount(previous);
    }
    await this.markChanged();
  }

  /**
   * Log out one account: abort its bound requests, let any in-flight refresh
   * finish first (so it cannot resurrect tokens after the clear), best-effort
   * remote revocation, then clear tokens and models while keeping the
   * host/account-client mapping.
   */
  async logout(accountId: string): Promise<{ remoteRevoked: boolean }> {
    this.assertOpen();
    this.abortAccount(accountId);
    const pending = this.refreshing.get(accountId);
    if (pending) {
      await pending.catch(() => undefined);
    }
    const state = await this.vault.read();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) throw new PlanError('not-found', 'no such account');
    let remoteRevoked = false;
    if (account.tokens !== undefined) {
      remoteRevoked = await this.revokeRemote(account.clientId, account.tokens.refreshToken);
    }
    await this.vault.transaction((s) => {
      const acc = s.accounts.find((a) => a.id === accountId);
      if (acc) {
        acc.tokens = undefined;
        acc.models = [];
        acc.status = 'signed-out';
      }
    });
    await this.markChanged();
    return { remoteRevoked };
  }

  /**
   * Delete an account registration entirely: abort its bound requests, let an
   * in-flight refresh settle first, best-effort remote revocation when tokens
   * remain, then drop the row including its issued client_id. Pending sign-in
   * attempts aimed at the account are invalidated. Removing the active
   * account leaves the selection empty rather than silently picking another.
   */
  async remove(accountId: string): Promise<void> {
    this.assertOpen();
    this.abortAccount(accountId);
    const pending = this.refreshing.get(accountId);
    if (pending) {
      await pending.catch(() => undefined);
    }
    for (const [key, attempt] of this.pending) {
      if (attempt.accountId === accountId) this.pending.delete(key);
    }
    const state = await this.vault.read();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) throw new PlanError('not-found', 'no such account');
    if (account.tokens !== undefined) {
      await this.revokeRemote(account.clientId, account.tokens.refreshToken);
    }
    await this.vault.transaction((s) => {
      const index = s.accounts.findIndex((a) => a.id === accountId);
      if (index === -1) throw new PlanError('not-found', 'no such account');
      s.accounts.splice(index, 1);
      if (s.activeAccountId === accountId) delete s.activeAccountId;
    });
    await this.markChanged();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.pending.clear();
    this.managerAbort.abort();
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    await Promise.allSettled([...this.refreshing.values()]);
    await this.vault.close();
  }

  // ---- internals ----------------------------------------------------------------

  private async loadAttemptAccount(attempt: PendingAttempt): Promise<Account | undefined> {
    if (attempt.accountId === undefined) return undefined;
    const state = await this.vault.read();
    const account = state.accounts.find((a) => a.id === attempt.accountId);
    if (!account) throw new PlanError('not-found', 'no such account');
    return account;
  }

  /** Consume-once lookup with constant-time state comparison. */
  private consumeAttempt(stateParam: string): PendingAttempt | undefined {
    for (const [key, attempt] of this.pending) {
      if (equalSecret(key, stateParam)) {
        this.pending.delete(key);
        return attempt;
      }
    }
    return undefined;
  }

  private prunePending(): void {
    const cutoff = this.now() - this.authorizationTimeoutMs;
    for (const [key, attempt] of this.pending) {
      if (attempt.createdAt < cutoff) this.pending.delete(key);
    }
  }

  private signalFor(accountId: string): AbortSignal {
    let controller = this.controllers.get(accountId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.controllers.set(accountId, controller);
    }
    return controller.signal;
  }

  private abortAccount(accountId: string): void {
    this.controllers.get(accountId)?.abort();
    this.controllers.delete(accountId);
  }

  private opSignal(): AbortSignal {
    return AbortSignal.any([this.managerAbort.signal, AbortSignal.timeout(this.requestTimeoutMs)]);
  }

  private accountOpSignal(accountId: string): AbortSignal {
    return AbortSignal.any([this.signalFor(accountId), this.opSignal()]);
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new PlanError('aborted', 'request aborted');
  }

  /**
   * Bearer-token send shared by inference and catalog fetch. The request
   * signal is composed with the account generation so a switch, logout, or
   * close kills in-flight work. On a 401 the stored credential is
   * force-refreshed once and the still-unstarted request re-sent; a consumed
   * or locked body can never be replayed because every send clones the
   * pristine template. When the refresh fails the original 401 stands.
   */
  private async sendPlanRequest(accountId: string, template: Request): Promise<Response> {
    const signal = AbortSignal.any([template.signal, this.signalFor(accountId)]);
    const send = async (token: string): Promise<Response> => {
      this.throwIfAborted(signal);
      const headers = new Headers(template.headers);
      headers.set('authorization', `Bearer ${token}`);
      let res: Response;
      try {
        res = await this.fetchImpl(new Request(template.clone(), { headers }), {
          redirect: 'error',
          signal,
        });
      } catch (err) {
        void err;
        if (signal.aborted) throw new PlanError('aborted', 'request aborted');
        throw new PlanError('provider-unreachable', 'provider request failed');
      }
      return res;
    };
    const access = await this.access(accountId);
    let response = await send(access.token);
    if (response.status === 401) {
      this.throwIfAborted(signal);
      let rotated: { token: string } | undefined;
      try {
        rotated = await this.access(accountId, { force: true, failedToken: access.token });
      } catch (err) {
        void err; // a failed refresh leaves the original 401 as the answer
      }
      if (rotated !== undefined) {
        await response.body?.cancel();
        response = await send(rotated.token);
      }
    }
    await this.applyProviderErrorStatus(accountId, response);
    return response;
  }

  /**
   * Persist the account status implied by an error response's provider code.
   * Only the `status` field ever changes — never tokens, selection, or
   * billing. The body is read through a clone so the returned response stays
   * fully consumable.
   */
  private async applyProviderErrorStatus(accountId: string, response: Response): Promise<void> {
    if (response.status < 400) return;
    let body: unknown;
    try {
      const text = await response.clone().text();
      if (text.length > MAX_RESPONSE_BYTES) return;
      body = JSON.parse(text);
    } catch (err) {
      void err; // unreadable or non-JSON error bodies carry no status signal
      return;
    }
    const code = providerErrorCode(body);
    const status = code === undefined ? undefined : planStatusForProviderCode(code);
    if (status === undefined) return;
    let changed = false;
    await this.vault.transaction((state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (account !== undefined && account.status !== status) {
        account.status = status;
        changed = true;
      }
    });
    if (changed) await this.markChanged();
  }

  private async postForm(url: string, params: Record<string, string>, signal: AbortSignal): Promise<HttpResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(params).toString(),
        redirect: 'error',
        signal,
      });
    } catch (err) {
      void err;
      if (signal.aborted) throw new PlanError('aborted', 'request aborted');
      throw new PlanError('provider-unreachable', 'provider request failed');
    }
    return this.readBody(res);
  }

  private async getJson(url: string, signal: AbortSignal): Promise<HttpResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal,
      });
    } catch (err) {
      void err;
      if (signal.aborted) throw new PlanError('aborted', 'request aborted');
      throw new PlanError('provider-unreachable', 'provider request failed');
    }
    return this.readBody(res);
  }

  /** Never surface raw response bodies; only status, parsed JSON, request id. */
  private async readBody(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<HttpResult> {
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      void err;
      throw new PlanError('provider-unreachable', 'provider response could not be read', {
        status: res.status,
      });
    }
    if (text.length > maxBytes) {
      throw new PlanError('provider-error', 'provider response exceeded the size bound', {
        status: res.status,
      });
    }
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch (err) {
        void err;
        body = null;
      }
    }
    const requestId =
      res.headers.get('x-request-id') ?? res.headers.get('openai-request-id') ?? undefined;
    return { status: res.status, body, requestId };
  }

  /**
   * RS256-only ID-token verification: issuer, issued-client audience, required
   * sub/exp/iat, nonce for sign-in, nonempty subject, azp when multi-audience.
   */
  private async verifyIdToken(
    idToken: string,
    expected: { clientId: string; nonce?: string; subject?: string },
  ): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
      const result = await jwtVerify(idToken, this.jwks, {
        issuer: ISSUER,
        audience: expected.clientId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      payload = result.payload;
    } catch (err) {
      throw new PlanError('identity-mismatch', 'ID token verification failed', {
        cause: err instanceof Error ? err : undefined,
      });
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new PlanError('identity-mismatch', 'ID token has an empty subject');
    }
    if (
      Array.isArray(payload.aud) &&
      payload.aud.length > 1 &&
      payload.azp !== expected.clientId
    ) {
      throw new PlanError('identity-mismatch', 'ID token azp does not identify the client');
    }
    if (expected.nonce !== undefined && payload.nonce !== expected.nonce) {
      throw new PlanError('identity-mismatch', 'ID token nonce does not match the sign-in attempt');
    }
    if (expected.subject !== undefined && payload.sub !== expected.subject) {
      throw new PlanError('identity-mismatch', 'ID token subject does not match the account');
    }
    return payload;
  }

  /**
   * Refresh under the vault transaction so the cross-process lock covers
   * read/decide/network/replace as one unit; a second process re-reads the
   * post-rotation state instead of replaying the rotated refresh token.
   */
  private async performRefresh(
    accountId: string,
    options?: { force?: boolean; failedToken?: string },
  ): Promise<string> {
    const outcome = await this.vault.transaction(async (state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) throw new PlanError('not-found', 'no such account');
      const current = account.tokens;
      if (!current) {
        throw new PlanError('not-authorized', 'account has no tokens; sign in again');
      }
      const now = this.now();
      // Recheck inside the lock: another process may have just refreshed.
      if (options?.force !== true && current.expiresAt - REFRESH_WINDOW_MS > now) {
        return { kind: 'token' as const, token: current.accessToken };
      }
      // A forced caller holds a token it watched fail; when storage already
      // carries a different access token, a rotation happened while it waited
      // and the stored one is the answer — a second rotation is not needed.
      if (
        options?.force === true &&
        options.failedToken !== undefined &&
        options.failedToken !== current.accessToken
      ) {
        return { kind: 'token' as const, token: current.accessToken };
      }
      if (current.earliestRefreshAt !== undefined && now < current.earliestRefreshAt) {
        throw new PlanError('refresh-too-early', 'token refresh is not permitted yet', {
          retryAt: current.earliestRefreshAt,
        });
      }

      const response = await this.postForm(
        TOKEN_ENDPOINT,
        {
          grant_type: 'refresh_token',
          client_id: account.clientId,
          refresh_token: current.refreshToken,
          resource: RESOURCE,
        },
        this.accountOpSignal(accountId),
      );
      if (response.status < 200 || response.status >= 300) {
        const code = providerErrorCode(response.body);
        if (code !== undefined && TERMINAL_REFRESH_ERRORS.has(code)) {
          // Return rather than throw so the clearing mutation still commits.
          account.tokens = undefined;
          account.models = [];
          account.status = 'expired';
          return {
            kind: 'expired' as const,
            status: response.status,
            providerCode: code,
            requestId: response.requestId,
          };
        }
        throw new PlanError('provider-error', 'token refresh was rejected', {
          status: response.status,
          providerCode: code,
          requestId: response.requestId,
        });
      }

      const parsed = TokenResponseSchema.safeParse(response.body);
      if (!parsed.success) {
        throw new PlanError('provider-error', 'token refresh returned a malformed response', {
          status: response.status,
          requestId: response.requestId,
        });
      }
      const data = parsed.data;
      if (
        data.token_type === undefined ||
        data.token_type.toLowerCase() !== 'bearer' ||
        typeof data.expires_in !== 'number' ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0 ||
        data.access_token === undefined ||
        data.access_token === ''
      ) {
        throw new PlanError('provider-error', 'token refresh returned an unusable response', {
          status: response.status,
          requestId: response.requestId,
        });
      }
      if (data.client_id !== undefined && data.client_id !== account.clientId) {
        throw new PlanError('identity-mismatch', 'refresh client_id does not match the account');
      }
      // Verify any rotated id_token BEFORE mutating: a bad identity must never
      // overwrite the saved account. No nonce comparison on refresh.
      if (data.id_token !== undefined) {
        await this.verifyIdToken(data.id_token, {
          clientId: account.clientId,
          subject: account.subject,
        });
      }
      const scopes = data.scope !== undefined ? splitScopes(data.scope) : current.scopes;
      const tokens: TokenSet = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? current.refreshToken,
        idToken: data.id_token ?? current.idToken,
        scopes,
        expiresAt: now + data.expires_in * 1000,
      };
      const earliestRefreshAt = parseEarliestRefreshAt(data.earliest_refresh_at);
      if (earliestRefreshAt !== undefined) tokens.earliestRefreshAt = earliestRefreshAt;
      account.tokens = tokens;
      if (!hasPlanScopes(scopes)) {
        account.models = [];
        if (account.status === 'connected') account.status = 'plan-disabled';
      } else if (account.status === 'expired' || account.status === 'plan-disabled') {
        account.status = 'connected';
      }
      return { kind: 'token' as const, token: tokens.accessToken };
    });

    if (outcome.kind === 'expired') {
      throw new PlanError('session-expired', 'stored credentials were rejected; sign in again', {
        status: outcome.status,
        providerCode: outcome.providerCode,
        requestId: outcome.requestId,
      });
    }
    return outcome.token;
  }

  /**
   * Best-effort remote revocation. The endpoint is taken from discovery and
   * must be exactly https + auth.openai.com; redirects are refused. At most
   * two attempts, retrying only 5xx/network. Never throws: local logout
   * proceeds regardless and the result reports unconfirmed revocation.
   */
  private async revokeRemote(clientId: string, refreshToken: string): Promise<boolean> {
    let endpoint: string;
    try {
      const discovery = await this.getJson(DISCOVERY_URL, this.opSignal());
      const parsed = DiscoverySchema.safeParse(discovery.body);
      if (!parsed.success || typeof parsed.data.revocation_endpoint !== 'string') {
        return false;
      }
      endpoint = parsed.data.revocation_endpoint;
    } catch (err) {
      void err;
      return false;
    }
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch (err) {
      void err;
      return false;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'auth.openai.com') {
      return false;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await this.fetchImpl(url.toString(), {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: new URLSearchParams({
            token: refreshToken,
            token_type_hint: 'refresh_token',
            client_id: clientId,
          }).toString(),
          redirect: 'error',
          signal: this.opSignal(),
        });
        if (res.status === 200) return true;
        if (res.status >= 500 && attempt === 0) continue;
        return false;
      } catch (err) {
        void err;
        if (attempt === 0) continue;
        return false;
      }
    }
    return false;
  }

  private async markChanged(): Promise<void> {
    try {
      this.view = toStatusView(await this.vault.read());
    } catch (err) {
      void err; // view refresh is best-effort; the committed state is authoritative
    }
    this.onChange?.();
  }
}
