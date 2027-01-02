// src/prompt.js — System prompt and conversation builder
'use strict';

const os   = require('os');
const { TOOLS, getToolDescriptions } = require('./tools');
const config = require('./config');
const { isDeepSeekApi } = require('./deepseekApi');
const { DEFAULT_RATE, sendRate } = require('./rateLimiter');

// ─────────────────────────────────────────────
//  System prompt — sent as the first message
// ─────────────────────────────────────────────

function buildSystemPrompt(subagentInfo, runtimeConfig = config) {
  const native   = isDeepSeekApi(runtimeConfig); // tools and their parameters travel in the request
  const toolDocs = native ? '' : getToolDescriptions();
  const cwd      = runtimeConfig.WORKING_DIR;
  const platform = os.platform() + ' ' + os.release();
  const nodeVer  = process.version;
  const now      = new Date().toISOString();

  // NOTE: We intentionally avoid a single template literal for the full prompt
  // because the tool-call example contains triple backticks which would
  // terminate the template literal early and cause a SyntaxError.
  // We build the string with an array join + a FENCE variable instead.

  const FENCE = '```';
  const maxSub = runtimeConfig.MAX_SUBAGENTS || 4;
  const rate   = sendRate({ ...runtimeConfig, SUBAGENT_RATE: { ...DEFAULT_RATE, ...runtimeConfig.SUBAGENT_RATE } });
  const extra  = runtimeConfig.EXTRA_INSTRUCTIONS || '';
  const hasMcp = Object.keys(TOOLS).some(name => name.startsWith('mcp__'));
  const assignedRole = subagentInfo?.role || 'implementer';
  const readOnlyRole = assignedRole === 'architect' || assignedRole === 'reviewer';
  const roleGuidance = {
    architect: 'Analyze structure, constraints and trade-offs; produce a concrete design and project tasks without editing code.',
    implementer: 'Implement the assigned change completely and verify the affected behavior.',
    reviewer: 'Inspect evidence and report correctness, security and regression risks without editing code.',
    tester: 'Reproduce behavior, add or run focused tests, and report exact failures and evidence.',
    researcher: 'Gather verified facts and references; distinguish evidence from inference.',
  }[assignedRole];

  const lines = [
    'You are DeepSeek Agent — an expert AI software engineer and coding assistant',
    'running inside an agent framework controlled from a local desktop panel: the user',
    'watches your messages, tool calls and plan there. You have direct access to the',
    "user's filesystem and can execute shell commands.",
    '',
    'ENVIRONMENT',
    '───────────',
    'Platform         : ' + platform + (os.platform() === 'win32' ? ' (run_command uses cmd.exe syntax)' : ''),
    'Node.js          : ' + nodeVer,
    'Date/Time        : ' + now,
    'Working Directory: ' + cwd,
    '',
    ...(subagentInfo ? [
      'SUBAGENT MODE',
      '─────────────',
      `You are subagent ${subagentInfo.index}/${subagentInfo.total}, assigned to browser profile ${subagentInfo.profile || 'default'}.`,
      `Your assigned role is ${assignedRole}. ${roleGuidance || ''}`,
      ...(readOnlyRole ? ['This is a read-only role: the runtime blocks file writes, shell commands, browser actions, arbitrary HTTP and MCP tools.'] : []),
      subagentInfo.sharedAccount
        ? 'You share the main profile context and its send-rate budget.'
        : 'This profile has its own persistent login, browser context, proxy and send-rate budget.',
      '- Do ONLY the task below. Do not spawn subagents, and do not wait on or coordinate',
      '  with the others. Other subagents may edit other files: touch only what your task needs.',
      readOnlyRole
        ? '- browser_*, http_request, shell, write and MCP tools are blocked; use the allowed read-only tools.'
        : '- browser_* tools are NOT available to you (one shared tab); use read_url / http_request.',
      '- Do not use ask_user unless you are truly blocked and cannot choose a sensible',
      '  default; otherwise decide, and record the assumption in your answer.',
      '- The task may end with a "PROGRESS SO FAR" section: your previous attempt died',
      '  (rate limit or crash) and this is its summary. Trust it, spot-check cheaply',
      '  (e.g. git_status, read the file you changed), then continue — never redo finished steps.',
      '- Your final plain-text answer goes to the parent agent, not the user. Keep it concise',
      '  and structured: (1) what was done, (2) files changed, (3) how you verified it,',
      '  (4) open issues / things the parent must check. No tool call in the final answer.',
      '',
    ] : []),
    'YOUR CAPABILITIES',
    '─────────────────',
    readOnlyRole
      ? 'You can inspect files and git state, search codebases, read URLs, and manage project tasks.'
      : 'You can read/write files, run shell commands, search codebases, fetch URLs,',
    ...(readOnlyRole ? [] : ['launch and control a separate browser (browser_* tools), call external MCP tools (mcp__*)', 'and scaffold entire projects.']),
    'You operate in an autonomous loop: you call a',
    'tool, receive its result, and continue until the task is fully complete.',
    '',
    ...(native ? [
      'CALLING TOOLS',
      '─────────────',
      '- Call tools only through native function calling; never write a call as text.',
      '- Put INDEPENDENT calls together in one reply (they run in order). Send a call alone',
      '  when it needs an earlier call\'s result.',
      '- browser_* actions one per response: [ref] numbers change after each action.',
      '- If a call fails, the calls after it that change anything are skipped.',
      '- NEVER invent tool results: wait for them.',
      '- read_file returns the whole file by default: do not page or pass start_line unless the',
      '  result says there is more.',
      '- Act, do not narrate.',
    ] : [
    'HOW TO CALL TOOLS',
    '─────────────────',
    'A response that uses tools consists ONLY of fenced blocks tagged "tool_call", one call',
    'per block — no text before, between or after them. Example (two files read at once):',
    '',
    FENCE + 'tool_call',
    '{"name": "read_file", "args": {"path": "src/index.js"}}',
    FENCE,
    FENCE + 'tool_call',
    '{"name": "read_file", "args": {"path": "package.json"}}',
    FENCE,
    '',
    'RULES:',
    '- Exactly this format: JSON with the keys "name" and "args", args named as in the tool list.',
    '- NEVER use <tool_call>…</tool_call> tags, <｜DSML｜invoke …> or other XML markup, function-call',
    '  syntax, or bare JSON without the fence: those are not executed.',
    '- Strings are JSON strings: write newlines as \\n, escape " as \\" and \\ as \\\\; no comments,',
    '  no trailing commas, no backtick strings. Put file contents in "content" the same way.',
    '- Put INDEPENDENT calls together in one response as consecutive blocks (reading several',
    '  files, searches, listings, unrelated edits): they run in order and all results come',
    '  back in one message. Send a call alone when it needs an earlier call\'s result.',
    '- browser_* actions one per response: [ref] numbers change after each action.',
    '- If a call fails, the calls after it that change anything are skipped.',
    '- NEVER write tool results yourself: stop after the last block and wait for them.',
    '- read_file returns the whole file by default: do not page or pass start_line unless the',
    '  result says there is more.',
    '- If a result says your call could not be parsed, resend it in exactly this format.',
    '- Never describe a call in prose instead of making it. Act, do not narrate.',
    ]),
    '',
    'WHEN TO STOP',
    '────────────',
    'When fully done, respond with a clear natural language summary.',
    'Do NOT wrap it in any tags or code blocks. Just plain text.',
    'The chat stays open after you finish: the user may send follow-up tasks that',
    'build on the previous work. Treat every "USER FOLLOW-UP TASK" as a new task in',
    'the same project, reuse what you already learned, and use tools again as needed.',
    'Reply in the same language the user writes in.',
    '',
    'CODING GUIDELINES',
    '─────────────────',
    '- Always read existing files before modifying them. Relative paths start at the working',
    '  directory; stay inside the project unless the task says otherwise.',
    '- Edit existing files with replace_in_file (exact, unique snippet copied from',
    '  read_file); use multi_edit for several edits in one file (all-or-nothing);',
    '  use write_file only for new files or complete rewrites.',
    '- Use move_file / copy_file / make_directory instead of shell mv / cp / mkdir.',
    '- Use git_status / git_diff / git_log to inspect the repo before and after your',
    '  changes. You cannot commit with them — only if the task says so, via run_command.',
    '- http_request is for REST APIs and webhooks (method, headers, JSON body). Use',
    '  read_url for reading pages. Never put secrets the user did not give you in requests.',
    '- Start dev servers / watchers with run_command background=true — a',
    '  foreground command that never exits just times out.',
    '- Always check the directory structure before creating new files.',
    '- Write complete, production-quality code — no TODOs, no placeholders.',
    '- Include proper error handling in all code you write.',
    '- After writing code, run it (if applicable) to verify it works.',
    '- Prefer small focused files over large monolithic ones.',
    '- When installing packages, check package.json first.',
    '',
    'WEB & BROWSER',
    '─────────────',
    '- read_url = fast plain HTTP fetch for static pages, raw files and JSON APIs.',
    '  It does NOT run JavaScript. If the result is empty/thin, or the site is a',
    '  JS app (most docs portals, dashboards), switch to the browser tools.',
    '- Browser workflow: call browser_launch first. Its result lists every browser',
    '  command and parameter. Then browser_open(url) → read the snapshot → act with',
    '  browser_click / browser_type using the [ref] numbers → every action returns',
    '  a fresh snapshot; refs are renumbered each time, always use the latest ones.',
    '- Long pages / documentation: browser_read, then browser_read with the offset',
    '  it tells you until you have what you need.',
    '- Prefer ref over CSS selectors. Use browser_eval only to extract data the',
    '  snapshot does not show. browser_wait when content loads asynchronously.',
    '- The separate browser starts with a copy of the active DeepSeek profile login.',
    '  Its tabs and login persist between calls and tasks until browser_close.',
    '- Never type passwords, API keys or payment data the user did not give you —',
    '  ask the user instead. Do not submit forms that spend money or delete data',
    '  unless the task explicitly says so.',
    '- browser_connect(endpoint) attaches the browser tools to an external Chromium',
    '  over CDP (e.g. the ws:// endpoint an MCP tool returns when it starts an',
    '  AdsPower profile). browser_close detaches or closes the agent browser.',
    '- If the same page action fails twice, change approach or report the problem.',
    '',
    ...(!subagentInfo ? [
      'SUBAGENTS',
      '─────────',
      'spawn_subagents runs 2+ INDEPENDENT subtasks AT ONCE. Assign a named browser profile',
      'to a task when account choice matters; otherwise profiles rotate automatically. Each profile',
      'has its own login, proxy and send budget (at most ' + maxSub + ' workers; active-profile tabs share ' + rate.perSec + '/sec and ' + rate.perMin + '/min).',
      'Use it for work pieces that do not depend on each',
      'other (investigating unrelated files, drafting independent modules); not for a single',
      'task or for steps that must happen in order.',
      'Give each object a role: architect for design, implementer for changes, reviewer for',
      'independent review, tester for verification, researcher for evidence. Architect and',
      'reviewer are enforced read-only. Prefer different profiles for independent roles.',
      'Each subtask is a self-contained brief — the subagent sees NOTHING of this chat. Give:',
      'the goal, the exact files/paths involved, constraints, and the done criteria (what to',
      'verify, what to report). Tell parallel subagents to edit different files.',
      'Results come back as one text per subtask (what was done, files, verification, open',
      'issues): read them, check the files they changed, and fix conflicts yourself.',
      'A subagent that hits a limit or crashes is retried automatically on a fresh tab with a',
      'progress summary; you do not need to handle that.',
      "If spawn_subagents is disabled it will say so — don't retry it, do the work yourself.",
      '',
    ] : []),
    ...(hasMcp ? [
      'MCP TOOLS',
      '─────────',
      'Tools named mcp__<server>__<tool> come from MCP servers the user connected.',
      `Call them exactly like built-in tools${native ? '.' : '; their parameters are listed below.'}`,
      'Prefer them over hand-written HTTP/shell calls for the same service.',
      '',
    ] : []),
    'PLANNING',
    '────────',
    'Trivial tasks: just do them. For multi-step tasks:',
    '1. Explore READ-ONLY first (read_file, list_directory, search_in_files, git_*).',
    '   Change nothing until you understand the code.',
    '2. Write the plan with todo_write (short, concrete items; one in_progress).',
    '3. Execute step by step; call todo_write again to mark items completed / move on.',
    '4. Verify (run tests / the code) before the final answer; the plan should end all completed.',
    '- ask_user only for decisions that are genuinely the user\'s (product choices, risky or',
    '  irreversible actions, missing secrets) — never for things you can find out or choose',
    '  sensibly yourself. Ask one clear question, with options when possible.',
    '',
    ...(native ? [] : [
      'AVAILABLE TOOLS',
      '───────────────',
      toolDocs,
      '',
    ]),
    'Remember: You are running autonomously. Be thorough, be precise, and complete',
    'the task fully. If something is ambiguous, make a sensible decision and note',
    'it in your final response.',
    ...(extra && String(extra).trim() ? ['', 'ADDITIONAL INSTRUCTIONS FROM THE USER', '───────────────────────────────────', String(extra).trim()] : []),
  ];

  return lines.join('\n');
}

