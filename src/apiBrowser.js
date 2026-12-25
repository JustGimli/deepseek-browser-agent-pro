// Chat Completions transport with the same lifecycle as the browser chat.
'use strict';

const profiles = require('./profiles');

class ApiBrowser {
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
    profiles.validate({
      API_BASE_URL: this.config.API_BASE_URL,
      API_MODEL: this.config.API_MODEL,
      API_KEY: this.config.API_KEY,
    });
    if (!this.config.API_MODEL || !this.config.API_KEY) throw new Error('Set the API model and key in Settings.');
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
      const url = this.config.API_BASE_URL.replace(/\/+$/, '') + '/chat/completions';
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.config.API_KEY },
        body: JSON.stringify({ model: this.config.API_MODEL, messages: this.messages, stream: false }),
        signal: controller.signal,
      });
      if (response.status === 429) throw Object.assign(new Error('API rate limit reached.'), { code: 'RATE_LIMIT' });
      if ([502, 503, 504].includes(response.status)) throw Object.assign(new Error(`API provider unavailable (HTTP ${response.status}).`), { code: 'SERVICE_UNAVAILABLE' });
      if (!response.ok) throw Object.assign(new Error(`API request failed (HTTP ${response.status}).`), { apiError: true });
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
