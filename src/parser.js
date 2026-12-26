// src/parser.js — Parse DeepSeek's text responses to extract tool calls
'use strict';

const { TOOLS } = require('./tools');

const isTool = name => typeof name === 'string' && Object.hasOwn(TOOLS, name);
const call   = (name, args, raw) => ({ type: 'tool_call', name, args, raw });

/** JSON.parse, then a repaired retry (trailing commas, unquoted keys); null if neither works */
function parseJson(str) {
  try { return JSON.parse(str); } catch { return attemptJsonFix(str) ?? (str.includes('"') ? null : attemptJsonFix(str.replace(/'/g, '"'))); }
}

/**
 * Parsed object → tool call when it names a tool ("name" / "tool" / "function").
 * knownOnly: loose strategies accept only real tool names, so a final answer that quotes
 * e.g. a package.json ({"name": "my-app"}) is not mistaken for a tool call.
 */
function asCall(obj, raw, knownOnly = false) {
  if (obj && typeof obj === 'object' && obj.tool_call && typeof obj.tool_call === 'object') obj = obj.tool_call; // {"tool_call": {...}}
  const name = obj && typeof obj === 'object' ? (obj.name || obj.tool || obj.function) : undefined;
  if (typeof name !== 'string' || (knownOnly && !isTool(name))) return null;
  return call(name, argsOf(obj), raw);
}

/**
 * Parse a raw DeepSeek response string.
 *
 * Returns one of:
 *   { type: 'tool_call', name: string, args: object, raw: string }
 *   { type: 'final',     content: string,            raw: string }
 *   { type: 'error',     message: string,            raw: string }
 */
function parseResponse(rawText) {
  const text = stripThinkingBlocks(rawText).trim();

  // ── DSML: DeepSeek's native tool-call markup ──────────────────────────────
  //  Rendered as text like:  < | DSML | invoke name="read_file"> ... parameter name="path" string="true">x</ | DSML | parameter>
  const dsml = parseDsml(text);
  if (dsml) return dsml.error ? { type: 'error', message: dsml.error, raw: rawText } : call(dsml.name, dsml.args, rawText);

  // ── Bare "tool_call\n{ ... }" — the ```tool_call fence got lost in the DOM ─
  const bare = text.match(/^tool_call\s*\n([\s\S]+)$/i);
  const bareCall = bare && asCall(parseJson(bare[1].trim()), rawText);
  if (bareCall) return bareCall;

  // ── Read mid-stream: a tool_call whose JSON/fence was cut off part-way ────
  //  Not the model's fault — the DOM was scraped before DeepSeek finished.
  //  Signal "incomplete" so the agent re-reads instead of reporting an error.
  if (looksIncompleteToolCall(text)) return { type: 'incomplete', raw: rawText };

  // ── PRIMARY: ```tool_call fenced block (fence rebuilt by getFullText) ─────
  //  Invalid JSON here is a real error worth reporting back to the model.
  const fenced = toolCallFence(text);
  if (fenced) {
    const body = fenced.body;
    let obj, err = '';
    try { obj = JSON.parse(body); } catch (e) { err = e.message; obj = parseJson(body); }
    if (!obj) {
      return { type: 'error', message: 'tool_call block had invalid JSON: ' + err + '\nContent: ' + body.slice(0, 300), raw: rawText };
    }
    const fencedCall = asCall(obj, rawText);
    if (fencedCall) return fencedCall;
  }

  // ── XML-ish <tool_call>…</tool_call> (name as attribute / child tag, args as JSON or tags) ──
  const xml = parseXmlCall(text);
  if (xml) return xml.error ? { type: 'error', message: xml.error, raw: rawText } : call(xml.name, xml.args, rawText);

  // ── Any JSON object with a known tool name (e.g. in a ```json block) ──────
  if (/["'](?:name|tool|function)["']\s*:\s*["'][\w_]+["']/.test(text)) {
    const anyCall = asCall(extractLargestJsonObject(text), rawText, true);
    if (anyCall) return anyCall;
  }

  // ── Python-style call in a code block:  ```read_file(path="a.js")``` ──────
  const funcMatch = text.match(/```\w*\s*([\w_]+)\(([^)]*)\)\s*```/);
  if (funcMatch && isTool(funcMatch[1])) {
    const args  = {};
    const argRe = /(\w+)\s*=\s*(?:"([^"]*?)"|'([^']*?)'|(\d+(?:\.\d+)?)|(\btrue\b|\bfalse\b))/g;
    let   m;
    while ((m = argRe.exec(funcMatch[2])) !== null) {
      const key = m[1];
      if      (m[2] !== undefined) args[key] = m[2];
      else if (m[3] !== undefined) args[key] = m[3];
      else if (m[4] !== undefined) args[key] = parseFloat(m[4]);
      else if (m[5] !== undefined) args[key] = m[5] === 'true';
    }
    if (Object.keys(args).length > 0) return call(funcMatch[1], args, rawText);
  }

  // ── No tool call detected — final prose response ──────────────────────────
  return { type: 'final', content: text, raw: rawText };
}

// ─────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────

/** Args of a parsed tool object; if the model flattened them next to "name", use those */
function argsOf(o) {
  const a = o.args || o.arguments || o.parameters || o.input;
  if (a) return a;
  const { name, tool, function: fn, ...rest } = o;
  return rest;
}

/**
 * <tool_call name="x">{json}</tool_call>, <tool_call><name>x</name><args|arguments|parameters|input>{json}</…></tool_call>,
 * <tool_call><function=x><parameter=k>v</parameter></function></tool_call> or <tool_call>{"name": …}</tool_call>.
 * Returns {name, args}, {error} or null when there is no closed <tool_call> element.
 */
function parseXmlCall(text) {
  const m = text.match(/<tool_call\b([^>]*)>([\s\S]*?)<\/tool_call>/i);
  if (!m) return null;
  const [, attrs, inner] = m;
  const tag = names => inner.match(new RegExp(`<(${names})>([\\s\\S]*?)</\\1>`, 'i'))?.[2].trim();
  const name = attrs.match(/\bname\s*=\s*["']([\w.-]+)["']/i)?.[1] || tag('name|tool_name|tool|function') ||
               inner.match(/<function=([\w.-]+)>/i)?.[1];
  if (!name) return asCall(extractLargestJsonObject(stripCodeFences(inner.trim())), text, true) ?? null;

  const argsText = tag('args|arguments|parameters|input') ?? (/<parameter=/.test(inner) ? null : inner.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, '').trim());
  if (argsText === null) {
    const args = {};
    for (const p of inner.matchAll(/<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/gi)) args[p[1]] = p[2].trim();
    return { name, args };
  }
  if (!argsText) return { name, args: {} };
  const args = parseJson(stripCodeFences(argsText));
  return args && typeof args === 'object' ? { name, args } : { error: `Tool "${name}" returned invalid JSON\nRaw input: ${argsText.slice(0, 200)}` };
}

// Opening tag of a DSML parameter (name, other attributes). The second branch accepts a tag that lost `parameter name="`.
const DSML_PARAM  = '(?:parameter\\s+name="|DSML[｜|\\s]*)([\\w.-]+)"([^>]*)>';
const DSML_INVOKE = /invoke\s+name="/i;

/** Parse DeepSeek-native DSML invoke/parameter markup. Returns {name,args}, {error} or null. */
function parseDsml(text) {
  const inv = text.match(/DSML[^>]*?invoke\s+name="([\w.-]+)"\s*>([\s\S]*)/i);
  if (!inv) return null;
  const name = inv[1];
  // "args" holds the whole argument set, unless the tool declares a parameter of that name
  const wrapsArgs = key => key === 'args' && !(isTool(name) && TOOLS[name].parameters?.args);

  const args = {};
  const re   = new RegExp(DSML_PARAM + '([\\s\\S]*?)<\\/[^>]*parameter>', 'gi');
  let rest = inv[2], end = 0, m;
  while ((m = re.exec(rest)) !== null) {
    // Stop at the next invoke. Only the gap is tested: a file's content may itself contain invoke markup.
    if (DSML_INVOKE.test(rest.slice(end, m.index))) { rest = rest.slice(0, m.index); break; }
    end = re.lastIndex;
    const [, key, attrs, body] = m;
    if (wrapsArgs(key)) return parseDsmlArgs(name, body);
    const isString = /string="true"/i.test(attrs);
    let val = body;
    if (!isString) { try { val = JSON.parse(body); } catch { val = body.trim(); } }
    // A single "args" parameter holding a JSON object is the whole argument set
    if (key === 'args' && val && typeof val === 'object' && !Array.isArray(val)) return { name, args: val };
    args[key] = val;
  }
  // Fallback: closing tags mangled by the DOM — take the first JSON object after the invoke
  if (!Object.keys(args).length) {
    const obj = extractLargestJsonObject(rest);
    if (obj) return { name, args: obj.args && typeof obj.args === 'object' ? obj.args : obj };
  }
  // Last resort: "name=..." parameters whose value runs up to the next tag / DSML marker
  const loose = new RegExp(DSML_PARAM + '([\\s\\S]*?)(?=\\s*(?:<|[|｜]?\\s*DSML|$))', 'gi');
  end = 0;
  if (!Object.keys(args).length) while ((m = loose.exec(rest)) !== null) {
    if (DSML_INVOKE.test(rest.slice(end, m.index))) break;
    end = loose.lastIndex;
    const [, key, , body] = m;
    if (wrapsArgs(key)) return parseDsmlArgs(name, body);
    if (body.trim()) args[key] = body.trim();
  }
  return { name, args };
}

/**
 * Body of a DSML "args" parameter → {name, args}, or {error}. These arguments can end up
 * in a shell, so anything ambiguous is an error rather than a guess.
 */
function parseDsmlArgs(name, body) {
  let json = body.trim() || '{}';
  const { end } = scanObject(json, 0);
  if (end > 0 && /^[}\s]*$/.test(json.slice(end))) json = json.slice(0, end); // surplus closing braces

  // \| can only mean a literal backslash, but next to it \n or \b may have been meant
  // literally too. So backslashes are doubled only when no other escape could be either.
  const escapes = json.match(/\\[\s\S]/g) || [];
  const invalid = e => !'"\\/bfnrtu'.includes(e[1]);
  if (escapes.some(invalid) && escapes.every(e => e === '\\"' || invalid(e))) json = json.replace(/\\([^"])/g, '\\\\$1');

  // Not parseJson: its quote swapping can change shell quoting
  const args = attemptJsonFix(json);
  if (args && typeof args === 'object' && !Array.isArray(args)) return { name, args };

  let reason = 'it is not a JSON object';
  try { JSON.parse(body); } catch (e) { reason = e.message; }
  return {
    error: `The DSML call to "${name}" was not executed: its "args" parameter is not valid JSON (${reason}). ` +
      'Inside a JSON string write " as \\", \\ as \\\\ and a newline as \\n. ' +
      `Resend it without DSML markup, as one \`\`\`tool_call block: {"name": "${name}", "args": {...}}\n` +
      `Content: ${body.slice(0, 300)}`,
  };
}

/** Strip ```json ... ``` or ``` ... ``` fences */
function stripCodeFences(str) {
  return str
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

/** Remove DeepSeek R1 thinking blocks */
function stripThinkingBlocks(text) {
  return text
    .replace(/<think>[\s\S]*?<\/think>\n?/gi, '')
    .replace(/^Thinking\.{0,3}\n[\s\S]*?\n\n/m, '')
    .trim();
}

/** Attempt to fix common LLM JSON mistakes */
function attemptJsonFix(str) {
  try {
    let fixed = '', inString = false, escaped = false, previous = '';
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        fixed += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') { inString = false; previous = '"'; }
        continue;
      }
      if (ch === '"') { inString = true; fixed += ch; continue; }
      if (ch === ',' && /^\s*[}\]]/.test(str.slice(i + 1))) continue;
      if ((previous === '{' || previous === ',') && /\w/.test(ch)) {
        const key = str.slice(i).match(/^(\w+)(?=\s*:)/);
        if (key) {
          fixed += JSON.stringify(key[1]);
          i += key[1].length - 1;
          previous = '"';
          continue;
        }
      }
      fixed += ch;
      if (!/\s/.test(ch)) previous = ch;
    }
    return JSON.parse(fixed);
  } catch {
    return null;
  }
}

/**
 * Scan the JSON object starting at text[i] ('{'), skipping braces and backticks inside
 * strings. Returns { end, inStr }: end is the index just past its closing '}', or -1 if
 * the text runs out first; inStr tells whether it ran out inside a string.
 */
function scanObject(text, i) {
  let depth = 0, inStr = false, escape = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (escape)           escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"')  inStr = false;
    }
    else if (ch === '"')    inStr = true;
    else if (ch === '{')    depth++;
    else if (ch === '}' && --depth === 0) return { end: j + 1, inStr: false };
  }
  return { end: -1, inStr };
}

/**
 * The ```tool_call block → { body } or { incomplete: true }; null if there is none.
 * The JSON is scanned rather than regex-matched up to the next ```, because a file's
 * content may itself contain ``` (e.g. README code blocks) inside a JSON string.
 */
function toolCallFence(text) {
  const open = /```tool_call\s*/i.exec(text);
  if (!open) return null;
  const start = open.index + open[0].length;
  if (text[start] === '{') {
    const { end, inStr } = scanObject(text, start);
    if (end > 0) return { body: text.slice(start, end) };
    if (inStr)   return { incomplete: true };
  }
  // Not a balanced object: take it up to the closing fence (malformed JSON → real error)
  const close = text.indexOf('```', start);
  return close < 0 ? { incomplete: true } : { body: text.slice(start, close).trim() };
}

/**
 * True if the text (from its first '{') ends inside an unterminated JSON string.
 * This is the signature of a response scraped while the model was still streaming
 * a large string value (e.g. a file's content) — distinct from complete-but-malformed
 * JSON like `{nope`, which is never inside an open string.
 */
function endsInUnterminatedString(str) {
  const start = str.indexOf('{');
  return start >= 0 && scanObject(str, start).inStr;
}

/**
 * True if `text` looks like a tool call that was captured mid-stream (incomplete):
 *   - a ```tool_call fence whose JSON / closing fence hasn't arrived yet, or
 *   - a tool-call object whose JSON ends inside an unterminated string.
 */
function looksIncompleteToolCall(text) {
  if (toolCallFence(text)?.incomplete) return true;
  return /["'](?:name|tool|function)["']\s*:/.test(text) && endsInUnterminatedString(text);
}

/** A "final" text that still contains tool-call markup the parser could not use (garbled by the DOM) */
function looksLikeToolCall(text) {
  return /```tool_call|<tool_call\b|DSML|^\s*tool_call\s*$/im.test(text) ||
    /["'](?:name|tool|function)["']\s*:\s*["']([\w]+)["']/.test(text) && Object.keys(TOOLS).some(n => text.includes(`"${n}"`));
}

/** The largest valid JSON object in a string (string-aware brace matching, not regex). */
function extractLargestJsonObject(text) {
  let best = null, bestLen = 0;
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    const { end } = scanObject(text, i);
    if (end - i <= bestLen) continue;
    const parsed = parseJson(text.slice(i, end));
    if (parsed) { best = parsed; bestLen = end - i; }
  }
  return best;
}

/** Prose the model wrote before its tool call (its running commentary). */
function extractCommentary(rawText) {
  const text = stripThinkingBlocks(rawText);
  const m = text.match(/(^|\n)[ \t]*(```tool_call|tool_call[ \t]*\n|[<｜|\s]*DSML|```(?:json)?\s*\n?\s*\{\s*"name")/i);
  return (m ? text.slice(0, m.index) : '').trim();
}

module.exports = {
  parseResponse,
  extractCommentary,
  stripThinkingBlocks,
  looksIncompleteToolCall,
  looksLikeToolCall,
  endsInUnterminatedString,
};