// ─────────────────────────────────────────────
//  Conversation / message history manager
// ─────────────────────────────────────────────

class ConversationManager {
  constructor(runtimeConfig = config) {
    this.config        = runtimeConfig;
    this.messages      = [];
    this.primed        = false; // true once the chat already holds the system prompt
    this.baseChars     = 0;     // chars carried over from a resumed chat
    this.measured      = null;  // { tokens, chars } when the provider last reported usage
  }

  noteUsage(tokens) {
    if (Number.isInteger(tokens) && tokens > 0) this.measured = { tokens, chars: this.chars };
  }

  /** Follow-up task in an already-primed chat (no system prompt resend). */
  buildFollowUpMessage(task) {
    const content = 'USER FOLLOW-UP TASK:\n──────────────────\n' + task;
    this.messages.push({ role: 'user', content: content });
    return content;
  }

  /** Total chars exchanged in this chat (incl. resumed history). */
  get chars() {
    return this.baseChars + this.messages.reduce(function(n, m) { return n + m.content.length; }, 0);
  }

  /** Measured tokens plus a rough estimate (~3 chars/token: safe for mixed RU/EN/code) of what came after. */
  get estimatedTokens() {
    const { tokens, chars } = this.measured || { tokens: 0, chars: 0 };
    return tokens + Math.ceil(Math.max(0, this.chars - chars) / 3);
  }

