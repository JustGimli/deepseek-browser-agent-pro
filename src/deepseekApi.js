// What is specific to the official DeepSeek API: native tool calls and a 1M context.
'use strict';

const DEFAULT_CONTEXT_LIMIT = 256_000;

function isDeepSeekApi(settings) {
  if (settings.PROVIDER !== 'api') return false;
  try { return new URL(settings.API_BASE_URL).hostname === 'api.deepseek.com'; } catch { return false; }
}

// A limit the user changed is respected; only the untouched default is raised.
const contextLimit = settings => isDeepSeekApi(settings) && settings.CONTEXT_LIMIT === DEFAULT_CONTEXT_LIMIT
  ? 1_048_576 : settings.CONTEXT_LIMIT;

module.exports = { DEFAULT_CONTEXT_LIMIT, isDeepSeekApi, contextLimit };
