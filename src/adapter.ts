import type {
  AssistantMessageEventStream,
  Credential,
  CredentialInfo,
  CredentialStore,
  Model,
  ModelThinkingLevel,
  OpenAIResponsesCompat,
  Provider,
  ProviderRequestOptions,
  SimpleStreamOptions,
  ThinkingLevelMap,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import type { OpenAIResponsesOptions } from '@earendil-works/pi-ai/api/openai-responses';
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { LlmError } from '@deepseek-ai/dsh-llm';
import type {
  ImageAttachmentAccess,
  ResolvedRetryPolicy,
  RetryPolicyConfig,
} from '@deepseek-ai/dsh-llm';
import type {
  PiAiAdapter,
  PiAiAdapterOptions,
  ResolvedPiAiProviderProfile,
} from '@deepseek-ai/dsh-llm-pi-ai';

import { RESOURCE } from './oauth.ts';
import { PlanError } from './types.ts';
import type { AccountView, CatalogModel } from './types.ts';

/**
 * The auth surface this adapter consumes; {@link AuthManager} satisfies it.
 * Declared as a separate interface so the route's real dependency surface —
 * and nothing more — is visible at the boundary.
 */
export interface PlanAuthSource {
  /** Cached projection of the active account, or undefined when signed out. */
  activeAccount(): AccountView | undefined;
  /** Generation signal that aborts everything bound to the account. */
  accountSignal(accountId: string): AbortSignal;
  /** A usable bearer token, refreshing under the vault lock as needed. */
  access(
    accountId: string,
    options?: { force?: boolean; failedToken?: string },
  ): Promise<{ token: string; signal: AbortSignal }>;
  /** Plan-route fetch: allowlist, bearer injection, single 401 rotation. */
  fetchInference(
    accountId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response>;
}

/** Harness provider route key for the ChatGPT plan sign-in. */
export const PROVIDER = 'chatgpt-plan';
/** Display name on selectors and auth status surfaces. */
export const DISPLAY_NAME = 'ChatGPT Plan (Sign in with ChatGPT)';

/** pi-ai thinking levels in order; 'off' means reasoning unsupported/omitted. */
const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ModelThinkingLevel[];

/** Request fields the direct plan route does not accept; dropped, never sent. */
const UNSUPPORTED_REQUEST_KEYS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'prompt_cache_options',
  'service_tier',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id',
] as const;

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 32_000;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toolTypeOf(value: unknown): unknown {
  return recordOf(value)?.type;
}

/**
 * Enforce the documented direct-plan request contract on a payload pi-ai has
 * already assembled: store off, stream on, unsupported keys dropped, a full
 * `input` array required, `system` items rewritten to `developer` (explicit
 * system items are rejected by the route), and `function`/`custom` tools
 * grouped under one `dsh` namespace while already-grouped namespaces pass
 * through. Any other tool type fails the request rather than being sent.
 */
export function planPayload(input: unknown): unknown {
  const source = recordOf(input);
  if (source === undefined) {
    throw new PlanError('misconfigured', 'plan requests must carry a payload object');
  }
  const out: Record<string, unknown> = { ...source, store: false, stream: true };
  for (const key of UNSUPPORTED_REQUEST_KEYS) delete out[key];
  if (!Array.isArray(out.input)) {
    throw new PlanError('misconfigured', 'plan requests must carry a complete input array');
  }
  out.input = out.input.map((item: unknown) => {
    const record = recordOf(item);
    return record !== undefined && record.role === 'system'
      ? { ...record, role: 'developer' }
      : item;
  });
  const tools = out.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    const local: unknown[] = [];
    const rest: unknown[] = [];
    for (const tool of tools) {
      const type = toolTypeOf(tool);
      if (type === 'function' || type === 'custom') {
        local.push(tool);
      } else if (type === 'namespace') {
        const inner = recordOf(tool)?.tools;
        const innerOk =
          Array.isArray(inner) &&
          inner.every((member) => {
            const memberType = toolTypeOf(member);
            return memberType === 'function' || memberType === 'custom';
          });
        if (!innerOk) {
          throw new PlanError(
            'misconfigured',
            'plan tool namespaces may contain only function/custom tools',
          );
        }
        rest.push(tool);
      } else {
        throw new PlanError(
          'misconfigured',
          `plan requests do not support tool type ${String(type)}`,
        );
      }
    }
    out.tools = [
      ...rest,
      ...(local.length > 0
        ? [
            {
              type: 'namespace',
              name: 'dsh',
              description: 'Local DeepSeek Harness tools',
              tools: local,
            },
          ]
        : []),
    ];
  }
  return out;
}

