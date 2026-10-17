import { createHash } from 'node:crypto';

import { z } from 'zod';

/**
 * Wire-validated catalog model entry. Unknown wire fields are tolerated so the
 * catalog can grow without breaking older readers.
 */
export const CatalogModelSchema = z.looseObject({
  slug: z.string().min(1),
  display_name: z.string(),
  visibility: z.string(),
  context_window: z.number().int().positive().optional(),
  input_modalities: z.array(z.string()).optional(),
  supported_reasoning_levels: z
    .array(z.looseObject({ effort: z.string() }))
    .optional(),
  default_reasoning_level: z.string().optional(),
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

/** Persisted OAuth token material. Never serialised into views or logs. */
export const TokenSetSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  idToken: z.string().min(1),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
  earliestRefreshAt: z.number().optional(),
});
export type TokenSet = z.infer<typeof TokenSetSchema>;

export const AccountStatusSchema = z.enum([
  'connected',
  'signed-out',
  'expired',
  'plan-disabled',
  'quota-limited',
  'ineligible',
]);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

/** Plan-capable sessions require BOTH scopes; anything less is plan-disabled. */
export const REQUIRED_PLAN_SCOPES = ['resource.invoke', 'chatgpt.tokens.use.direct'] as const;

export function hasPlanScopes(scopes: readonly string[]): boolean {
  return REQUIRED_PLAN_SCOPES.every((s) => scopes.includes(s));
}

/** Per-plugin network mode persisted in the vault state. Not secret material. */
export const NetworkConfigSchema = z.object({
  mode: z.enum(['system', 'direct', 'proxy']),
  proxyUrl: z.string().optional(),
});
export type NetworkConfig = z.infer<typeof NetworkConfigSchema>;

export const AccountSchema = z.object({
  /** Opaque deterministic id: hash of issuer/clientId/subject. Never email. */
  id: z.string().min(1),
  issuer: z.string().min(1),
  /** OIDC `sub` claim; backend-only, never surfaced in views. */
  subject: z.string().min(1),
  clientId: z.string().min(1),
  label: z.string(),
  email: z.string().optional(),
  tokens: TokenSetSchema.optional(),
  models: z.array(CatalogModelSchema),
  status: AccountStatusSchema,
  welcomed: z.boolean().optional(),
});
export type Account = z.infer<typeof AccountSchema>;

export const StateSchema = z.object({
  version: z.literal(1),
  /** `urn:uuid:` + UUIDv4, generated and persisted before any OAuth use. */
  hostId: z.string().min(1),
  activeAccountId: z.string().optional(),
  accounts: z.array(AccountSchema),
  /** Plugin network configuration; lives in vault state (one lock, atomic). */
  network: NetworkConfigSchema.optional(),
});
export type State = z.infer<typeof StateSchema>;

/**
 * Deterministic opaque account id derived from issuer + client_id + sub.
 * Deliberately not the email address so views carry no unnecessary PII.
 */
export function deriveAccountId(issuer: string, clientId: string, subject: string): string {
  return createHash('sha256')
    .update(issuer, 'utf8')
    .update('\0')
    .update(clientId, 'utf8')
    .update('\0')
    .update(subject, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/** Account projection that is safe to surface: no tokens, no subject, no scopes. */
export interface AccountView {
  readonly id: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly label: string;
  readonly email?: string;
  readonly models: readonly CatalogModel[];
  readonly status: AccountStatus;
  readonly welcomed?: boolean;
  readonly hasTokens: boolean;
  /** True when stored tokens carry every plan scope; scopes are never exposed. */
  readonly planEnabled: boolean;
}

export function toAccountView(account: Account): AccountView {
  const view: AccountView = {
    id: account.id,
    issuer: account.issuer,
    clientId: account.clientId,
    label: account.label,
    models: account.models.slice(),
    status: account.status,
    hasTokens: account.tokens !== undefined,
    planEnabled: account.tokens !== undefined && hasPlanScopes(account.tokens.scopes),
  };
  if (account.email !== undefined) {
    (view as { email?: string }).email = account.email;
  }
  if (account.welcomed !== undefined) {
    (view as { welcomed?: boolean }).welcomed = account.welcomed;
  }
  return view;
}

/** Whole-state projection that is safe to surface: no tokens, no subjects. */
export interface StatusView {
  readonly version: 1;
  readonly hostId: string;
  readonly activeAccountId?: string;
  readonly accounts: readonly AccountView[];
}

export function toStatusView(state: State): StatusView {
  const view: StatusView = {
    version: state.version,
    hostId: state.hostId,
    accounts: state.accounts.map(toAccountView),
  };
  if (state.activeAccountId !== undefined) {
    (view as { activeAccountId?: string }).activeAccountId = state.activeAccountId;
  }
  return view;
}

export type PlanErrorCode =
  | 'aborted'
  | 'callback-invalid'
  | 'closed'
  | 'identity-mismatch'
  | 'misconfigured'
  | 'not-authorized'
  | 'not-found'
  | 'provider-error'
  | 'provider-unreachable'
  | 'refresh-too-early'
  | 'session-expired'
  | 'sign-in-error'
  | 'storage';

/** Bounded charset for provider error codes / request ids copied into errors. */
const SAFE_FIELD = /^[\w.:-]{1,128}$/;

export interface PlanErrorOptions {
  /** Provider HTTP status, when the failure came from an HTTP response. */
  status?: number;
  /** Sanitised provider error code (e.g. OAuth `error` value). */
  providerCode?: string;
  /** Provider request id header, when present. */
  requestId?: string;
  /** Earliest time a retried action is allowed (epoch ms). */
  retryAt?: number;
  /**
   * Local failure cause only. Callers MUST NOT pass provider response bodies
   * or errors that may embed credentials, callback URLs, or tokens.
   */
  cause?: unknown;
}

/**
 * Stable, typed failure. The summary and structured fields are safe to show
 * to users; provider raw bodies and credential-bearing causes never enter a
 * PlanError by contract.
 */
export class PlanError extends Error {
  readonly code: PlanErrorCode;
  readonly status?: number;
  readonly providerCode?: string;
  readonly requestId?: string;
  readonly retryAt?: number;

  constructor(code: PlanErrorCode, summary: string, options: PlanErrorOptions = {}) {
    super(summary);
    this.name = 'PlanError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.providerCode !== undefined && SAFE_FIELD.test(options.providerCode)) {
      this.providerCode = options.providerCode;
    }
    if (options.requestId !== undefined && SAFE_FIELD.test(options.requestId)) {
      this.requestId = options.requestId;
    }
    if (options.retryAt !== undefined) this.retryAt = options.retryAt;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_FIELD.test(value) ? value : undefined;
}

/**
 * Extract a sanitised providerCode from a provider error payload. Accepts the
 * OAuth `{error: "code"}` shape, the HTTP `{error: {code, ...}}` shape, and
 * `{detail: "code"}` / `{detail: {code}}` used by the plan endpoints.
 */
export function providerErrorCode(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  if ('error' in body) {
    const value = (body as { error: unknown }).error;
    const direct = safeCode(value);
    if (direct !== undefined) return direct;
    if (value !== null && typeof value === 'object' && 'code' in value) {
      const nested = safeCode((value as { code: unknown }).code);
      if (nested !== undefined) return nested;
    }
  }
  if ('detail' in body) {
    const value = (body as { detail: unknown }).detail;
    const direct = safeCode(value);
    if (direct !== undefined) return direct;
    if (value !== null && typeof value === 'object' && 'code' in value) {
      return safeCode((value as { code: unknown }).code);
    }
  }
  return undefined;
}
