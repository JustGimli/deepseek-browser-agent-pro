// Chat Completions transport with the same lifecycle as the browser chat.
'use strict';

const profiles = require('./profiles');
const logger = require('./logger');
const { isDeepSeekApi } = require('./deepseekApi');
const { getToolSchemas } = require('./tools');

const keyRejected = status => `The API provider rejected the key (HTTP ${status}).`;
const apiRoot = config => config.API_BASE_URL.replace(/\/+$/, '');

// Some providers list video, image and audio models next to chat ones.
const notChat = ({ endpoints } = {}) => Array.isArray(endpoints) && endpoints.length > 0
  && endpoints.every(e => typeof e === 'string') && !endpoints.some(e => e.includes('chat/completions'));

const apiError = text => Object.assign(new Error(text), { apiError: true });
const interrupted = () => Object.assign(new Error('The API provider interrupted the response.'), { code: 'SERVICE_UNAVAILABLE' });
const withDetail = (text, detail) => detail ? `${text}: ${detail}${/[.!?]$/.test(detail) ? '' : '.'}` : `${text}.`;

// The provider's reason from an `error` value. Untrusted: scrub the key, flatten and cap it.
function errorDetail(error, key) {
  const text = typeof error === 'string' ? error : error?.message;
  if (typeof text !== 'string') return '';
  return text.replaceAll(key, '***').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 200);
}

function providerMessage(body, key) {
  try { return errorDetail(JSON.parse(body)?.error, key); } catch { return ''; }
}