/**
 * Project wire catalog entries into pi-ai model descriptors. Only
 * `visibility: 'list'` entries are offered; capacities default conservatively
 * and every model is zero-cost because plan usage is not billed per token.
 */
export function catalogModels(entries: readonly CatalogModel[]): Model<'openai-responses'>[] {
  const models: Model<'openai-responses'>[] = [];
  for (const entry of entries) {
    if (entry.visibility !== 'list') continue;
    const levels = new Set(
      (entry.supported_reasoning_levels ?? []).map((level) => level.effort),
    );
    const thinkingLevelMap: ThinkingLevelMap = {};
    for (const level of THINKING_LEVELS) {
      thinkingLevelMap[level] = levels.has(level) ? level : null;
    }
    // supportsStrictMode lets pi-ai emit its default `strict: false`;
    // omitting it would make Responses normalize optional tool parameters
    // into required ones. supportsMaxOutputTokens stays false because the
    // route rejects the parameter outright.
    const compat: OpenAIResponsesCompat = {
      supportsDeveloperRole: true,
      supportsMaxOutputTokens: false,
      supportsLongCacheRetention: false,
      supportsStrictMode: true,
      supportsToolSearch: false,
      supportsAdditionalTools: false,
    };
    models.push({
      id: entry.slug,
      name: entry.display_name || entry.slug,
      provider: PROVIDER,
      api: 'openai-responses',
      baseUrl: RESOURCE,
      contextWindow:
        entry.context_window !== undefined &&
        Number.isSafeInteger(entry.context_window) &&
        entry.context_window > 0
          ? entry.context_window
          : DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      input: entry.input_modalities?.includes('image') ? ['text', 'image'] : ['text'],
      reasoning: levels.size > 0,
      thinkingLevelMap,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat,
    });
  }
  return models;
}

