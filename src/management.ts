import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Network } from './network.ts';
import { AuthManager, equalSecret, ISSUER, USAGE_URL } from './oauth.ts';
import { PlanError } from './types.ts';
import type { NetworkConfig, StatusView } from './types.ts';

/**
 * Loopback management server: the browser-facing account and network console
 * plus the OAuth redirect receiver. It binds 127.0.0.1 only, requires a
 * per-boot CSRF token on every state-changing (and status) request, and never
 * emits token material — the page and its API carry safe account views only.
 */

const DEFAULT_PORT = 18762;
const MAX_BODY_BYTES = 8192;
/** The DSH desktop webview origin; web fetches stay same-origin anyway. */
const APP_ORIGIN = 'dsh-app://app';

/** Sentinel distinguishing the 413 body cap from generic 400 request errors. */
class BodyTooLargeError extends Error {}

export interface ManagementOptions {
  /** Preferred loopback port; 0 or a busy port falls back to an ephemeral one. */
  port?: number;
  /** Plugin network seam; the network section is omitted when absent. */
  network?: Network;
  /** Owning DSH profile name shown for context only. */
  profile?: string;
}

/** JSON shape served by `GET /api/status` and every successful POST. */
export interface ManagementStatus extends StatusView {
  pending: boolean;
  network?: NetworkConfig;
  profile: string;
  notice?: string;
}

export interface Management {
  /** The loopback origin the page and API are served from. */
  origin: string;
  /** Per-boot token required on every API request (header or form field). */
  csrf: string;
  /** Cancel pending sign-ins, stop listening, and drain open connections. */
  close(): Promise<void>;
}

