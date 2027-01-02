'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// history.json and profiles live under HOME: never the real one
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-agent-'));
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const Agent = require('../src/agent');
const Browser = require('../src/browser');
const config = require('../src/config');
const { TOOLS, registerTool } = require('../src/tools');
const { SubagentPool } = require('../src/subagents');
const { RateLimiter } = require('../src/rateLimiter');

test('a chat without a DeepSeek URL continues from its local messages in a fresh browser chat', async () => {
  const agent = new Agent();
  const sent = [];
  let newChats = 0;
  agent.browser = {
    newChat: async () => { newChats++; },
    sendMessage: async text => sent.push(text),
    waitForResponse: async () => 'Continued.',
    page: { url: () => '' },
  };
  await agent.resume({ id: 'chat-local', title: 'Local work' }, {
    messages: [{ type: 'message', role: 'user', text: 'Previous request' }, { type: 'message', role: 'final', text: 'Previous result' }],
    tasks: [],
  });
  assert.equal(newChats, 1);
  assert.equal(agent.chatId, 'chat-local');
  assert.equal(await agent.run('Continue the work'), 'Continued.');
  assert.match(sent[0], /Previous request.*Previous result.*Continue the work/s);
  assert.equal(agent._resumeContext, null);
});

test('resume refuses a saved chat when navigation stayed on another page', async () => {
  const agent = new Agent();
  agent.browser = { _navigate: async () => {}, page: { url: () => 'https://chat.deepseek.com/' } };
  await assert.rejects(agent.resume({ id: 'old', title: 'Old', url: 'https://chat.deepseek.com/a/chat/s/old' }), /Could not reopen/);
});

test('a saved chat that cannot be reopened continues from local history in a new chat', async t => {
  const { bus } = require('../src/events');
  const events = [];
  const onEvent = event => { if (event.type === 'chat') events.push(event); };
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  const agent = new Agent();
  const sent = [];
  let newChats = 0;
  agent.browser = { ...fakeBrowser(sent), newChat: async () => { newChats++; }, _navigate: async () => {}, page: { url: () => 'https://chat.deepseek.com/' } };
  assert.equal(await agent.resume({ id: 'chat-gone', title: 'Gone', profile: agent.profileName, url }, { messages: talk, tasks: [] }), true);
  assert.equal(newChats, 1);
  assert.ok(events.some(event => event.id === 'chat-gone' && event.url === null));
  await agent.run('продолжи');
  assert.match(sent[0], /LOCAL HISTORY OF THIS CHAT[\s\S]*Previous request[\s\S]*продолжи/);
});

test('a resumed chat sends the local history of successful actions', async () => {
  const agent = new Agent();
  const originalChatId = agent.chatId;
  const sent = [];
  agent.browser = fakeBrowser(sent);
  const bundle = { chat: { title: 'Original task' }, messages: [
    { type: 'message', role: 'user', text: 'Start here' },
    { type: 'message', role: 'prompt', text: 'Internal prompt' },
    { type: 'message', role: 'tool', phase: 'result', text: 'Error: unavailable', isError: true },
    { type: 'message', role: 'response', text: 'Read complete; next inspect file B' },
    { type: 'log', level: 'error', text: 'Browser failed' },
  ] };
  await agent.resume({ id: originalChatId, title: 'Original task' }, bundle);
  assert.equal(await agent.run('Продолжить'), 'Continued.');
  assert.equal(agent.chatId, originalChatId);
  assert.match(sent[0], /LOCAL HISTORY OF THIS CHAT[\s\S]*Start here[\s\S]*Read complete; next inspect file B[\s\S]*NEW USER MESSAGE:\nПродолжить/);
  assert.match(sent[0], /must not be redone|Do not redo/);
  assert.doesNotMatch(sent[0], /Internal prompt|Error: unavailable|Browser failed/);
  assert.equal(agent._resumeContext, null);
});

const talk = [{ type: 'message', role: 'user', text: 'Previous request' }, { type: 'message', role: 'final', text: 'Previous result' }];
const url = 'https://chat.deepseek.com/a/chat/s/old';