/** The pi-ai OpenAI-Responses API module surface this adapter delegates to. */
export interface ResponsesApi {
  stream(
    model: Model<'openai-responses'>,
    context: TranscriptContext,
    options?: OpenAIResponsesOptions,
  ): AssistantMessageEventStream;
  streamSimple(
    model: Model<'openai-responses'>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}

/** Construction-time injectables: the harness adapter class plus seam helpers. */
export interface AdapterDeps {
  /** The real PiAiAdapter class; tests inject a subclass to capture options. */
  PiAiAdapter: new (options: PiAiAdapterOptions) => PiAiAdapter;
  responses: ResponsesApi;
  resolveImageAttachmentAccess: (
    attachments: AttachmentStore,
    mapHostPath: (hostPath: string) => string | undefined,
    ref: ImageAttachmentRef,
  ) => ImageAttachmentAccess | undefined;
  resolveRetryPolicy: (
    config: RetryPolicyConfig | undefined,
    path: string,
  ) => ResolvedRetryPolicy;
}

/**
 * Cordis context surface this adapter reads (attachment and filesystem
 * services by name). Any host `Context` satisfies it; tests may pass a stub.
 */
export interface AdapterContext {
  get(name: 'attachments'): AttachmentStore | undefined;
  get(name: 'fs'):
    | { processPathFromHostPath(hostPath: string): string | undefined }
    | undefined;
  get(name: string): unknown;
}

/**
 * pi-ai auth injection for this route: the vault already owns all durable
 * credential material, so the collection's store is deliberately inert — pi-ai
 * writes through `modify`, which fails loud instead of silently splitting
 * credential ownership.
 */
function inertAuth(): PiAiAdapterOptions['auth'] {
  const credentials: CredentialStore = {
    read: async (): Promise<Credential | undefined> => undefined,
    list: async (): Promise<readonly CredentialInfo[]> => [],
    modify: async (): Promise<Credential | undefined> => {
      throw new LlmError(
        'this route does not store pi-ai credentials',
        'UNSUPPORTED_OPERATION',
      );
    },
    delete: async (): Promise<void> => undefined,
  };
  return {
    credentials,
    authContext: {
      env: async (): Promise<string | undefined> => undefined,
      fileExists: async (): Promise<boolean> => false,
    },
  };
}

function baseProfile(retryPolicy: ResolvedRetryPolicy): ResolvedPiAiProviderProfile {
  return {
    provider: PROVIDER,
    displayName: DISPLAY_NAME,
    transport: 'sse',
    streamIdleTimeoutMs: 300_000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    requestImagePixelBudget: 2048 * 2048,
    requestImageMaxBytes: 1024 * 1024,
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    retryPolicy,
  };
}

/**
 * Signed-in, plan-enabled profile: every request rides auth.fetchInference so
 * the route's URL allowlist, bearer injection, single 401 rotation, and
 * account-generation abort all apply, with planPayload enforcing the contract.
 */
function enabledProfile(
  auth: PlanAuthSource,
  accountId: string,
  models: readonly Model<'openai-responses'>[],
  retryPolicy: ResolvedRetryPolicy,
  responses: ResponsesApi,
): ResolvedPiAiProviderProfile {
  const accountSignal = auth.accountSignal(accountId);
  const optionsFor = <T extends ProviderRequestOptions | undefined>(options: T): T =>
    ({
      ...options,
      signal:
        options?.signal !== undefined
          ? AbortSignal.any([options.signal, accountSignal])
          : accountSignal,
      onPayload: planPayload,
      fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        auth.fetchInference(accountId, input, init),
    }) as T;
  const piProvider: Provider<'openai-responses'> = {
    id: PROVIDER,
    name: DISPLAY_NAME,
    getModels: () => models,
    auth: {
      apiKey: {
        name: 'Sign in with ChatGPT',
        resolve: async () => ({
          auth: { apiKey: (await auth.access(accountId)).token },
          source: 'DSH independent ChatGPT authorization',
        }),
      },
    },
    stream: (model, context, options) =>
      responses.stream(model, context, optionsFor(options)),
    streamSimple: (model, context, options) =>
      responses.streamSimple(model, context, optionsFor(options)),
  };
  return { ...baseProfile(retryPolicy), piProvider };
}

/**
 * Signed-out / plan-disabled placeholder: the route stays registered with an
 * empty catalog, and auth resolution explains the fix instead of silently
 * offering nothing.
 */
function disabledProfile(
  retryPolicy: ResolvedRetryPolicy,
  responses: ResponsesApi,
): ResolvedPiAiProviderProfile {
  const deny = async (): Promise<never> => {
    throw new LlmError(
      'sign in with ChatGPT and authorize plan usage to use this provider',
      'AUTH',
    );
  };
  const piProvider: Provider<'openai-responses'> = {
    id: PROVIDER,
    name: DISPLAY_NAME,
    getModels: () => [],
    auth: { apiKey: { name: 'Sign in with ChatGPT', resolve: deny } },
    stream: (model, context, options) =>
      responses.stream(model, context, options),
    streamSimple: (model, context, options) =>
      responses.streamSimple(model, context, options),
  };
  return { ...baseProfile(retryPolicy), piProvider };
}

/**
 * Build the harness LLM adapter for the ChatGPT plan route. The profiles
 * callback memoizes on the cached account view; any status/model/label change
 * produces a fresh immutable profile map for the next operation.
 */
export function createAdapter(
  auth: PlanAuthSource,
  deps: AdapterDeps,
  ctx?: AdapterContext,
): PiAiAdapter {
  const retryPolicy = deps.resolveRetryPolicy(
    { mode: 'normal', maxRetries: 2 },
    `${PROVIDER}.retryPolicy`,
  );
  let fingerprint: string | undefined;
  let profiles: Map<string, ResolvedPiAiProviderProfile> | undefined;
  const getProfiles = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => {
    const account = auth.activeAccount();
    const stamp = JSON.stringify(account ?? null);
    if (profiles !== undefined && fingerprint === stamp) return profiles;
    const profile =
      account !== undefined && account.planEnabled
        ? enabledProfile(auth, account.id, catalogModels(account.models), retryPolicy, deps.responses)
        : disabledProfile(retryPolicy, deps.responses);
    profiles = new Map([[PROVIDER, profile]]);
    fingerprint = stamp;
    return profiles;
  };
  return new deps.PiAiAdapter({
    profiles: getProfiles,
    // Token material is never a per-request apiKey override: the provider's
    // own apiKey auth resolves it from the vault through auth.access().
    resolveApiKey: async () => undefined,
    auth: inertAuth(),
    resolveAttachments: () => ctx?.get('attachments'),
    resolveImageAccess: (attachments, ref) =>
      deps.resolveImageAttachmentAccess(
        attachments,
        (hostPath) => ctx?.get('fs')?.processPathFromHostPath(hostPath),
        ref,
      ),
  });
}
