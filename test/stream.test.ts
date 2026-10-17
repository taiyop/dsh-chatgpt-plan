/**
 * Stream-level integration: the real `PiAiAdapter` (built by `createAdapter`)
 * drives pi-ai's real `openai-responses` implementation, whose OpenAI client
 * calls `auth.fetchInference` — the real `AuthManager` bearer/401 path — and
 * the injected fetch forwards to a local SSE server. Only the provider edge
 * is doubled: everything between `adapter.stream()` and the wire is shipped
 * code, including `planPayload`.
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import * as responses from '@earendil-works/pi-ai/api/openai-responses';
import { afterEach, describe, expect, it } from 'vitest';

import { createAdapter, PROVIDER } from '../src/adapter.ts';
import {
  AuthManager,
  DISCOVERY_URL,
  ISSUER,
  MODELS_URL,
  RESPONSES_URL,
  SCOPES,
  TOKEN_ENDPOINT,
} from '../src/oauth.ts';
import { openVault } from '../src/storage.ts';
import type { Vault } from '../src/storage.ts';
import { REQUIRED_PLAN_SCOPES } from '../src/types.ts';
import type { Account, CatalogModel } from '../src/types.ts';
import { tempRoot } from './helpers.ts';

const FULL_SCOPES = SCOPES.join(' ');

/** One scripted response in the local SSE server's queue. */
interface Step {
  /** Non-200: respond with this status and an optional JSON body. */
  status?: number;
  body?: unknown;
  /** SSE payloads, each sent as one `data:` frame. */
  events?: unknown[];
  /**
   * `done` appends `[DONE]` and ends; `close` ends mid-stream (truncation);
   * `hold` keeps the connection open until the client goes away.
   */
  end?: 'done' | 'close' | 'hold';
}

interface SeenRequest {
  authorization: string | null;
  body: string;
}

interface SseServer {
  url: string;
  requests: SeenRequest[];
  close(): Promise<void>;
}

async function sseServer(script: Step[]): Promise<SseServer> {
  const requests: SeenRequest[] = [];
  const queue = [...script];
  const server: Server = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        authorization: req.headers.authorization ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const step = queue.shift() ?? { status: 500, body: { error: 'unscripted request' } };
      const status = step.status ?? 200;
      if (step.events === undefined) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(step.body ?? { error: 'failure' }));
        return;
      }
      res.writeHead(status, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      for (const event of step.events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      if (step.end === 'hold') {
        req.on('close', () => res.end());
        res.on('close', () => res.end());
        return;
      }
      if (step.end === 'close') {
        // A clean FIN without a terminal event is a truncated stream.
        res.end();
        return;
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

const TEXT_ITEM = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'Hello world', annotations: [] }],
};