test("resume of another profile's chat opens a new chat, never its URL, and forgets that URL", async t => {
  const { bus } = require('../src/events');
  const historyFile = path.join(home, '.deepseek-agent', 'history.json');
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.writeFileSync(historyFile, JSON.stringify([{ id: 'chat-moved', url, profile: 'other', title: 'Moved' }]));
  const events = [];
  const onEvent = event => { if (event.type === 'chat') events.push(event); };
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  const agent = new Agent();
  const sent = [];
  let newChats = 0;
  agent.browser = { ...fakeBrowser(sent), newChat: async () => { newChats++; }, _navigate: async () => assert.fail("must not open another account's chat") };
  assert.equal(await agent.resume({ id: 'chat-moved', title: 'Moved', profile: 'other', url }, { messages: talk, tasks: [] }), true);
  assert.equal(newChats, 1);
  assert.equal(agent.chatId, 'chat-moved');
  assert.ok(events.some(event => event.id === 'chat-moved' && event.url === null && event.profile === agent.profileName));
  assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')), []);
  await agent.run('продолжи');
  assert.match(sent[0], /Previous request[\s\S]*Previous result[\s\S]*продолжи/);
  await assert.rejects(agent.resume({ id: 'x', title: 'X', profile: 'other', url }), /profile "other"/);
  assert.equal(newChats, 1, 'nothing to carry: no new chat');
});

test('resume in the same profile still opens the saved URL', async () => {
  const agent = new Agent();
  let opened;
  agent.browser = { _navigate: async to => { opened = to; }, page: { url: () => opened } };
  assert.equal(await agent.resume({ id: 'same', title: 'Same', profile: agent.profileName, url }, { messages: talk, tasks: [] }), false);
  assert.equal(opened, url);
  assert.equal(agent._resumeContext, null);
});

test('history.json keeps one entry per chat: a new URL replaces the old one', () => {
  const historyFile = path.join(home, '.deepseek-agent', 'history.json');
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.writeFileSync(historyFile, JSON.stringify([{ id: 'chat-twice', url, title: 'Old' }]));
  const agent = new Agent({ chatId: 'chat-twice' });
  agent.browser = { page: { url: () => url + '-new' } };
  agent._saveHistory();
  assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')).map(h => h.url), [url + '-new']);
});

test('a rate limit right after the transfer still carries the history to the next chat', async () => {
  const agent = new Agent({ runtimeConfig: { ...config, SUBAGENT_RETRY_DELAY: 0 } });
  const sent = [];
  let waits = 0;
  agent.browser = fakeBrowser(sent, async () => {
    if (++waits < 3) throw Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' });
    return 'Continued.';
  });
  await agent.resume({ id: 'chat-limited', title: 'Work' }, { messages: talk, tasks: [] });
  await agent.run('продолжи');
  assert.equal(sent.length, 3);
  for (const message of sent) assert.match(message, /Previous request[\s\S]*Previous result/);
  assert.ok(agent._history.length <= agent._historyBudget());
});

test('a long carried history never grows past the budget, keeping its start and newest part', () => {
  const agent = new Agent({ runtimeConfig: { ...config, CONTEXT_LIMIT: 4000 } });
  agent._history = 'FIRST TASK ' + 'x'.repeat(20_000) + ' NEWEST';
  const summary = agent.localSummary('Task');
  assert.ok(summary.length <= agent._historyBudget());
  assert.match(summary, /^FIRST TASK[\s\S]*TOOL CALLS SO FAR/);
  assert.match(summary, /NEWEST/);
});

test('a failed first send keeps the history for the next attempt', async () => {
  const agent = new Agent();
  const sent = [];
  let fail = true;
  agent.browser = { ...fakeBrowser(sent), sendMessage: async text => { if (fail) throw new Error('offline'); sent.push(text); } };
  await agent.resume({ id: 'chat-retry', title: 'Work' }, { messages: talk, tasks: [] });
  await assert.rejects(agent.run('go'), /offline/);
  fail = false;
  await agent.run('go again');
  assert.match(sent[0], /Previous request[\s\S]*Previous result[\s\S]*go again/);
});

test('a 230,000 character history is sent whole and does not roll over', async () => {
  const agent = new Agent({ runtimeConfig: { ...config, CONTEXT_LIMIT: 256_000 } });
  const sent = [];
  let newChats = 0;
  agent.browser = { ...fakeBrowser(sent), newChat: async () => { newChats++; } };
  agent._rollover = async () => assert.fail('must not roll over');
  const messages = [talk[0]];
  for (let i = 0; i < 23; i++) messages.push(
    { type: 'message', role: 'tool', phase: 'call', name: 'read_file', text: `{"path":"f${i}"}` },
    { type: 'message', role: 'tool', phase: 'result', text: `begin${i} ` + 'y'.repeat(10_000) + ` end${i}` });
  await agent.resume({ id: 'chat-big', title: 'Big' }, { messages, tasks: [] });
  await agent.run('продолжи');
  assert.equal(newChats, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].length > 230_000);
  for (let i = 0; i < 23; i++) assert.ok(sent[0].includes(`begin${i} `) && sent[0].includes(` end${i}`), `result ${i}`);
});