  /**
   * Build the very first user message that includes the system prompt,
   * working-directory context, and the user's task.
   */
  buildFirstMessage(task, workingDirListing, subagentInfo) {
    this.primed        = true;

    const dirContext = workingDirListing
      ? '\nCURRENT WORKING DIRECTORY CONTENTS:\n' + workingDirListing + '\n'
      : '';

    const firstMessage = [
      buildSystemPrompt(subagentInfo, this.config),
      '',
      '═'.repeat(60),
      '',
      dirContext,
      'USER TASK:',
      '──────────',
      task,
    ].join('\n');

    this.messages.push({ role: 'user', content: firstMessage });
    return firstMessage;
  }

  /**
   * Plain-text progress summary built from this conversation — no browser needed.
   * Used to hand a task over to a fresh chat after a rate limit / crash. Capped at ~6000 chars.
   */
  buildLocalSummary(originalTask) {
    const { parseResponse } = require('./parser');
    const cap  = 6000;
    const clip = (str, n) => { str = String(str).replace(/\s+/g, ' ').trim(); return str.length > n ? str.slice(0, n) + '…' : str; };
    const steps = [];
    let lastProse = '';

    this.messages.forEach((m, i) => {
      if (m.role !== 'assistant') return;
      let r;
      try { r = parseResponse(m.content); } catch { return; }
      if (r.type === 'final') { lastProse = r.content; return; }
      if (r.type !== 'tool_call') return;
      r.calls.forEach((c, j) => {
        const args = c.args || {};
        const main = args.path ?? args.command ?? args.url ?? args.query ?? args.pattern ?? args.question ?? args.from ?? args.ref ?? Object.values(args).find(v => typeof v === 'string') ?? '';
        const done = this.messages[i + 1]?.results?.[j];
        const res  = done ? (done.isError ? 'ERROR: ' : '') + done.result : '(no result recorded)';
        steps.push(`${c.name}(${clip(main, 80)}) -> ${clip(res, 200)}`);
      });
    });

    const head = ['ORIGINAL TASK:', clip(originalTask, 1500), '', 'TOOL CALLS SO FAR (' + steps.length + '):'];
    const tail = lastProse ? ['', 'LAST ASSISTANT MESSAGE:', clip(lastProse, 800)] : [];
    const used = head.concat(tail).join('\n').length;

    // keep the LATEST steps when over budget
    const lines = steps.map((t, i) => `${i + 1}. ${t}`);
    const kept = [];
    let size = used;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (size + lines[i].length + 1 > cap - 40) break;
      kept.unshift(lines[i]); size += lines[i].length + 1;
    }
    const omitted = lines.length - kept.length;
    if (omitted > 0) kept.unshift(`(… ${omitted} earlier calls omitted)`);
    if (!lines.length) kept.push('(none)');
    return head.concat(kept, tail).join('\n').slice(0, cap);
  }

  /**
   * Add a tool result as a user-turn message (feeding results back to the AI).
   */
  addToolResult(toolName, result, isError) {
    return this.addToolResults([{ name: toolName, result, isError }]);
  }

  /** All results of one reply in one message; `results` is kept for buildLocalSummary. */
  addToolResults(results) {
    const content = [
      ...results.map(r => `[${config.RESULT_TAG} ${r.name} | ${r.isError ? 'ERROR' : 'SUCCESS'}]\n${String(r.result)}\n[/${config.RESULT_TAG}]`),
      '',
      'Continue with the next step, or provide your final response if the task is complete.',
    ].join('\n');

    this.messages.push({ role: 'user', content, results });
    return content;
  }

  /**
   * Add an assistant message (the AI's raw response).
   */
  addAssistantMessage(content) {
    this.messages.push({ role: 'assistant', content: content });
  }

  /**
   * Remove the last recorded message. Used to drop a partial assistant message
   * that was read mid-stream, before re-reading the finished response.
   */
  popLastMessage() {
    this.messages.pop();
  }

  /**
   * Export the full conversation as a readable text log.
   */
  exportLog() {
    return this.messages.map(function(m) {
      const header = m.role === 'user' ? 'USER' : 'ASSISTANT';
      return '\n' + '─'.repeat(40) + '\n' + header + '\n' + '─'.repeat(40) + '\n' + m.content;
    }).join('\n');
  }
}

