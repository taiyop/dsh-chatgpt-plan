import { describe, expect, it } from 'vitest';

import type {
  AssistantMessageEventStream,
  AuthContext,
  CredentialStore,
  Model,
  ProviderRequestOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import type { PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai';

import {
  DISPLAY_NAME,
  PROVIDER,
  catalogModels,
  createAdapter,
  planPayload,
} from '../src/adapter.ts';
import type { AdapterDeps, PlanAuthSource } from '../src/adapter.ts';
import { ISSUER } from '../src/oauth.ts';
import { PlanError } from '../src/types.ts';
import type { AccountView, CatalogModel } from '../src/types.ts';

const RETRY_POLICY: ResolvedRetryPolicy = {
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: [],
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
};

/** Captures the options handed to the real adapter constructor. */
class CaptureAdapter extends PiAiAdapter {
  static captured: PiAiAdapterOptions | undefined;
  constructor(options: PiAiAdapterOptions) {
    super(options);
    CaptureAdapter.captured = options;
  }
}

interface CapturedCall {
  model: unknown;
  options: ProviderRequestOptions | undefined;
}

/** Stand-in stream value; the delegation assertions never consume it. */
const FAKE_STREAM = {} as AssistantMessageEventStream;

function makeDeps(): {
  deps: AdapterDeps;
  streamCalls: CapturedCall[];
  simpleCalls: CapturedCall[];
} {
  const streamCalls: CapturedCall[] = [];
  const simpleCalls: CapturedCall[] = [];
  return {
    streamCalls,
    simpleCalls,
    deps: {
      PiAiAdapter: CaptureAdapter,
      responses: {
        stream: (model, _context, options) => {
          streamCalls.push({ model, options });
          return FAKE_STREAM;
        },
        streamSimple: (model, _context, options) => {
          simpleCalls.push({ model, options });
          return FAKE_STREAM;
        },
      },
      resolveImageAttachmentAccess: () => undefined,
      resolveRetryPolicy: () => RETRY_POLICY,
    },
  };
}

interface StubAuth extends PlanAuthSource {
  readonly signal: AbortController;
  readonly fetchInputs: unknown[];
  accessCalls: { accountId: string; force: boolean | undefined }[];
}

function stubAuth(account: AccountView | undefined, token = 'at-stub'): StubAuth {
  const signal = new AbortController();
  const fetchInputs: unknown[] = [];
  const accessCalls: { accountId: string; force: boolean | undefined }[] = [];
  return {
    signal,
    fetchInputs,
    accessCalls,
    activeAccount: () => account,
    accountSignal: () => signal.signal,
    access: async (accountId, options) => {
      accessCalls.push({ accountId, force: options?.force });
      return { token, signal: signal.signal };
    },
    fetchInference: async (_accountId, input, init) => {
      fetchInputs.push({ input, init });
      return new Response('{}', { status: 200 });
    },
  };
}

function accountView(overrides?: Partial<AccountView>): AccountView {
  return {
    id: 'acc-1',
    issuer: ISSUER,
    clientId: 'client-a',
    label: 'work',
    models: [],
    status: 'connected',
    hasTokens: true,
    planEnabled: true,
    ...overrides,
  };
}

const modelEntry: CatalogModel = {
  slug: 'gpt-x',
  display_name: 'GPT X',
  visibility: 'list',
  context_window: 200_000,
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
};

describe('planPayload', () => {
  it('forces store off and stream on without mutating the input', () => {
    const input = {
      input: [{ role: 'user', content: 'hi' }],
      store: true,
      stream: false,
      temperature: 0.5,
      max_output_tokens: 100,
      previous_response_id: 'r1',
      metadata: { a: 1 },
    };
    const out = planPayload(input) as Record<string, unknown>;
    expect(out.store).toBe(false);
    expect(out.stream).toBe(true);
    expect(out.temperature).toBeUndefined();
    expect(out.max_output_tokens).toBeUndefined();
    expect(out.previous_response_id).toBeUndefined();
    expect(out.metadata).toBeUndefined();
    // input object untouched
    expect(input.store).toBe(true);
    expect(input.stream).toBe(false);
    expect(input.temperature).toBe(0.5);
  });

  it('requires a complete input array', () => {
    expect(() => planPayload({})).toThrowError(PlanError);
    expect(() => planPayload({ input: 'x' })).toThrowError(/complete input array/);
    expect(() => planPayload('nope')).toThrowError(/payload object/);
    expect(() => planPayload(null)).toThrowError(PlanError);
  });

  it('rewrites system items to developer and leaves others untouched', () => {
    const out = planPayload({
      input: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant' },
        'raw-item',
      ],
    }) as { input: { role?: string }[] };
    expect(out.input.map((i) => (typeof i === 'object' ? i.role : i))).toEqual([
      'developer',
      'user',
      'assistant',
      'raw-item',
    ]);
  });

  it('groups function and custom tools under the dsh namespace', () => {
    const fn = { type: 'function', name: 'run' };
    const custom = { type: 'custom', name: 'apply' };
    const kept = { type: 'namespace', name: 'ext', tools: [fn] };
    const out = planPayload({ input: [], tools: [fn, custom, kept] }) as {
      tools: { type: string; name?: string; tools?: unknown[] }[];
    };
    expect(out.tools).toHaveLength(2);
    expect(out.tools[0]).toBe(kept);
    const ns = out.tools[1]!;
    expect(ns.type).toBe('namespace');
    expect(ns.name).toBe('dsh');
    expect(ns.tools).toEqual([fn, custom]);
  });

  it('rejects unsupported tool types and polluted namespaces', () => {
    expect(() =>
      planPayload({ input: [], tools: [{ type: 'web_search' }] }),
    ).toThrowError(/do not support tool type web_search|tool type web_search/);
    expect(() =>
      planPayload({
        input: [],
        tools: [{ type: 'namespace', tools: [{ type: 'web_search' }] }],
      }),
    ).toThrowError(PlanError);
  });
});

describe('catalogModels', () => {
  it('keeps only visibility=list entries and maps capabilities', () => {
    const entries: CatalogModel[] = [
      modelEntry,
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' },
      {
        slug: 'vision',
        display_name: 'Vision',
        visibility: 'list',
        input_modalities: ['text', 'image'],
      },
      {
        slug: 'badctx',
        display_name: 'Bad Ctx',
        visibility: 'list',
        context_window: -5,
      },
    ];
    const models = catalogModels(entries);
    expect(models.map((m) => m.id)).toEqual(['gpt-x', 'vision', 'badctx']);
    const first = models[0]!;
    expect(first.provider).toBe(PROVIDER);
    expect(first.api).toBe('openai-responses');
    expect(first.baseUrl).toBe('https://api.openai.com/v1');
    expect(first.contextWindow).toBe(200_000);
    expect(first.maxTokens).toBe(32_000);
    expect(first.input).toEqual(['text']);
    expect(first.reasoning).toBe(true);
    expect(first.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: null,
    });
    expect(first.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(first.compat).toMatchObject({
      supportsDeveloperRole: true,
      supportsMaxOutputTokens: false,
      supportsStrictMode: true,
    });
    expect(models[1]!.input).toEqual(['text', 'image']);
    expect(models[1]!.reasoning).toBe(false);
    expect(models[1]!.contextWindow).toBe(128_000);
    expect(models[2]!.contextWindow).toBe(128_000);
  });

  it('falls back to the slug when display_name is empty', () => {
    const models = catalogModels([
      { slug: 'gpt-y', display_name: '', visibility: 'list' },
    ]);
    expect(models[0]!.name).toBe('gpt-y');
  });
});

describe('createAdapter', () => {
  function profileOf(): import('@deepseek-ai/dsh-llm-pi-ai').ResolvedPiAiProviderProfile {
    const profiles = CaptureAdapter.captured!.profiles();
    const profile = profiles.get(PROVIDER);
    if (profile === undefined) throw new Error('profile missing');
    return profile;
  }

  it('registers one profile named by provider/display constants', async () => {
    const { deps } = makeDeps();
    const auth = stubAuth(accountView());
    createAdapter(auth, deps);
    const profile = profileOf();
    expect(profile.provider).toBe(PROVIDER);
    expect(profile.displayName).toBe(DISPLAY_NAME);
    expect(profile.transport).toBe('sse');
    expect(profile.streamIdleTimeoutMs).toBe(300_000);
    expect(profile.maxRequestImageBytes).toBe(20_971_520);
    expect(profile.requestImagePixelBudget).toBe(4_194_304);
    expect(profile.requestImageMaxBytes).toBe(1_048_576);
    expect(profile.retryPolicy).toBe(RETRY_POLICY);
    expect(await CaptureAdapter.captured!.resolveApiKey(PROVIDER, profile)).toBeUndefined();
  });

  it('exposes catalog models and a vault-backed auth resolver when plan-enabled', async () => {
    const { deps } = makeDeps();
    const auth = stubAuth(accountView({ models: [modelEntry] }));
    createAdapter(auth, deps);
    const { piProvider } = profileOf();
    expect(piProvider!.id).toBe(PROVIDER);
    expect(piProvider!.name).toBe(DISPLAY_NAME);
    expect(piProvider!.getModels().map((m) => m.id)).toEqual(['gpt-x']);
    const result = await piProvider!.auth.apiKey!.resolve({
      ctx: {} as AuthContext,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({
      auth: { apiKey: 'at-stub' },
      source: 'DSH independent ChatGPT authorization',
    });
    expect(auth.accessCalls).toEqual([{ accountId: 'acc-1', force: undefined }]);
  });

  it('exposes zero models and an AUTH-failing resolver when signed out', async () => {
    const { deps } = makeDeps();
    const auth = stubAuth(undefined);
    createAdapter(auth, deps);
    const { piProvider } = profileOf();
    expect(piProvider!.getModels()).toEqual([]);
    await expect(
      piProvider!.auth.apiKey!.resolve({
        ctx: {} as AuthContext,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'AUTH' });
    await expect(
      piProvider!.auth.apiKey!.resolve({
        ctx: {} as AuthContext,
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(LlmError);
  });

  it('exposes zero models when the account is not plan-enabled', async () => {
    const { deps } = makeDeps();
    const auth = stubAuth(accountView({ planEnabled: false, status: 'plan-disabled' }));
    createAdapter(auth, deps);
    const { piProvider } = profileOf();
    expect(piProvider!.getModels()).toEqual([]);
    await expect(
      piProvider!.auth.apiKey!.resolve({
        ctx: {} as AuthContext,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'AUTH' });
  });

  it('rebuilds the profile when the account view changes', () => {
    const { deps } = makeDeps();
    let view: AccountView | undefined = accountView({ models: [modelEntry] });
    const signal = new AbortController();
    const auth: PlanAuthSource = {
      activeAccount: () => view,
      accountSignal: () => signal.signal,
      access: async () => ({ token: 't', signal: signal.signal }),
      fetchInference: async () => new Response('{}'),
    };
    createAdapter(auth, deps);
    const first = profileOf();
    expect(first.piProvider!.getModels()).toHaveLength(1);
    view = accountView({ status: 'quota-limited' });
    const second = profileOf();
    expect(second).not.toBe(first);
    // unchanged view memoizes: same snapshot identity
    expect(profileOf()).toBe(second);
    view = undefined;
    expect(profileOf().piProvider!.getModels()).toEqual([]);
  });

  it('routes stream calls through fetchInference with planPayload and a composed signal', async () => {
    const { deps, streamCalls, simpleCalls } = makeDeps();
    const auth = stubAuth(accountView());
    createAdapter(auth, deps);
    const { piProvider } = profileOf();
    const model = { id: 'gpt-x' } as Model<'openai-responses'>;
    // TranscriptContext is branded; pi-ai normalizes it before dispatch, so a
    // value constructed here is only a carrier for the delegation assertion.
    const context = {} as TranscriptContext;
    const callerSignal = new AbortController();
    piProvider!.stream(model, context, { signal: callerSignal.signal });
    piProvider!.streamSimple(model, context, {});
    for (const call of [...streamCalls, ...simpleCalls]) {
      expect(call.options?.onPayload).toBe(planPayload);
      expect(call.options?.fetch).toBeTypeOf('function');
      expect(call.options?.signal?.aborted).toBe(false);
    }
    // account-level abort reaches the composed options signal
    auth.signal.abort();
    expect(streamCalls[0]!.options!.signal!.aborted).toBe(true);
    expect(simpleCalls[0]!.options!.signal!.aborted).toBe(true);
    // the injected fetch defers to auth.fetchInference with the account id
    await streamCalls[0]!.options!.fetch!('https://api.openai.com/v1/responses', {
      method: 'POST',
    });
    expect(auth.fetchInputs).toHaveLength(1);
    expect((auth.fetchInputs[0] as { input: unknown }).input).toBe(
      'https://api.openai.com/v1/responses',
    );
  });

  it('injects an inert credential store and empty auth context', async () => {
    const { deps } = makeDeps();
    createAdapter(stubAuth(accountView()), deps);
    const auth = CaptureAdapter.captured!.auth;
    const credentials: CredentialStore = auth.credentials;
    const ctx: AuthContext = auth.authContext;
    expect(await credentials.read('x')).toBeUndefined();
    expect(await credentials.list()).toEqual([]);
    await expect(credentials.modify('x', async () => undefined)).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
    await expect(credentials.delete('x')).resolves.toBeUndefined();
    expect(await ctx.env('ANY')).toBeUndefined();
    expect(await ctx.fileExists('/tmp/x')).toBe(false);
  });

  it('resolves attachments and maps image host paths through ctx services', () => {
    const { deps } = makeDeps();
    const attachments = { store: true };
    const fs = { processPathFromHostPath: (hostPath: string) => `/sandbox${hostPath}` };
    const calls: { attachments: unknown; ref: unknown; mapped: (string | undefined)[] } = {
      attachments: undefined,
      ref: undefined,
      mapped: [],
    };
    deps.resolveImageAttachmentAccess = (store, mapHostPath, ref) => {
      calls.attachments = store;
      calls.ref = ref;
      calls.mapped.push(mapHostPath('/host/a.png'), mapHostPath('/host/b.png'));
      return { readonlyPath: '/sandbox/host/a.png' };
    };
    const ctx = {
      get: (name: string) =>
        name === 'attachments'
          ? attachments
          : name === 'fs'
            ? fs
            : undefined,
    };
    createAdapter(stubAuth(accountView()), deps, ctx as never);
    const captured = CaptureAdapter.captured!;
    expect(captured.resolveAttachments!()).toBe(attachments);
    const ref = { attachmentId: 'att-1' };
    const access = captured.resolveImageAccess!(attachments as never, ref as never);
    expect(access).toEqual({ readonlyPath: '/sandbox/host/a.png' });
    expect(calls.attachments).toBe(attachments);
    expect(calls.ref).toBe(ref);
    expect(calls.mapped).toEqual(['/sandbox/host/a.png', '/sandbox/host/b.png']);
  });

  it('leaves the image seams inert when ctx or its services are absent', () => {
    const { deps } = makeDeps();
    let asked = false;
    deps.resolveImageAttachmentAccess = (store, mapHostPath, ref) => {
      asked = true;
      return { readonlyPath: String(mapHostPath('/host/x.png')) };
    };
    createAdapter(stubAuth(accountView()), deps);
    const noCtx = CaptureAdapter.captured!;
    expect(noCtx.resolveAttachments!()).toBeUndefined();
    // mapHostPath must yield undefined without an fs service, not throw.
    const access = noCtx.resolveImageAccess!({} as never, {} as never);
    expect(asked).toBe(true);
    expect(access).toEqual({ readonlyPath: 'undefined' });

    const emptyCtx = { get: () => undefined };
    createAdapter(stubAuth(accountView()), deps, emptyCtx as never);
    expect(CaptureAdapter.captured!.resolveAttachments!()).toBeUndefined();
    expect(CaptureAdapter.captured!.resolveImageAccess!({} as never, {} as never)).toEqual({
      readonlyPath: 'undefined',
    });
  });
});
