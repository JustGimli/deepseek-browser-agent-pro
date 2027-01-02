// src/tools/index.js — Tool registry: built-in tools + tools registered at runtime (MCP)
'use strict';

const logger = require('../logger');

// Each module exports { tools, ...lifecycle helpers }
const TOOLS = {
  ...require('./fs').tools,
  ...require('./shell').tools,
  ...require('./git').tools,
  ...require('./net').tools,
  ...require('./interact').tools,
  ...require('./projectTasks').tools,
  ...require('./browser').tools,
  ...require('./subagents').tools,
};

/** Add a tool at runtime (used by the MCP client) */
function registerTool(name, def) {
  TOOLS[name] = def;
}

// ─────────────────────────────────────────────
//  Generate tool docs for the system prompt
// ─────────────────────────────────────────────
function getToolDescriptions(prefix = '') {
  return Object.entries(TOOLS).filter(([name]) => name.startsWith(prefix)).map(([name, tool]) => {
    const paramLines = Object.entries(tool.parameters || {}).map(([pName, p]) =>
      `    - ${pName} (${p.type}${p.required ? ', REQUIRED' : ''}): ${p.description || ''}`
    ).join('\n');

    return `### ${name}\n  ${tool.description}\n  Parameters:\n${paramLines || '    (none)'}`;
  }).join('\n\n');
}

// ─────────────────────────────────────────────
//  Function definitions for native tool calling
// ─────────────────────────────────────────────
const skipped = new Set();

function toolSchema(param) {
  const types = String(param.type || 'any').split('|');
  const schema = {};
  if (!types.includes('any')) schema.type = types.length > 1 ? types : types[0];
  if (types.includes('array')) schema.items = {};
  if (param.description) schema.description = param.description;
  return schema;
}

/** Built per request: MCP tools register at runtime. */
function getToolSchemas() {
  return Object.entries(TOOLS).filter(([name]) => {
    const valid = /^[\w-]{1,128}$/.test(name);
    if (!valid && !skipped.has(name)) {
      skipped.add(name);
      logger.warn(`Tool ${name} is not offered to the model: the API does not accept its name.`);
    }
    return valid;
  }).map(([name, tool]) => {
    const params = Object.entries(tool.parameters || {});
    const required = params.filter(([, p]) => p.required).map(([key]) => key);
    const properties = Object.fromEntries(params.map(([key, p]) => [key, toolSchema(p)]));
    return { type: 'function', function: { name, description: tool.description, parameters: { type: 'object', properties, ...(required.length && { required }) } } };
  });
}

// ─────────────────────────────────────────────
//  Execute a tool by name
// ─────────────────────────────────────────────
/** ctx = { signal } — an AbortSignal that fires when the user stops the task */
async function executeTool(name, args, ctx = {}) {
  if (args != null && (typeof args !== 'object' || Array.isArray(args))) throw new Error(`"args" for ${name} must be a JSON object, got ${Array.isArray(args) ? 'array' : typeof args}`);
  args = args || {};
  const tool = TOOLS[name];
  if (!tool) {
    const available = Object.keys(TOOLS).join(', ');
    throw new Error(`Unknown tool: "${name}". Available tools: ${available}`);
  }
  if (new Set(['architect', 'reviewer']).has(ctx.role)) {
    const allowed = new Set([
      'read_file', 'list_directory', 'find_files', 'search_in_files', 'git_status', 'git_diff', 'git_log', 'read_url',
      'ask_user', 'todo_write', 'project_task_create', 'project_task_list', 'project_task_update',
    ]);
    if (!allowed.has(name)) throw new Error(`Role ${ctx.role} is read-only and cannot call ${name}.`);
  }
  const missing = Object.entries(tool.parameters || {})
    .filter(([k, p]) => p.required && args[k] == null)
    .map(([k]) => k);
  if (missing.length) throw new Error(`Missing required parameter(s) for ${name}: ${missing.join(', ')}`);
  return await tool.execute(args, ctx);
}

module.exports = { TOOLS, registerTool, executeTool, getToolDescriptions, getToolSchemas };