function fakeBrowser(sent, waitForResponse = async () => 'Continued.') {
  return { newChat: async () => {}, sendMessage: async text => sent.push(text), waitForResponse, page: { url: () => '' } };
}

test('paused subagent handoff keeps its role and parent link on another profile', async () => {
  const agent = new Agent();
  let spawnArgs, reservedProfiles;
  agent._subagentPool = {
    assignTasks: (specs, options) => { reservedProfiles = options.reservedProfiles; return [{ ...specs[0], profile: 'worker-free' }]; },
    spawn: async (...args) => { spawnArgs = args; return { chatId: 'continued-chat' }; },
  };
  const bundle = {
    chat: { profile: 'worker-limited' },
    tasks: [{ id: 'old-task', role: 'implementer', title: 'Inspect file B' }],
    links: [{ kind: 'spawn', from: 'parent-task', to: 'old-task' }],
    messages: [
      { type: 'message', role: 'user', text: 'Read file A' },
      { type: 'message', role: 'tool', text: 'Error: timeout', isError: true },
      { type: 'message', role: 'response', text: 'File B is next' },
    ],
  };
  const handoff = agent.continueSubagentFromHistory(bundle);
  assert.equal(handoff.profile, 'worker-free');
  assert.deepEqual(await handoff.completion, { chatId: 'continued-chat' });
  assert.equal(spawnArgs[4], 'worker-free');
  assert.equal(spawnArgs[5], 'parent-task');
  assert.equal(spawnArgs[6], 'implementer');
  assert.deepEqual(reservedProfiles, ['worker-limited']);
  assert.match(spawnArgs[0], /Read file A.*File B is next.*last unfinished action/s);
  assert.doesNotMatch(spawnArgs[0], /Error: timeout/);
});

test('rate-limit handoff keeps the current follow-up in the new chat', async () => {
  const agent = new Agent({ runtimeConfig: { ...config, SUBAGENT_RETRY_DELAY: 0 } });
  const sent = [];
  let responses = 0;
  agent.browser = {
    sendMessage: async text => sent.push(text),
    newChat: async () => {},
    waitForResponse: async () => {
      if (++responses === 2) throw Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' });
      return 'Done.';
    },
    page: { url: () => '' },
  };
  await agent.run('First task');
  await agent.run('Second request');
  assert.equal(sent.length, 3);
  assert.match(sent[2], /ORIGINAL TASK: First task.*LATEST MESSAGE TO RESPOND TO:\nSecond request/s);
});

test('context handoff removes the old chat only after the new chat answers', async t => {
  const { bus } = require('../src/events');
  const agent = new Agent();
  agent._ctrl = new AbortController();
  agent._chatTask = 'Original task';
  agent._taskId = 'original-step';
  const oldId = agent.chatId;
  const cleaned = [];
  const onEvent = event => { if (event.type === 'chat_cleanup') cleaned.push(event.id); };
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  agent.browser = { newChat: async () => {}, sendMessage: async () => { assert.deepEqual(cleaned, []); }, waitForResponse: async () => 'Done.', page: { url: () => '' } };
  await agent._newChatWith('Summary of completed work');
  assert.deepEqual(cleaned, []);
  await agent.run('Continue');
  assert.deepEqual(cleaned, [oldId]);
});

