'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../src/logger');
const { bus } = require('../src/events');

function capture(t) {
  const events = [];
  const on = ev => events.push(ev);
  bus.on('event', on);
  t.after(() => bus.off('event', on));
  return events;
}

test('logger methods publish log and message events attributed to the agent in context', t => {
  const events = capture(t);
  logger.info('hello');
  logger.withContext({ agentId: 'sub-3', index: 1, total: 2 }, () => {
    logger.warn('careful');
    logger.thought('thinking');
    logger.toolCall('read_file', { path: 'a.txt' });
    logger.toolResult('boom', true);
    logger.finalOutput('done');
  });
  const pick = ({ type, agentId, level, role, name, isError, text }) => ({ type, agentId, level, role, name, isError, text });
  assert.deepEqual(events.map(pick), [
    { type: 'log', agentId: 'main', level: 'info', role: undefined, name: undefined, isError: undefined, text: 'hello' },
    { type: 'log', agentId: 'sub-3', level: 'warn', role: undefined, name: undefined, isError: undefined, text: 'careful' },
    { type: 'message', agentId: 'sub-3', level: undefined, role: 'assistant', name: undefined, isError: undefined, text: 'thinking' },
    { type: 'message', agentId: 'sub-3', level: undefined, role: 'tool', name: 'read_file', isError: undefined, text: JSON.stringify({ path: 'a.txt' }, null, 2) },
    { type: 'message', agentId: 'sub-3', level: undefined, role: 'tool', name: undefined, isError: true, text: 'boom' },
    { type: 'message', agentId: 'sub-3', level: undefined, role: 'final', name: undefined, isError: undefined, text: 'done' },
  ]);
  assert.ok(events.every(e => typeof e.ts === 'number'));
});

test('logger resolves dynamic chat and task context for durable attribution', t => {
  const events = capture(t);
  let taskId = 'task-1';
  logger.withContext({ agentId: 'main', chatId: () => 'chat-1', taskId: () => taskId, projectDir: () => '/workspace' }, () => {
    logger.info('first');
    taskId = 'task-2';
    logger.finalOutput('second');
  });
  assert.deepEqual(events.map(({ agentId, chatId, taskId: task, projectDir }) => ({ agentId, chatId, task, projectDir })), [
    { agentId: 'main', chatId: 'chat-1', task: 'task-1', projectDir: '/workspace' },
    { agentId: 'main', chatId: 'chat-1', task: 'task-2', projectDir: '/workspace' },
  ]);
});