function escape(text: unknown): string {
  const table: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return String(text).replace(/[&<>"']/g, (c) => table[c]!);
}

/** `<` is escaped so embedded JSON cannot close the script element. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

/**
 * The account console document. The inline script receives the per-boot CSRF
 * token only — credentials never leave the vault — and drives the JSON API
 * below. UI copy is English-first, matching the rest of this package.
 */
export function managementHtml(config: { csrf: string; nonce: string }, message = ''): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>DeepSeek Harness · ChatGPT Plan</title>
<style>body{font:15px/1.65 -apple-system,BlinkMacSystemFont,sans-serif;color:#222;background:#f5f6f8;margin:0;padding:48px 24px}main{max-width:740px;margin:auto;background:white;border:1px solid #e4e7eb;border-radius:20px;padding:32px}h1{font-size:25px;margin:0 0 8px}p{color:#555}button,a{font:inherit}button{border:1px solid #ccd1d9;border-radius:8px;padding:9px 14px;margin:5px;background:white;cursor:pointer}button.primary{background:#111;color:white;border-color:#111}button:disabled{opacity:.5}article{border:1px solid #dde2e9;border-radius:12px;padding:16px;margin:14px 0}small{color:#667;display:block}#message{white-space:pre-wrap;color:#305c45}a{color:#235cb5}footer{margin-top:24px;color:#777;font-size:12px}</style>
<main>
<h1>DeepSeek Harness · ChatGPT Plan</h1>
<p>Connect your own ChatGPT account and authorize DeepSeek Harness to use your plan for this app only. You can review usage, set limits, or disconnect the authorization at any time in your ChatGPT settings.</p>
<p id="message" role="status">${escape(message)}</p>
<div id="accounts"></div>
<button class="primary" id="connect">Continue with ChatGPT</button>
<button id="cancel" hidden>Cancel pending sign-in</button>
<p><a href="${USAGE_URL}" target="_blank" rel="noreferrer">Manage ChatGPT usage and limits ↗</a></p>
<section id="network" hidden>
<h2>Network</h2>
<p>These settings apply to this plugin only.</p>
<select id="network-mode"><option value="system">Use environment proxy settings</option><option value="direct">Direct connection</option><option value="proxy">Use a specific HTTP(S) proxy</option></select>
<input id="proxy-url" type="url" placeholder="http://127.0.0.1:7890" aria-label="Proxy address">
<button id="save-network">Save network settings</button>
</section>
<footer>Credentials stay on this machine inside your DSH profile data. This plugin is an independent integration and is not published by OpenAI or DeepSeek.</footer>
</main>
<script nonce="${config.nonce}">
const config=${jsonForScript({ csrf: config.csrf })};
let networkInitialized=false;
async function api(path,data){const r=await fetch(path,{method:data?'POST':'GET',headers:{'X-DSH-CSRF':config.csrf,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j;}
function button(label,run){const b=document.createElement('button');b.textContent=label;b.onclick=async()=>{b.disabled=true;try{await run();await refresh();}catch(e){document.querySelector('#message').textContent=e.message;}finally{b.disabled=false;}};return b;}
function login(id,enablePlan=false){const f=document.createElement('form');f.method='POST';f.action='/oauth/start';for(const [name,value] of Object.entries({csrf:config.csrf,profileId:id||'',newProfile:id?'false':'true',enablePlan:String(enablePlan)})){const i=document.createElement('input');i.type='hidden';i.name=name;i.value=value;f.append(i);}document.body.append(f);f.submit();}
async function refresh(){const s=await api('/api/status');if(s.network&&!networkInitialized){networkInitialized=true;document.querySelector('#network').hidden=false;document.querySelector('#network-mode').value=s.network.mode;document.querySelector('#proxy-url').value=s.network.proxyUrl||'';networkInputs();}const area=document.querySelector('#accounts');area.replaceChildren();if(s.notice)document.querySelector('#message').textContent=s.notice;for(const p of s.accounts){const a=document.createElement('article');const title=document.createElement('strong');title.textContent=(p.label?p.label+' · ':'')+(p.email||'Pending app registration')+(p.id===s.activeAccountId?' · current account':'');const detail=document.createElement('small');detail.textContent=p.clientId+' · '+(p.planEnabled?'Using your ChatGPT plan · '+p.models.length+' models':p.hasTokens?'Signed in · plan not authorized':'Signed out');a.append(title,detail);a.append(button('Rename',async()=>{const label=prompt('Account label, e.g. Personal Pro or Work account',p.label||'');if(label!==null)await api('/api/rename',{id:p.id,label});}));if(p.id!==s.activeAccountId)a.append(button('Switch to this account',()=>api('/api/select',{id:p.id})));a.append(button(p.hasTokens?'Sign in again':'Continue with ChatGPT',()=>login(p.id)));if(p.hasTokens&&!p.planEnabled)a.append(button('Authorize plan use',()=>login(p.id,true)));if(p.planEnabled&&p.id===s.activeAccountId)a.append(button('Refresh model list',()=>api('/api/models',{id:p.id})));if(p.hasTokens)a.append(button('Sign out',()=>api('/api/signout',{id:p.id})));a.append(button('Delete',async()=>{if(confirm('Remove this account registration? Its app sign-in grant on the ChatGPT side is unaffected — disconnect it there if needed.'))await api('/api/remove',{id:p.id});}));area.append(a);}document.querySelector('#cancel').hidden=!s.pending;document.querySelector('#connect').textContent=s.accounts.length?'Add account · Continue with ChatGPT':'Continue with ChatGPT';}
function networkInputs(){document.querySelector('#proxy-url').disabled=document.querySelector('#network-mode').value!=='proxy';}
document.querySelector('#network-mode').onchange=networkInputs;document.querySelector('#save-network').onclick=async()=>{try{await api('/api/network',{mode:document.querySelector('#network-mode').value,proxyUrl:document.querySelector('#proxy-url').value});await refresh();}catch(e){document.querySelector('#message').textContent=e.message;}};
document.querySelector('#connect').onclick=()=>login();document.querySelector('#cancel').onclick=async()=>{await api('/api/cancel',{});await refresh();};refresh().catch(e=>document.querySelector('#message').textContent=e.message);
</script>
</html>`;
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException).code === code;
}

function field(data: Record<string, unknown>, name: string): string | undefined {
  const value = data[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function requiredField(data: Record<string, unknown>, name: string): string {
  const value = field(data, name);
  if (value === undefined) {
    throw new PlanError('misconfigured', `request is missing ${name}`);
  }
  return value;
}

function bodyRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Read the bounded POST body and parse urlencoded or JSON form data. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const part of req) {
    body += part;
    if (body.length > MAX_BODY_BYTES) throw new BodyTooLargeError();
  }
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(body));
  }
  return bodyRecord(JSON.parse(body === '' ? '{}' : body));
}

/**
 * Start the management server for `auth`. The request pipeline applies the
 * security headers to every response, pins the Host header to the bound
 * loopback origin, allows cross-origin fetches only from this origin or the
 * desktop webview, and gates every non-document request on the per-boot CSRF
 * token — the `X-DSH-CSRF` header wins over the form `csrf` field, so a
 * duplicated or malformed header can never be bypassed by a form value.
 */
export async function startManagement(
  auth: AuthManager,
  options: ManagementOptions = {},
): Promise<Management> {
  await auth.initialize();
  const port = options.port ?? DEFAULT_PORT;
  const network = options.network;
  const profile = options.profile ?? 'local';
  const csrf = randomBytes(32).toString('base64url');
  const nonce = randomBytes(24).toString('base64url');
  /** Server-owned notice surfaced by the next status response. */
  let notice: string | undefined;
  let origin = '';
  let expectedHost = '';

  const status = (): ManagementStatus => ({
    ...auth.snapshot(),
    pending: auth.hasPending(),
    ...(network === undefined ? {} : { network: network.status() }),
    profile,
    ...(notice === undefined ? {} : { notice }),
  });

  const server: Server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const security: Record<string, string> = {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'content-security-policy':
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline';` +
          ` connect-src 'self'; form-action 'self' ${ISSUER}; frame-ancestors 'none'; base-uri 'none'`,
      };
      const allowedOrigin =
        req.headers.origin === origin || req.headers.origin === APP_ORIGIN;
      if (allowedOrigin) {
        Object.assign(security, {
          'access-control-allow-origin': req.headers.origin!,
          'access-control-allow-headers': 'Content-Type, X-DSH-CSRF',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          vary: 'Origin',
        });
      }
      const send = (code: number, body: unknown, type = 'application/json'): void => {
        res.writeHead(code, { ...security, 'content-type': `${type}; charset=utf-8` });
        res.end(type === 'application/json' ? JSON.stringify(body) : (body as string));
      };
      try {
        if (req.headers.host !== expectedHost) {
          return send(403, { error: 'Invalid host' });
        }
        const url = new URL(req.url ?? '/', origin);
        if (req.method === 'OPTIONS') {
          return allowedOrigin ? send(204, undefined) : send(403, { error: 'Invalid origin' });
        }
        if (req.method === 'GET' && url.pathname === '/') {
          // A no-referrer document submits forms with Origin: null. Keep the
          // same-origin login form usable while suppressing cross-origin
          // referrers from this document.
          security['referrer-policy'] = 'same-origin';
          return send(200, managementHtml({ csrf, nonce }), 'text/html');
        }
        if (req.method === 'GET' && url.pathname === '/auth/callback') {
          try {
            await auth.complete(url);
          } catch (error) {
            notice = error instanceof PlanError ? error.message : 'Sign-in failed';
          }
          // Removing the one-use code and state from browser history matters
          // more than showing the outcome here; status carries the notice.
          res.writeHead(303, { ...security, location: '/' });
          return res.end();
        }
        let data: Record<string, unknown> | undefined;
        if (req.method === 'POST') {
          if (!allowedOrigin) return send(403, { error: 'Invalid origin' });
          data = await readBody(req);
        }
        const headerToken = req.headers['x-dsh-csrf'];
        const presented =
          typeof headerToken === 'string'
            ? headerToken
            : headerToken !== undefined
              ? '' // duplicated header values never match
              : field(data ?? {}, 'csrf');
        if (!equalSecret(presented, csrf)) {
          return send(403, { error: 'Invalid CSRF token' });
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          return send(200, status());
        }
        if (req.method !== 'POST' || data === undefined) {
          return send(404, { error: 'Not found' });
        }
        if (url.pathname === '/oauth/start') {
          const location = await auth.begin(
            `${origin}/auth/callback`,
            field(data, 'profileId'),
            field(data, 'enablePlan') === 'true',
          );
          res.writeHead(303, { ...security, location });
          return res.end();
        }
        if (url.pathname === '/api/select') {
          await auth.select(requiredField(data, 'id'));
        } else if (url.pathname === '/api/rename') {
          await auth.rename(requiredField(data, 'id'), field(data, 'label') ?? '');
        } else if (url.pathname === '/api/network') {
          if (network === undefined) {
            throw new PlanError('misconfigured', 'network settings are not available');
          }
          await network.configure(data);
        } else if (url.pathname === '/api/signout') {
          await auth.logout(requiredField(data, 'id'));
        } else if (url.pathname === '/api/remove') {
          await auth.remove(requiredField(data, 'id'));
        } else if (url.pathname === '/api/cancel') {
          auth.cancel();
        } else if (url.pathname === '/api/models') {
          const id = field(data, 'id') ?? auth.snapshot().activeAccountId;
          if (id === undefined) {
            throw new PlanError('not-found', 'no account to refresh');
          }
          await auth.refreshModels(id);
        } else if (url.pathname === '/api/welcomed') {
          await auth.markWelcomed(requiredField(data, 'id'));
        } else {
          return send(404, { error: 'Not found' });
        }
        return send(200, status());
      } catch (error) {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (error instanceof BodyTooLargeError) {
          return send(413, { error: 'Request too large' });
        }
        send(400, {
          error:
            error instanceof SyntaxError
              ? 'Invalid request'
              : error instanceof Error
                ? error.message
                : 'Invalid request',
        });
      }
    },
  );

  const listen = (value: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const fail = (error: Error): void => {
        server.removeListener('listening', ready);
        reject(error);
      };
      const ready = (): void => {
        server.removeListener('error', fail);
        resolve();
      };
      server.once('error', fail);
      server.once('listening', ready);
      server.listen(value, '127.0.0.1');
    });
  try {
    await listen(port);
  } catch (error) {
    if (!isErrno(error, 'EADDRINUSE') || port === 0) throw error;
    await listen(0);
  }
  const address = server.address() as AddressInfo | string | null;
  if (address === null || typeof address === 'string') {
    throw new PlanError('misconfigured', 'management server did not bind a port');
  }
  origin = `http://127.0.0.1:${address.port}`;
  expectedHost = new URL(origin).host;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    auth.cancel();
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
  };
  return { origin, csrf, close };
}