test('rate limit during context summary opens a fresh chat with local progress', async () => {
  const agent = new Agent();
  agent._ctrl = new AbortController();
  agent._chatTask = 'Inspect the project';
  agent._taskId = 'previous-step';
  const sent = [];
  let newChats = 0;
  agent.browser = {
    newChat: async () => { newChats++; },
    sendMessage: async text => { sent.push(text); },
    waitForResponse: async () => { throw Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' }); },
  };
  await agent._rollover('Continue after file B');
  assert.equal(newChats, 1);
  assert.equal(sent.length, 2, 'pending work is sent only to the new chat');
  assert.match(sent[1], /LOCAL|TOOL CALLS SO FAR/);
  assert.match(sent[1], /Continue after file B/);
});

test('a failed send to the new chat keeps the previous chat and its local history', async () => {
  const agent = new Agent();
  agent._ctrl = new AbortController();
  agent._chatTask = 'Inspect the project';
  agent._taskId = 'previous-step';
  agent.conversation.buildFollowUpMessage('Check file A');
  const previous = { chatId: agent.chatId, taskId: agent._taskId, history: agent.conversation };
  agent.browser = {
    newChat: async () => {},
    sendMessage: async () => { throw Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' }); },
  };
  await assert.rejects(agent._newChatWith('Local progress'), /rate limit/);
  assert.equal(agent.chatId, previous.chatId);
  assert.equal(agent._taskId, previous.taskId);
  assert.equal(agent.conversation, previous.history);
  assert.equal(agent._pendingCleanupChatId, undefined);
});

test('closing a subagent browser does not try to close the main browser pool', () => {
  const browser = {};
  const agent = new Agent({ browser, subagentInfo: { index: 1, total: 1 } });
  agent._running = true;
  agent._ctrl = new AbortController();
  assert.doesNotThrow(() => browser.onMainPageClosed());
  assert.equal(agent._ctrl.signal.aborted, true);
});

test('stop during a tool prevents feedback and further tool execution', async t => {
  const agent = new Agent();
  const sent = [];
  let calls = 0;
  agent.browser = {
    sendMessage: async msg => sent.push(msg),
    waitForResponse: async () => 'tool_call\n{"name":"audit_stop","args":{}}',
    page: { url: () => '' },
  };
  registerTool('audit_stop', { parameters: {}, execute: async () => { calls++; agent.stop(); throw new Error('cancelled'); } });
  t.after(() => delete TOOLS.audit_stop);
  assert.equal(await agent.run('test cancellation'), 'Stopped by user.');
  assert.equal(sent.length, 1);
  assert.equal(calls, 1);
  assert.equal(agent._running, false);
});

test('stop during rollover does not create a chat or send fallback messages', async t => {
  const oldLimit = config.CONTEXT_LIMIT;
  config.CONTEXT_LIMIT = 1;
  t.after(() => { config.CONTEXT_LIMIT = oldLimit; });
  const agent = new Agent();
  let sends = 0;
  agent.browser = {
    sendMessage: async () => { sends++; },
    waitForResponse: async () => { agent.stop(); return 'summary '.repeat(20); },
    newChat: async () => assert.fail('must not open a chat after stop'),
  };
  assert.equal(await agent.run('rollover cancellation'), 'Stopped by user.');
  assert.equal(sends, 1);
});

test('main agent exits a rate-limit wait when stopped', async () => {
  const agent = new Agent();
  agent.browser.rateLimiter = new RateLimiter({ perSec: 1, perMin: 1 });
  await agent.browser.rateLimiter.take();
  agent.browser._findInput = async () => assert.fail('cancelled request must never reach input');
  agent.browser._clickStop = async () => {};
  const run = agent.run('queued send');
  agent.stop();
  assert.equal(await run, 'Stopped by user.');
});

for (const phase of ['tool', 'rate limiter']) {
  test(`parent stop cancels a subagent during ${phase} and closes its tab`, async t => {
    const controller = new AbortController();
    let closed = false, sends = 0;
    const tab = new Browser();
    tab.page = { url: () => '', close: async () => { closed = true; } };
    tab._clickStop = async () => {};
    tab.rateLimiter = new RateLimiter({ perSec: 1, perMin: 1 });
    if (phase === 'rate limiter') {
      await tab.rateLimiter.take();
      tab._findInput = async () => assert.fail('must not send after parent stop');
    } else {
      tab.sendMessage = async () => { sends++; };
      tab.waitForResponse = async () => 'tool_call\n{"name":"audit_sub_stop","args":{}}';
      registerTool('audit_sub_stop', { parameters: {}, execute: async () => { controller.abort(); return 'cancelled'; } });
      t.after(() => delete TOOLS.audit_sub_stop);
    }
    const pool = new SubagentPool({ rateLimiter: tab.rateLimiter, openTab: async () => tab });
    const run = pool.spawn('test child cancellation', 0, 1, controller.signal);
    if (phase === 'rate limiter') {
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
    }
    assert.equal(await run, 'Stopped by user.');
    assert.equal(sends, phase === 'tool' ? 1 : 0);
    assert.equal(closed, true);
  });
}

test('a second run() while one is active is refused; messages typed during the last step are answered, not lost', async () => {
  const agent = new Agent();
  const sent = [];
  let replies = 0;
  agent.browser = {
    sendMessage: async msg => { sent.push(msg); },
    waitForResponse: async () => {
      if (replies++ === 0) agent.queue('also do B');
      return `answer ${replies}`;
    },
    page: { url: () => '' },
  };
  const first = agent.run('do A');
  await assert.rejects(agent.run('do A again'), /already running/);
  assert.equal(await first, 'answer 2');
  assert.equal(sent.length, 2);
  assert.match(sent[1], /also do B/);
});

test('run() refuses to start while the browser is not ready', async () => {
  const agent = new Agent();
  agent.ready = false;
  await assert.rejects(agent.run('x'), /not ready/);
  assert.equal(agent.busy, false);
});

test('new chat drops messages queued for the old one', async () => {
  const agent = new Agent();
  agent.browser = { newChat: async () => {} };
  agent._inbox.push('stale');
  await agent.newChat();
  assert.deepEqual(agent._inbox, []);
});

test('restarting the same profile reopens its chat without resetting the conversation', async () => {
  const agent = new Agent();
  const chatId = agent.chatId;
  const chatUrl = 'https://chat.deepseek.com/a/chat/s/existing';
  const opened = [];
  agent.browser = {
    chatUrl, abort: true, context: {}, page: { url: () => chatUrl },
    relaunch: async () => opened.push('relaunch'),
    _restoreChat: async () => { assert.equal(agent.browser.abort, false); opened.push(chatUrl); },
    newChat: async () => assert.fail('must not create a new chat'),
  };
  await agent.restartBrowser();
  assert.deepEqual(opened, ['relaunch', chatUrl]);
  assert.equal(agent.chatId, chatId);
  assert.equal(agent.browser.chatUrl, chatUrl);
});

test('project runs reserve profiles, count as busy, and block working-directory switches', async () => {
  const agent = new Agent();
  let release;
  agent._subagentPool = {
    assignTasks: (tasks, options) => [{ ...tasks[0], profile: options.reservedProfiles.includes('worker-a') ? 'worker-b' : 'worker-a' }],
    spawn: () => new Promise(resolve => { release = () => resolve({ result: 'done' }); }),
  };
  const run = agent.runProjectTask({ id: 'pt-busy', title: 'Long task', role: 'tester' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(agent.busy, true);
  assert.equal(agent.mainBusy, false);
  await assert.rejects(agent.setWorkingDir(process.cwd()), /busy/i);
  release();
  await run;
  assert.equal(agent.busy, false);
});

// An agent whose first reply holds `calls`, then answers in prose
function seriesAgent(t, calls, runtimeConfig = config) {
  const agent = new Agent({ runtimeConfig });
  const sent = [], ran = [];
  const reply = calls.map(([name, args = {}]) => 'tool_call\n' + JSON.stringify({ name, args })).join('\n');
  let replies = 0;
  agent.browser = { sendMessage: async msg => sent.push(msg), waitForResponse: async () => (replies++ ? 'Done.' : reply), newChat: async () => {}, page: { url: () => '' } };
  const tool = (name, execute, retrySafe) => {
    registerTool(name, { parameters: {}, retrySafe, execute: async args => { ran.push(name); return execute(args, agent); } });
    t.after(() => delete TOOLS[name]);
  };
  return { agent, sent, ran, tool };
}

test('several reads in one reply: one message with all results', async t => {
  const s = seriesAgent(t, [['audit_read', { n: 1 }], ['audit_read', { n: 2 }], ['audit_read', { n: 3 }]]);
  s.tool('audit_read', ({ n }) => `content ${n}`, true);
  assert.equal(await s.agent.run('read'), 'Done.');
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[1], /content 1[\s\S]*content 2[\s\S]*content 3/);
  assert.equal(s.sent[1].match(new RegExp('\\[' + config.RESULT_TAG + ' audit_read', 'g')).length, 3);
});

test('after a failure a later write is skipped but a later read runs', async t => {
  const s = seriesAgent(t, [['audit_fail'], ['audit_write'], ['audit_read']]);
  s.tool('audit_fail', () => { throw new Error('nope'); }, true);
  s.tool('audit_write', () => 'written');
  s.tool('audit_read', () => 'content', true);
  await s.agent.run('go');
  assert.deepEqual(s.ran, ['audit_fail', 'audit_read']);
  assert.match(s.sent[1], /audit_write \| ERROR\]\nNot run: an earlier call in this response failed\./);
  assert.equal(s.agent._unsafeToolAttempted, false);
});

test('stop in the middle of a series runs nothing further and sends nothing', async t => {
  const s = seriesAgent(t, [['audit_stop'], ['audit_next']]);
  s.tool('audit_stop', (_, agent) => { agent.stop(); return 'ok'; });
  s.tool('audit_next', () => 'ran');
  assert.equal(await s.agent.run('go'), 'Stopped by user.');
  assert.deepEqual(s.ran, ['audit_stop']);
  assert.equal(s.sent.length, 1);
});

test('once results fill the message the remaining calls are not run', async t => {
  const s = seriesAgent(t, [['audit_big'], ['audit_next'], ['audit_next']], { ...config, CONTEXT_LIMIT: 20_000 });
  s.tool('audit_big', () => 'x'.repeat(16_000), true);
  s.tool('audit_next', () => 'ran', true);
  s.agent.conversation.primed = true; // no system prompt, so nothing rolls over
  await s.agent.run('go');
  assert.deepEqual(s.ran, ['audit_big']);
  assert.equal(s.sent[1].match(/Not run: the results above already fill this message\. Send this call again\./g).length, 2);
});

test('the message being sent is not counted twice toward the rollover', async () => {
  const runtimeConfig = { ...config, CONTEXT_ROLLOVER: 0.9 };
  const agent = new Agent({ runtimeConfig });
  agent._ctrl = new AbortController();
  const sent = [];
  agent.browser = { sendMessage: async msg => sent.push(msg) };
  agent._rollover = async () => assert.fail('must not roll over at 60%');
  const msg = agent.conversation.buildFollowUpMessage('x'.repeat(3000));
  runtimeConfig.CONTEXT_LIMIT = Math.ceil(agent.conversation.estimatedTokens / 0.6);
  await agent._send(msg);
  assert.deepEqual(sent, [msg]);
});

test('a long history fits one message when the browser has a limit, and stays whole without one', async () => {
  const messages = [talk[0]];
  for (let i = 0; i < 20; i++) messages.push({ type: 'message', role: 'response', text: `step${i} ` + 'y'.repeat(5000) });
  for (const messageLimit of [40_000, undefined]) {
    const agent = new Agent({ runtimeConfig: { ...config, CONTEXT_LIMIT: 256_000 } });
    const sent = [];
    agent.browser = { ...fakeBrowser(sent), messageLimit };
    await agent.resume({ id: 'chat-long', title: 'Long' }, { messages, tasks: [] });
    await agent.run('продолжи');
    if (messageLimit) assert.ok(sent[0].length <= messageLimit, String(sent[0].length));
    else assert.ok(sent[0].length > 100_000);
    agent._ctrl = new AbortController();
    await agent._newChatWith('p'.repeat(200_000), 'PENDING ' + 'q'.repeat(5000));
    if (messageLimit) assert.ok(sent[1].length <= messageLimit, String(sent[1].length));
    else assert.ok(sent[1].length > 200_000);
  }
});

test('after a first turn without a reply the next run carries prompt and history again', async () => {
  const agent = new Agent();
  const sent = [];
  let fail = true;
  agent.browser = fakeBrowser(sent, async () => { if (fail) throw new Error('no reply'); return 'Done.'; });
  await agent.resume({ id: 'chat-silent', title: 'Work' }, { messages: talk, tasks: [] });
  await assert.rejects(agent.run('go'), /no reply/);
  assert.equal(agent.conversation.primed, false);
  fail = false;
  await agent.run('go again');
  assert.match(sent[1], /Previous request[\s\S]*Previous result[\s\S]*go again/);
  assert.equal(agent.conversation.primed, true);
  assert.equal(agent._resumeContext, null);
});

test('a too long message moves the task to a new chat, and an unanswered one stays unprimed', async () => {
  const agent = new Agent({ runtimeConfig: { ...config, SUBAGENT_RETRY_DELAY: 0, SUBAGENT_RETRIES: 1 } });
  const sent = [];
  let newChats = 0;
  agent.browser = fakeBrowser(sent, async () => { throw Object.assign(new Error('too long'), { code: 'MESSAGE_TOO_LONG' }); });
  agent.browser.newChat = async () => { newChats++; };
  await assert.rejects(agent.run('big task'), { code: 'MESSAGE_TOO_LONG' });
  assert.equal(newChats, 1);
  assert.equal(agent.conversation.primed, false);
  assert.match(agent._resumeContext, /big task/);
});
