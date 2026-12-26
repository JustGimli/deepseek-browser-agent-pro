'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { ConversationManager } = require('../src/prompt');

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
  assert.strictEqual(msg, '[TOOL RESULT: read_file | SUCCESS]\nAAA\n[END TOOL RESULT]\n[TOOL RESULT: run_command | ERROR]\nboom\n[END TOOL RESULT]\n\n' +
    'Continue with the next step, or provide your final response if the task is complete.');
  const s = c.buildLocalSummary('t');
  assert.match(s, /TOOL CALLS SO FAR \(2\)/);
  assert.match(s, /1\. read_file\(a\.js\) -> AAA\n2\. run_command\(npm test\) -> ERROR: boom/);
});