// Collects a Chat Completions event stream into the same shape as a plain JSON reply.
// onText runs only when the model produced something, so keep-alives do not count as activity.
async function readStream(body, key, onText) {
  const message = { content: '', reasoning_content: '', tool_calls: [] };
  let finishReason = null, usage = null, done = false, buffer = '';
  const append = (target, field, part) => {
    if (typeof part !== 'string' || !part) return;
    target[field] += part;
    onText();
  };
  const take = line => {
    if (done || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') done = true;
    if (done || !data) return;
    let chunk;
    try { chunk = JSON.parse(data); } catch { throw apiError('API returned invalid JSON.'); }
    if (chunk?.error) throw apiError(withDetail('The API provider reported an error', errorDetail(chunk.error, key)));
    usage = chunk?.usage ?? usage;
    const choice = chunk?.choices?.[0];
    finishReason = choice?.finish_reason ?? finishReason;
    const delta = choice?.delta;
    append(message, 'content', delta?.content);
    append(message, 'reasoning_content', delta?.reasoning_content);
    for (const part of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
      // The index comes from the provider: anything but an integer could reach Array.prototype.
      const call = message.tool_calls[Number.isInteger(part?.index) ? part.index : 0] ||=
        { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part?.id) call.id = part.id;
      if (part?.type) call.type = part.type;
      append(call.function, 'name', part?.function?.name);
      append(call.function, 'arguments', part?.function?.arguments);
    }
  };
  const decoder = new TextDecoder();
  try {
    for await (const bytes of body) {
      const lines = (buffer + decoder.decode(bytes, { stream: true })).split('\n');
      buffer = lines.pop();
      lines.forEach(take);
      if (done) break; // leaving the loop cancels the body
    }
    take(buffer + decoder.decode());
  } catch (error) {
    throw error.apiError ? error : interrupted();
  }
  if (!done && !finishReason) throw interrupted();
  return { message, finishReason, usage };
}

// Content of the `tool` message that answers one native call.
function toolContent(done) {
  if (!done) return '(Result not recorded here. Check the current state before repeating this call.)';
  const text = String(done.result);
  if (!text.trim()) return '(no output)';
  return done.isError && !/^(Error:|Not run:)/.test(text) ? `ERROR: ${text}` : text;
}

// Arguments that are not JSON stay a string: executeTool rejects it and the model sees why.
function toolArgs(text) {
  try { return JSON.parse(text); } catch { return text; }
}

function checkConnection({ API_BASE_URL, API_MODEL = '', API_KEY }) {
  profiles.validate({ API_BASE_URL, API_MODEL, API_KEY });
  if (!API_KEY) throw new Error('Set the API key in Settings.');
}

class ApiBrowser {
  /** Model ids offered by the provider. Error messages never include the key. */
  static async listModels(config) {
    checkConnection(config);
    const signal = AbortSignal.timeout(15000);
    const unreachable = () => new Error(signal.aborted ? 'The API provider did not answer in time.' : 'Could not reach the API provider.');
    let response, text, data;
    try {
      response = await fetch(apiRoot(config) + '/models', { redirect: 'error', headers: { Authorization: 'Bearer ' + config.API_KEY }, signal });
    } catch { throw unreachable(); }
    if ([401, 403].includes(response.status)) throw new Error(keyRejected(response.status));
    if (!response.ok) throw new Error(`Could not list models (HTTP ${response.status}).`);
    try { text = await response.text(); } catch { throw unreachable(); }
    try { data = JSON.parse(text); } catch { throw new Error('API returned invalid JSON.'); }
    if (!Array.isArray(data?.data)) throw new Error('API returned an unexpected model list.');
    return [...new Set(data.data.map(model => model && !notChat(model) ? model.id : null).filter(id => typeof id === 'string' && id.trim()))].sort();
  }

  constructor(config, options = {}) {
    this.config = config;
    this.options = options;
    this.context = null;
    this.messages = [];
    this.toolCalls = []; // native calls of the last reply, as [{ name, args }]
    this.usage = null;
    this.abort = false;
    this.rateLimiter = null;
    this.page = { url: () => '', close: () => this.close() };
  }

  async launch({ signal } = {}) {
    signal?.throwIfAborted();
    checkConnection(this.config);
    // browser_launch can use this empty state to launch a separate research browser.
    this.context = { storageState: async () => ({ cookies: [], origins: [] }) };
    this.onStateChange?.(true);
  }

  async close() {
    const wasOpen = !!this.context;
    this.context = null;
    this.messages = [];
    this.lastResponse = null;
    this.usage = null;
    this.toolCalls = [];
    if (wasOpen) this.onStateChange?.(false);
  }

  async relaunch() { await this.close(); await this.launch(); }

  async newChat() {
    this.messages = [];
    this.lastResponse = null;
    this.usage = null;
    this.toolCalls = [];
    this.abort = false;
  }

  async openTab({ signal } = {}) {
    const tab = new ApiBrowser(this.config, this.options);
    tab.rateLimiter = this.rateLimiter;
    await tab.launch({ signal });
    await tab.newChat();
    return tab;
  }

  async sendMessage(text, { signal, results, note } = {}) {
    signal?.throwIfAborted();
    if (!this.context) throw new Error('API provider is not running.');
    if (!this.config.API_MODEL) throw Object.assign(new Error('Choose an API model in the chat or in Settings.'), { apiError: true });
    if (this.rateLimiter) await this.rateLimiter.take(signal);
    signal?.throwIfAborted();
    // Native calls must be answered before anything else, whatever happened to the task that made them.
    const calls = this.messages.at(-1)?.tool_calls;
    calls?.forEach((call, i) => this.messages.push({ role: 'tool', tool_call_id: call.id, content: toolContent(results?.[i]) }));
    const content = calls && results ? note : text;
    if (!calls || content) this.messages.push({ role: 'user', content });
    this.lastResponse = null;
    this.toolCalls = [];
  }

  async waitForResponse(expectNew = true, { signal } = {}) {
    signal?.throwIfAborted();
    if (!expectNew && this.lastResponse !== null) return this.lastResponse;
    if (!this.context || !['user', 'tool'].includes(this.messages.at(-1)?.role)) throw new Error('No API message to send.');
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    this.usage = null;
    this.toolCalls = [];
    const native = isDeepSeekApi(this.config);
    // Total time for a plain reply; a stream restarts it whenever text arrives.
    const timeout = setTimeout(() => controller.abort(), this.config.RESPONSE_TIMEOUT);
    try {
      const url = apiRoot(this.config) + '/chat/completions';
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.config.API_KEY },
        body: JSON.stringify({ model: this.config.API_MODEL, messages: this.messages, stream: true, ...(native && { tools: getToolSchemas() }) }),
        signal: controller.signal,
      });
      if ([401, 403].includes(response.status)) throw Object.assign(new Error(keyRejected(response.status)), { apiError: true });
      if (response.status === 402) throw apiError('The API account has run out of balance (HTTP 402). Top it up with the provider.');
      if (!response.ok) {
        const body = await response.text().catch(error => {
          if (controller.signal.aborted) throw error;
          return '';
        });
        const detail = providerMessage(body, this.config.API_KEY);
        const failure = (text, props) => Object.assign(new Error(withDetail(text, detail)), props);
        if (response.status === 429) throw failure('API rate limit reached', { code: 'RATE_LIMIT' });
        if ([502, 503, 504].includes(response.status)) throw failure(`API provider unavailable (HTTP ${response.status})`, { code: 'SERVICE_UNAVAILABLE' });
        throw failure(`API request failed (HTTP ${response.status})`, { apiError: true });
      }
      let reply;
      if (/text\/event-stream/i.test(response.headers.get('content-type'))) {
        reply = await readStream(response.body, this.config.API_KEY, () => timeout.refresh());
      } else {
        let data;
        try { data = await response.json(); } catch (error) {
          if (controller.signal.aborted) throw error;
          throw apiError('API returned invalid JSON.');
        }
        const choice = data?.choices?.[0];
        reply = { message: choice?.message ?? {}, finishReason: choice?.finish_reason ?? null, usage: data?.usage ?? null };
      }
      const { message, finishReason, usage } = reply;
      this.usage = usage;
      if (['insufficient_system_resource', 'aborted'].includes(finishReason)) throw interrupted();
      const calls = native && Array.isArray(message.tool_calls) // a streamed array may be sparse
        ? message.tool_calls.filter(call => call?.function?.name)
          .map(({ id, function: { name, arguments: args } }) => ({ id, type: 'function', function: { name, arguments: args || '{}' } }))
        : [];
      const content = typeof message.content === 'string' ? message.content : '';
      if (!content.trim() && !calls.length) {
        throw apiError(finishReason === 'length' ? 'The reply hit the output limit before any text.' : 'API returned no text response.');
      }
      if (finishReason === 'length') logger.warn('The reply was cut off at the output limit.');
      // DeepSeek rejects a request with tools unless every earlier reply carries its reasoning.
      this.messages.push({ role: 'assistant', content, ...(native && { reasoning_content: message.reasoning_content ?? '' }), ...(calls.length && { tool_calls: calls }) });
      this.toolCalls = calls.map(({ function: fn }) => ({ name: fn.name, args: toolArgs(fn.arguments) }));
      // The agent, its logs and its summaries read calls as the text protocol's blocks.
      this.lastResponse = !calls.length ? content : [
        ...(content.trim() ? [content] : []),
        ...this.toolCalls.map(call => '```tool_call\n' + JSON.stringify(call) + '\n```'),
      ].join('\n');
      return this.lastResponse;
    } catch (error) {
      signal?.throwIfAborted();
      if (controller.signal.aborted) throw Object.assign(new Error('API response timed out.'), { code: 'RESPONSE_TIMEOUT' });
      if (['RATE_LIMIT', 'SERVICE_UNAVAILABLE'].includes(error.code) || error.apiError) throw error;
      throw Object.assign(new Error('Could not reach the API provider.'), { code: 'SERVICE_UNAVAILABLE' });
    } finally {
      clearTimeout(timeout);
      controller.abort(); // releases a body that was not read to the end
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = ApiBrowser;
