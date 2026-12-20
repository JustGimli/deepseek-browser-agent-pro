// src/tools/net.js — HTTP tools: read_url (page → text) and http_request (any method)
'use strict';

const { truncate } = require('./util');

const MAX_BODY_BYTES = 5 * 1024 * 1024; // response: read at most this much, whatever the server sends
const MAX_REQ_BYTES  = 5 * 1024 * 1024; // request body
const MAX_HEADERS    = 50;
const METHODS        = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const TEXTUAL        = /text\/|json|xml|javascript|ecmascript|yaml|csv|x-www-form-urlencoded|svg|html/i;

function parseUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch {}
  if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error(`Invalid URL "${url}" — pass an absolute http(s):// URL`);
  return parsed;
}

/**
 * fetch with a timeout + the user's stop signal, then the body read under a size cap.
 * Binary content types are not decoded. → { res, text, note }
 */
async function request(url, { method = 'GET', headers, body, timeoutSec, signal }) {
  // AbortSignal.any needs Node 20 — combine the user's stop signal and the timeout by hand
  const ctl     = new AbortController();
  const onAbort = () => ctl.abort();
  const timer   = setTimeout(() => ctl.abort(new Error(`timed out after ${timeoutSec}s`)), timeoutSec * 1000);
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res  = await fetch(url, { method, headers, body, redirect: 'follow', signal: ctl.signal });
    const type = res.headers.get('content-type') || '';
    if (method === 'HEAD' || !res.body) return { res, text: '', note: '' };
    if (type && !TEXTUAL.test(type)) {
      await res.body.cancel().catch(() => {});
      return { res, text: '', note: `[binary ${type.split(';')[0]}, ${res.headers.get('content-length') || 'unknown'} bytes — not shown]` };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0, cut = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
      if (size > MAX_BODY_BYTES) { cut = true; await reader.cancel().catch(() => {}); break; }
    }
    return { res, text: Buffer.concat(chunks).toString('utf8'), note: cut ? `⚠ Response cut at ${MAX_BODY_BYTES / 1024 / 1024} MB` : '' };
  } catch (err) {
    if (signal?.aborted) throw new Error('Request aborted');
    throw new Error(`Request failed for ${url}: ${ctl.signal.reason?.message || err.cause?.message || err.message}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

module.exports.tools = {

  // ── Fetch URL ───────────────────────────────────────────────────────────────
  read_url: {
    description: 'Fetch a web page or file over plain HTTP GET and return its text (HTML tags stripped; no JavaScript is run). Good for static pages, raw files and JSON APIs. For JS-rendered sites use browser_open; for other methods, headers or a body use http_request.',
    parameters: {
      url: { type: 'string', required: true, description: 'Full URL to fetch (http or https)' },
    },
    async execute({ url }, ctx = {}) {
      const parsed = parseUrl(url);
      const { res, text: raw, note } = await request(parsed, {
        headers   : { 'User-Agent': 'Mozilla/5.0 (compatible; DeepSeekAgent/1.0)', 'Accept': 'text/html,text/plain,application/json' },
        timeoutSec: 15,
        signal    : ctx.signal,
      });

      // Strip HTML tags for readability
      const text = raw
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s{3,}/g, '\n\n')
        .trim();

      const head = `[HTTP ${res.status} ${res.url}]\n`;
      const hint = res.ok && !note && text.length < 200
        ? '\n\n⚠ Almost no text — the page is probably rendered by JavaScript. Use browser_open to read it.'
        : '';
      return head + truncate(text) + (note ? '\n' + note : '') + hint;
    },
  },

  // ── Arbitrary HTTP request ──────────────────────────────────────────────────
  http_request: {
    description: 'Send an HTTP request with any method, headers and body and get back status, headers and body. For REST APIs and webhooks. To just read a page use read_url.',
    parameters: {
      url    : { type: 'string', required: true,  description: 'Full http(s):// URL' },
      method : { type: 'string', required: false, description: 'GET (default), POST, PUT, PATCH, DELETE, HEAD, OPTIONS' },
      headers: { type: 'object', required: false, description: 'Request headers as {"Name": "value"}' },
      body   : { type: 'string', required: false, description: 'Request body: a string, or an object/array that is sent as JSON (ignored for GET/HEAD)' },
      timeout: { type: 'number', required: false, description: 'Timeout in seconds (default 30, max 300)' },
    },
    async execute({ url, method = 'GET', headers = {}, body, timeout = 30 }, ctx = {}) {
      const parsed = parseUrl(url);
      if (headers == null || typeof headers !== 'object' || Array.isArray(headers)) throw new Error('"headers" must be an object');
      if (Object.keys(headers).length > MAX_HEADERS) throw new Error(`Too many headers (max ${MAX_HEADERS})`);
      method = String(method).toUpperCase();
      if (!METHODS.includes(method)) throw new Error(`Unsupported method "${method}" — use one of ${METHODS.join(', ')}`);

      const hdrs = { 'User-Agent': 'DeepSeekAgent/1.0', ...headers };
      let payload;
      if (body != null && method !== 'GET' && method !== 'HEAD') {
        if (typeof body === 'string') payload = body;
        else {
          payload = JSON.stringify(body);
          if (!Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/json';
        }
        if (Buffer.byteLength(payload) > MAX_REQ_BYTES) throw new Error(`Request body too large (max ${MAX_REQ_BYTES / 1024 / 1024} MB)`);
      }

      const { res, text, note } = await request(parsed, {
        method, headers: hdrs, body: payload,
        timeoutSec: Math.min(Math.max(Number(timeout) || 30, 1), 300),
        signal    : ctx.signal,
      });
      const hs = [...res.headers].slice(0, 30).map(([k, v]) => `${k}: ${v.length > 200 ? v.slice(0, 200) + '…' : v}`).join('\n');
      return `[HTTP ${res.status} ${res.statusText} ${res.url}]\n${hs}\n\n${truncate(text)}${note ? '\n' + note : ''}`;
    },
  },

};
