// src/logger.js — log lines and agent messages are published on the event bus for the web panel
'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const { emit }              = require('./events');

// Which agent is logging right now ({ agentId, index, total }) — carried across awaits, concurrency-safe.
const ctxStore = new AsyncLocalStorage();
const agentId  = () => ctxStore.getStore()?.agentId || 'main';

const log = (level, text) => emit('log', { agentId: agentId(), level, text: String(text) });
const message = (role, text, extra) => emit('message', { agentId: agentId(), role, text: String(text), ...extra });

const logger = {
  header : msg => log('info', msg),
  info   : msg => log('info', msg),
  success: msg => log('success', msg),
  warn   : msg => log('warn', msg),
  error  : msg => log('error', msg),
  dim    : msg => log('dim', msg),

  /** Plain console line — only for fatal errors before the panel is up */
  fatal(msg) { console.error(`[deepseek-agent] ${msg}`); },

  /** Run fn with every log line / message it (transitively) emits attributed to ctx.agentId */
  withContext(ctx, fn) { return ctxStore.run(ctx, fn); },

  /** Model's commentary before a tool call */
  thought: msg => message('assistant', msg),

  toolCall: (name, args = {}) => message('tool', JSON.stringify(args, null, 2), { name, phase: 'call' }),

  toolResult: (result, isError = false) => message('tool', result, { isError, phase: 'result' }),

  finalOutput: msg => message('final', msg),
};

module.exports = logger;