/** A minimal complete openai-responses SSE conversation. */
function happyEvents(): unknown[] {
  return [
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...TEXT_ITEM, status: 'in_progress', content: [] },
    },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: 'Hello' },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: ' world' },
    { type: 'response.output_item.done', output_index: 0, item: TEXT_ITEM },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [TEXT_ITEM],
        usage: {
          input_tokens: 9,
          output_tokens: 2,
          total_tokens: 11,
          input_tokens_details: { cached_tokens: 3 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
}

const CATALOG: CatalogModel[] = [
  {
    slug: 'gpt-x',
    display_name: 'GPT X',
    visibility: 'list',
    input_modalities: ['text', 'image'],
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
  },
];

function seedAccount(id: string, accessToken: string): Account {
  return {
    id,
    issuer: ISSUER,
    subject: `sub-${id}`,
    clientId: `client-${id}`,
    label: id,
    tokens: {
      accessToken,
      refreshToken: `rt-${id}`,
      idToken: `it-${id}`,
      scopes: [...REQUIRED_PLAN_SCOPES],
      expiresAt: Date.now() + 3_600_000,
    },
    models: CATALOG,
    status: 'connected',
  };
}

interface Harness {
  vault: Vault;
  manager: AuthManager;
  adapter: PiAiAdapter;
  server: SseServer;
  tokenForms: URLSearchParams[];
  respondToken: (respond: () => Response | Promise<Response>) => void;
}

async function makeHarness(
  script: Step[],
  accounts: Account[],
): Promise<Harness> {
  const root = await tempRoot();
  const vault = await openVault({ root, backend: 'file' });
  await vault.transaction((state) => {
    for (const account of accounts) state.accounts.push(account);
    state.activeAccountId = accounts[0]?.id;
  });
  const server = await sseServer(script);
  const tokenForms: URLSearchParams[] = [];
  let tokenRespond: () => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
  const routedFetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === RESPONSES_URL && input instanceof Request) {
      // The allowlisted provider request is proxied to the local SSE server;
      // authorization/body are forwarded untouched so the server sees exactly
      // what the vault injected and planPayload emitted.
      return fetch(`${server.url}/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(input.headers.get('authorization')
            ? { authorization: input.headers.get('authorization')! }
            : {}),
        },
        body: await input.text(),
        signal: init?.signal,
      });
    }
    if (url === TOKEN_ENDPOINT) {
      tokenForms.push(
        new URLSearchParams(typeof init?.body === 'string' ? init.body : ''),
      );
      return tokenRespond();
    }
    if (url === DISCOVERY_URL) {
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (url === MODELS_URL) {
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
  };
  const manager = new AuthManager({ vault, fetch: routedFetch });
  await manager.initialize();
  const adapter = createAdapter(
    manager,
    {
      PiAiAdapter,
      responses,
      resolveImageAttachmentAccess,
      resolveRetryPolicy,
    },
    { get: () => undefined },
  );
  return {
    vault,
    manager,
    adapter,
    server,
    tokenForms,
    respondToken: (respond) => {
      tokenRespond = respond;
    },
  };
}

async function drain(
  adapter: PiAiAdapter,
  options: Parameters<PiAiAdapter['stream']>[0],
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

const PROMPT = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] };

afterEach(() => {
  // Per-test teardown is explicit inside each spec so ordering is visible.
});

describe('stream integration through the real adapter', () => {
  it('streams text deltas, usage, then a stop finish over real SSE', async () => {
    const h = await makeHarness([{ events: happyEvents() }], [seedAccount('a', 'at-a1')]);
    try {
      const chunks = await drain(h.adapter, {
        provider: PROVIDER,
        model: 'gpt-x',
        system: 'be terse',
        tools: [
          {
            name: 'run',
            description: 'run it',
            parameters: { type: 'object', properties: {} },
          },
        ],
        messages: [PROMPT],
      });

      const types = chunks.map((c) => c.type);
      expect(types.at(-1)).toBe('finish');
      expect(types.at(-2)).toBe('usage');
      const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text);
      expect(deltas).toEqual(['Hello', ' world']);
      const finish = chunks.at(-1)!;
      expect(finish.type === 'finish' && finish.reason).toEqual({ kind: 'stop' });
      const usage = chunks.at(-2)!;
      expect(usage.type === 'usage' && usage.usage).toEqual({
        inputTokens: 6,
        outputTokens: 2,
        totalTokens: 11,
        cacheReadTokens: 3,
      });

      // The wire request carried the vault token and the enforced payload.
      expect(h.server.requests).toHaveLength(1);
      const wire = h.server.requests[0]!;
      expect(wire.authorization).toBe('Bearer at-a1');
      const payload = JSON.parse(wire.body) as Record<string, unknown>;
      expect(payload.model).toBe('gpt-x');
      expect(payload.store).toBe(false);
      expect(payload.stream).toBe(true);
      // planPayload regrouped the function tool under the `dsh` namespace.
      const tools = payload.tools as { type: string; name: string; tools: { type: string }[] }[];
      expect(tools).toHaveLength(1);
      expect(tools[0]!.type).toBe('namespace');
      expect(tools[0]!.name).toBe('dsh');
      expect(tools[0]!.tools[0]!.type).toBe('function');
      // The normalized system prompt must reach the wire as a `developer`
      // item — the shape a compatible responses module emits and planPayload
      // preserves — never as a `system` item the route would reject.
      const input = payload.input as { role?: string; content?: unknown }[];
      expect(input.some((item) => item.role === 'system')).toBe(false);
      const developer = input.filter((item) => item.role === 'developer');
      expect(developer).toHaveLength(1);
      expect(developer[0]!.content).toBe('be terse');
      expect(input.some((item) => item.role === 'user')).toBe(true);
    } finally {
      await h.manager.close();
      await h.server.close();
    }
  });

  it('surfaces an error finish when the SSE stream truncates mid-events', async () => {
    const h = await makeHarness(
      [{ events: happyEvents().slice(0, 3), end: 'close' }],
      [seedAccount('a', 'at-a1')],
    );
    try {
      const chunks = await drain(h.adapter, {
        provider: PROVIDER,
        model: 'gpt-x',
        messages: [PROMPT],
      });
      const finish = chunks.at(-1)!;
      expect(finish.type).toBe('finish');
      expect(finish.type === 'finish' && finish.reason).toMatchObject({
        kind: 'error',
        failure: { code: 'TRANSPORT' },
      });
      // No deltas after the terminal chunk.
      expect(chunks.findIndex((c) => c.type === 'finish')).toBe(chunks.length - 1);
    } finally {
      await h.manager.close();
      await h.server.close();
    }
  });

  it('terminates cleanly when the caller aborts mid-stream', async () => {
    const h = await makeHarness(
      [{ events: happyEvents().slice(0, 3), end: 'hold' }],
      [seedAccount('a', 'at-a1')],
    );
    try {
      const caller = new AbortController();
      const iterator = h.adapter
        .stream({ provider: PROVIDER, model: 'gpt-x', messages: [PROMPT], signal: caller.signal })
        [Symbol.asyncIterator]();
      const chunks: StreamChunk[] = [];
      chunks.push((await iterator.next()).value);
      caller.abort();
      for (;;) {
        const result = await iterator.next();
        if (result.done) break;
        chunks.push(result.value);
      }
      const finish = chunks.at(-1)!;
      expect(finish.type).toBe('finish');
      expect(finish.type === 'finish' && finish.reason).toMatchObject({
        kind: 'aborted',
        failure: { code: 'ABORTED' },
      });
    } finally {
      await h.manager.close();
      await h.server.close();
    }
  });

  it('force-refreshes once on a mid-flow 401 and retries with the rotated token', async () => {
    const h = await makeHarness(
      [
        { status: 401, body: { error: { code: 'unauthorized' } } },
        { events: happyEvents() },
      ],
      [seedAccount('a', 'at-a1'), seedAccount('b', 'at-b1')],
    );
    h.respondToken(() =>
      new Response(
        JSON.stringify({
          access_token: 'at-a2',
          refresh_token: 'rt-a2',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: FULL_SCOPES,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    try {
      const chunks = await drain(h.adapter, {
        provider: PROVIDER,
        model: 'gpt-x',
        messages: [PROMPT],
      });
      expect(chunks.at(-1)!.type).toBe('finish');
      expect(h.server.requests).toHaveLength(2);
      expect(h.server.requests[0]!.authorization).toBe('Bearer at-a1');
      expect(h.server.requests[1]!.authorization).toBe('Bearer at-a2');
      // Exactly one refresh, of the bound account only.
      expect(h.tokenForms).toHaveLength(1);
      expect(h.tokenForms[0]!.get('grant_type')).toBe('refresh_token');
      expect(h.tokenForms[0]!.get('client_id')).toBe('client-a');
      const state = await h.vault.read();
      const a = state.accounts.find((acc) => acc.id === 'a')!;
      const b = state.accounts.find((acc) => acc.id === 'b')!;
      expect(a.tokens?.accessToken).toBe('at-a2');
      expect(a.tokens?.refreshToken).toBe('rt-a2');
      expect(b.tokens?.accessToken).toBe('at-b1');
      expect(b.status).toBe('connected');
    } finally {
      await h.manager.close();
      await h.server.close();
    }
  });

  it('propagates the 401 when the forced refresh fails and marks only that account', async () => {
    const h = await makeHarness(
      [{ status: 401, body: { error: { code: 'unauthorized' } } }],
      [seedAccount('a', 'at-a1'), seedAccount('b', 'at-b1')],
    );
    h.respondToken(() =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    try {
      const chunks = await drain(h.adapter, {
        provider: PROVIDER,
        model: 'gpt-x',
        messages: [PROMPT],
      });
      const finish = chunks.at(-1)!;
      expect(finish.type).toBe('finish');
      expect(finish.type === 'finish' && finish.reason).toMatchObject({
        kind: 'error',
        failure: { code: 'AUTH' },
      });
      // The 401 stood (refresh failure returns the original response) — no retry.
      expect(h.server.requests).toHaveLength(1);
      const state = await h.vault.read();
      const a = state.accounts.find((acc) => acc.id === 'a')!;
      const b = state.accounts.find((acc) => acc.id === 'b')!;
      // A terminal refresh error retires the grant locally.
      expect(a.tokens).toBeUndefined();
      expect(a.status).toBe('expired');
      // No other account was touched.
      expect(b.tokens?.accessToken).toBe('at-b1');
      expect(b.status).toBe('connected');
    } finally {
      await h.manager.close();
      await h.server.close();
    }
  });
});