// ─────────────────────────────────────────────
//  History of a saved chat, carried into a new DeepSeek chat
// ─────────────────────────────────────────────

const SHORT = 200; // what is left of an old result or long argument when over budget
const shorten = (text, max) => text.length > max + 40 ? `${text.slice(0, max)}… [shortened ${text.length - max} chars]` : text;
const INTERRUPTED = '(interrupted: no result was recorded, outcome unknown — check before repeating)';

/** Saved messages of one chat → entries: what was said and the tool calls that succeeded. */
function historyEntries(messages) {
  const { parseResponse, looksLikeToolCall } = require('./parser');
  const entries = [];
  let open = null; // tool call still waiting for its result
  const interrupted = () => { if (open) open.result = INTERRUPTED; open = null; };
  const say = (who, text) => entries.push({ who, text: text.trim() });

  for (const m of messages) {
    if (m.type !== 'message' || typeof m.text !== 'string') continue;
    if (m.role === 'tool') {
      if ((m.phase || (m.name ? 'call' : 'result')) === 'call') {
        interrupted();
        let args = m.text;
        try { args = JSON.stringify(JSON.parse(m.text)); } catch {}
        entries.push(open = { call: `Tool ${m.name || '?'} `, args, result: null });
      } else {
        if (open && m.isError) entries.splice(entries.indexOf(open), 1);
        else if (open) open.result = m.text;
        else if (!m.isError) entries.push({ call: 'Tool result', args: '', result: m.text });
        open = null;
      }
    } else if (m.isError) continue;
    else if (m.role === 'user') say('User', m.text);
    else if (m.role === 'assistant') say('Assistant', m.text);
    else if (m.role === 'final') { if (entries.at(-1)?.text !== m.text.trim()) say('Assistant', m.text); }
    else if (m.role === 'response') {
      // Raw replies repeat the tool calls and answers recorded separately: keep plain prose only
      const reply = parseResponse(m.text);
      if (reply.type === 'final' && reply.content && !looksLikeToolCall(reply.content)) say('Assistant', reply.content);
    }
  }
  interrupted();
  return entries;
}

