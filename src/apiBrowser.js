// Chat Completions transport with the same lifecycle as the browser chat.
'use strict';

const profiles = require('./profiles');

const keyRejected = status => `The API provider rejected the key (HTTP ${status}).`;
const apiRoot = config => config.API_BASE_URL.replace(/\/+$/, '');

// Some providers list video, image and audio models next to chat ones.
const notChat = ({ endpoints } = {}) => Array.isArray(endpoints) && endpoints.length > 0
  && endpoints.every(e => typeof e === 'string') && !endpoints.some(e => e.includes('chat/completions'));

// The provider's reason from an error body. Untrusted: scrub the key, flatten and cap it.
function providerMessage(body, key) {
  let error;
  try { error = JSON.parse(body)?.error; } catch { return ''; }
  const text = typeof error === 'string' ? error : error?.message;
  if (typeof text !== 'string') return '';
  return text.replaceAll(key, '***').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 200);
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
    if (wasOpen) this.onStateChange?.(false);
  }

  async relaunch() { await this.close(); await this.launch(); }

  async newChat() {
    this.messages = [];
    this.lastResponse = null;
    this.abort = false;
  }

  async openTab({ signal } = {}) {
    const tab = new ApiBrowser(this.config, this.options);
    tab.rateLimiter = this.rateLimiter;
    await tab.launch({ signal });
    await tab.newChat();
    return tab;
  }

  async sendMessage(text, { signal } = {}) {
    signal?.throwIfAborted();
    if (!this.context) throw new Error('API provider is not running.');
    if (!this.config.API_MODEL) throw Object.assign(new Error('Choose an API model in the chat or in Settings.'), { apiError: true });
    if (this.rateLimiter) await this.rateLimiter.take(signal);
    signal?.throwIfAborted();
    this.messages.push({ role: 'user', content: text });
    this.lastResponse = null;
  }

  async waitForResponse(expectNew = true, { signal } = {}) {
    signal?.throwIfAborted();
    if (!expectNew && this.lastResponse !== null) return this.lastResponse;
    if (!this.context || this.messages.at(-1)?.role !== 'user') throw new Error('No API message to send.');
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(), this.config.RESPONSE_TIMEOUT);
    try {
      const url = apiRoot(this.config) + '/chat/completions';
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.config.API_KEY },
        body: JSON.stringify({ model: this.config.API_MODEL, messages: this.messages, stream: false }),
        signal: controller.signal,
      });
      if ([401, 403].includes(response.status)) throw Object.assign(new Error(keyRejected(response.status)), { apiError: true });
      if (!response.ok) {
        const body = await response.text().catch(error => {
          if (controller.signal.aborted) throw error;
          return '';
        });
        const detail = providerMessage(body, this.config.API_KEY);
        const failure = (text, props) => Object.assign(new Error(detail ? `${text}: ${detail}${/[.!?]$/.test(detail) ? '' : '.'}` : `${text}.`), props);
        if (response.status === 429) throw failure('API rate limit reached', { code: 'RATE_LIMIT' });
        if ([502, 503, 504].includes(response.status)) throw failure(`API provider unavailable (HTTP ${response.status})`, { code: 'SERVICE_UNAVAILABLE' });
        throw failure(`API request failed (HTTP ${response.status})`, { apiError: true });
      }
      let data;
      try { data = await response.json(); } catch (error) {
        if (controller.signal.aborted) throw error;
        throw Object.assign(new Error('API returned invalid JSON.'), { apiError: true });
      }
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw Object.assign(new Error('API returned no text response.'), { apiError: true });
      }
      this.messages.push({ role: 'assistant', content });
      this.lastResponse = content;
      return content;
    } catch (error) {
      signal?.throwIfAborted();
      if (controller.signal.aborted) throw Object.assign(new Error('API response timed out.'), { code: 'RESPONSE_TIMEOUT' });
      if (['RATE_LIMIT', 'SERVICE_UNAVAILABLE'].includes(error.code) || error.apiError) throw error;
      throw Object.assign(new Error('Could not reach the API provider.'), { code: 'SERVICE_UNAVAILABLE' });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = ApiBrowser;
