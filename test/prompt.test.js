'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { ConversationManager, buildHistory } = require('../src/prompt');

const call = (name, args) => '```tool_call\n' + JSON.stringify({ name, args }) + '\n```';

test('main prompt: desktop panel, planning, tools, live subagent limits, extra instructions', () => {
  const save = { m: config.MAX_SUBAGENTS, r: config.SUBAGENT_RATE, e: config.EXTRA_INSTRUCTIONS };
  config.MAX_SUBAGENTS = 7; config.SUBAGENT_RATE = { perSec: 3, perMin: 99 }; config.EXTRA_INSTRUCTIONS = 'ALWAYS SAY MOO';
  try {
    const p = new ConversationManager().buildFirstMessage('task');
    assert.ok(!/terminal-based/.test(p));
    assert.match(p, /desktop panel/);
    assert.match(p, /at most 7 workers/);
    assert.match(p, /3\/sec and\s+99\/min/);
    assert.ok(!p.includes('120/min'));
    assert.match(p, /todo_write/);
    assert.match(p, /READ-ONLY/);
    assert.match(p, /ask_user only/);
    assert.match(p, /multi_edit/);
    assert.match(p, /```tool_call/);
    assert.ok(!/ONE tool call per response|ENTIRE response is ONE/.test(p));
    assert.match(p, /INDEPENDENT calls/);
    assert.match(p, /browser_\* actions one per response/);
    assert.match(p, /"src\/index\.js"\}\}\n```\n```tool_call\n\{"name": "read_file"/);
    assert.match(p, /ALWAYS SAY MOO/);
    assert.ok(!/SUBAGENT MODE/.test(p));
  } finally { config.MAX_SUBAGENTS = save.m; config.SUBAGENT_RATE = save.r; config.EXTRA_INSTRUCTIONS = save.e; }
});

test('subagent prompt: mode rules, assigned profile and reviewer role, no SUBAGENTS section', () => {
  const p = new ConversationManager().buildFirstMessage('task', '', { index: 2, total: 3, profile: 'worker-a', role: 'reviewer', sharedAccount: false });
  assert.match(p, /SUBAGENT MODE/);
  assert.match(p, /subagent 2\/3/);
  assert.match(p, /profile worker-a/);
  assert.match(p, /role is reviewer/i);
  assert.match(p, /read-only/i);
  assert.match(p, /own persistent login, browser context, proxy/);
  assert.match(p, /PROGRESS SO FAR/);
  assert.match(p, /files changed/);
  assert.match(p, /Do not spawn/);
  assert.match(p, /ask_user unless/);
  assert.ok(!/\nSUBAGENTS\n/.test(p));
});

test('buildLocalSummary: task, calls, results, last prose', () => {
  const c = new ConversationManager();
  c.buildFirstMessage('build it');
  c.addAssistantMessage(call('read_file', { path: 'a.js' }));
  c.addToolResult('read_file', 'x'.repeat(1000), false);
  c.addAssistantMessage(call('run_command', { command: 'npm test' }));
  c.addToolResult('run_command', 'boom', true);
  c.addAssistantMessage('Working on the fix next.');
  const s = c.buildLocalSummary('build it');
  assert.match(s, /ORIGINAL TASK:\nbuild it/);
  assert.match(s, /1\. read_file\(a\.js\) -> x{200}…/);
  assert.match(s, /2\. run_command\(npm test\) -> ERROR: boom/);
  assert.match(s, /LAST ASSISTANT MESSAGE:\nWorking on the fix next\./);
  assert.ok(!s.includes('x'.repeat(201)));
});

test('buildLocalSummary caps at 6000 chars and keeps the latest calls', () => {
  const c = new ConversationManager();
  for (let i = 1; i <= 200; i++) {
    c.addAssistantMessage(call('read_file', { path: `file${i}.js` }));
    c.addToolResult('read_file', 'y'.repeat(300), false);
  }
  const s = c.buildLocalSummary('t'.repeat(5000));
  assert.ok(s.length <= 6000);
  assert.match(s, /file200\.js/);
  assert.ok(!/file1\.js\)/.test(s));
  assert.match(s, /earlier calls omitted/);
  assert.match(new ConversationManager().buildLocalSummary('x'), /\(none\)/);
});

test('prompt: one fenced example, forbids DSML / <tool_call> formats, explains JSON escaping', () => {
  const p = new ConversationManager().buildFirstMessage('task');
  assert.match(p, /```tool_call\n\{"name": "read_file", "args": \{"path": "src\/index\.js"\}\}\n```/);
  assert.match(p, /NEVER use <tool_call>/);
  assert.match(p, /DSML/);
  assert.match(p, /newlines as \\n/);
  assert.match(p, /could not be parsed/);
});

test('subagent prompt: browser tools are off limits', () => {
  assert.match(new ConversationManager().buildFirstMessage('t', '', { index: 1, total: 2 }), /browser_\* tools are NOT available/);
});

test('addToolResults: one message; the summary lists every call of a reply', () => {
  const c = new ConversationManager();
  c.addAssistantMessage(call('read_file', { path: 'a.js' }) + '\n' + call('run_command', { command: 'npm test' }));
  const msg = c.addToolResults([{ name: 'read_file', result: 'AAA', isError: false }, { name: 'run_command', result: 'boom', isError: true }]);
  const tag = config.RESULT_TAG;
  assert.strictEqual(msg, `[${tag} read_file | SUCCESS]\nAAA\n[/${tag}]\n[${tag} run_command | ERROR]\nboom\n[/${tag}]\n\n` +
    'Continue with the next step, or provide your final response if the task is complete.');
  const s = c.buildLocalSummary('t');
  assert.match(s, /TOOL CALLS SO FAR \(2\)/);
  assert.match(s, /1\. read_file\(a\.js\) -> AAA\n2\. run_command\(npm test\) -> ERROR: boom/);
});

const msg = (role, text, extra) => ({ type: 'message', role, text, ...extra });
const toolCall = (name, args) => msg('tool', JSON.stringify(args, null, 2), { name, phase: 'call' });
const toolResult = (text, isError = false) => msg('tool', text, { isError, phase: 'result' });

test('buildHistory keeps successful actions and drops failures, prompts, logs and raw replies', () => {
  const history = buildHistory({ tasks: [], messages: [
    msg('user', 'Fix the bug'),
    msg('prompt', 'SECRET SYSTEM PROMPT'),
    msg('response', 'I will read.\n' + call('read_file', { path: 'a.js' })),
    msg('assistant', 'I will read.'),
    toolCall('read_file', { path: 'a.js' }), toolResult('CONTENT OF A'),
    toolCall('run_command', { command: 'boom' }), toolResult('Error: FAILED RUN', true),
    { type: 'log', level: 'error', text: 'LOG LINE' },
    msg('response', 'All fixed.'), msg('final', 'All fixed.'),
    toolCall('write_file', { path: 'b.js' }),
    toolCall('read_file', { path: 'c.js' }), toolResult('CONTENT OF C'),
    msg('tool', 'OLD RESULT WITHOUT PHASE'),
    msg('assistant', 'ERROR NOTE', { isError: true }),
    toolCall('git_status', {}),
  ] }, 100_000);
  assert.match(history, /Fix the bug[\s\S]*I will read\.[\s\S]*read_file \{"path":"a\.js"\}[\s\S]*CONTENT OF A/);
  assert.doesNotMatch(history, /SECRET|boom|FAILED RUN|LOG LINE|ERROR NOTE|```/);
  assert.equal(history.match(/All fixed\./g).length, 1);
  assert.equal(history.match(/I will read\./g).length, 1);
  assert.match(history, /write_file \{"path":"b\.js"\}\n\(interrupted[\s\S]*c\.js/);
  assert.match(history, /OLD RESULT WITHOUT PHASE[\s\S]*git_status \{\}\n\(interrupted/);
});

test('buildHistory falls back to the task list, and is empty when there is nothing', () => {
  assert.equal(buildHistory({ messages: [msg('prompt', 'x')], tasks: [{ status: 'done', title: 'Old job' }] }, 1000), 'Task (done): Old job');
  assert.equal(buildHistory({ messages: [], tasks: [] }, 1000), '');
  assert.equal(buildHistory(undefined, 1000), '');
});

test('buildHistory over budget shortens the oldest results first and keeps every call', () => {
  const messages = [msg('user', 'First task')];
  for (let i = 0; i < 4; i++) messages.push(toolCall('read_file', { path: `f${i}` }), toolResult(`r${i}:` + String(i).repeat(3000) + `:r${i}end`));
  const history = buildHistory({ messages }, 8000);
  assert.ok(history.length <= 8000);
  for (let i = 0; i < 4; i++) assert.match(history, new RegExp(`"f${i}"`));
  assert.doesNotMatch(history, /r0end|r1end/);
  assert.match(history, /:r2end/);
  assert.match(history, /:r3end/);
  assert.match(history, /shortened/);
});

test('buildHistory hard budget keeps the first task and never exceeds the limit', () => {
  const messages = [msg('user', 'First task')];
  for (let i = 0; i < 200; i++) messages.push(toolCall('write_file', { path: `f${i}`, content: 'z'.repeat(5000) }), toolResult('ok'));
  const history = buildHistory({ messages }, 3000);
  assert.ok(history.length <= 3000);
  assert.match(history, /^User: First task\n\n\(… \d+ earlier entries omitted\)/);
  assert.match(history, /f199/);
  assert.ok(buildHistory({ messages: [msg('user', 'q'.repeat(50_000)), msg('final', 'w'.repeat(50_000))] }, 3000).length <= 3000);
});

test('the DeepSeek API prompt relies on native calls; other prompts keep the text protocol', () => {
  const build = settings => new ConversationManager({ ...config, ...settings }).buildFirstMessage('task');
  const deepseek = build({ PROVIDER: 'api', API_BASE_URL: 'https://api.deepseek.com' });
  assert.match(deepseek, /CALLING TOOLS/);
  assert.match(deepseek, /native function calling/);
  assert.match(deepseek, /browser_\* actions one per response/);
  assert.match(deepseek, /CODING GUIDELINES/);
  assert.doesNotMatch(deepseek, /```tool_call|HOW TO CALL TOOLS|AVAILABLE TOOLS|### read_file/);
  const other = build({ PROVIDER: 'api', API_BASE_URL: 'https://api.openai.com/v1' });
  assert.match(other, /HOW TO CALL TOOLS[\s\S]*```tool_call[\s\S]*AVAILABLE TOOLS[\s\S]*### read_file/);
  assert.doesNotMatch(other, /CALLING TOOLS\n─|native function calling/);
});