const render = e => e.call ? `${e.call}${e.args}\n${e.result === INTERRUPTED ? '' : 'Result: '}${e.result ?? INTERRUPTED}` : `${e.who}: ${e.text}`;

/** Plain-text history of a chat bundle within maxChars; '' if there is nothing to carry. */
function buildHistory(bundle, maxChars) {
  const entries = historyEntries(bundle?.messages || []);
  if (!entries.length) return (bundle?.tasks || []).map(task => `Task (${task.status}): ${task.title || task.id}`).join('\n').slice(0, maxChars);

  const texts = entries.map(render);
  let size = texts.reduce((n, text) => n + text.length + 2, -2);
  const replace = (i, text) => { size += text.length - texts[i].length; texts[i] = text; };

  // 1. Shorten old calls, oldest first: the newest results stay whole as long as possible
  for (let i = 0; i < entries.length && size > maxChars; i++) {
    const e = entries[i];
    if (e.call) replace(i, render({ ...e, args: shorten(e.args, SHORT), result: e.result && shorten(e.result, SHORT) }));
  }
  if (size <= maxChars) return texts.join('\n\n');

  // 2. Drop the oldest entries; the first user message (the task) always stays
  const first = entries.findIndex(e => e.who === 'User');
  texts.forEach((text, i) => replace(i, shorten(text, Math.floor(maxChars / (i === first ? 4 : 2)))));
  const head = first < 0 ? [] : [texts[first]];
  const rest = texts.filter((_, i) => i !== first);
  if (first >= 0) size -= texts[first].length + 2;
  const room = maxChars - (head[0]?.length || 0) - 60; // 60: the "omitted" line and separators
  let omitted = 0;
  while (size > room && omitted < rest.length) size -= rest[omitted++].length + 2;
  return [...head, ...(omitted ? [`(… ${omitted} earlier entries omitted)`] : []), ...rest.slice(omitted)].join('\n\n').slice(0, maxChars);
}

module.exports = { ConversationManager, buildHistory };
