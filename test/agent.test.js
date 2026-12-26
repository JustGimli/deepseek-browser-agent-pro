'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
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

test('paused chat handoff sends every saved non-error message in a fresh chat', async () => {
  const agent = new Agent();
  const originalChatId = agent.chatId;
  const sent = [];
  agent.browser = {
    sendMessage: async text => sent.push(text),
    waitForResponse: async () => 'Continued.',
    page: { url: () => '' },
  };
  const bundle = { chat: { title: 'Original task' }, messages: [
    { type: 'message', role: 'user', text: 'Start here' },
    { type: 'message', role: 'prompt', text: 'Internal prompt' },
    { type: 'message', role: 'tool', phase: 'result', text: 'Error: unavailable', isError: true },
    { type: 'message', role: 'response', text: 'Read complete; next inspect file B' },
    { type: 'log', level: 'error', text: 'Browser failed' },
  ] };
  assert.equal(await agent.continueFromHistory(bundle, 'Продолжить'), 'Continued.');
  assert.equal(agent.chatId, originalChatId, 'the destination keeps its new chat ID');
  assert.match(sent[0], /Start here.*Read complete; next inspect file B.*Продолжить/s);
  assert.match(sent[0], /last unfinished action/);
  assert.doesNotMatch(sent[0], /Internal prompt|Error: unavailable|Browser failed/);
  assert.equal(agent._resumeContext, null);
});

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
  assert.equal(s.sent[1].match(/\[TOOL RESULT: audit_read/g).length, 3);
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
