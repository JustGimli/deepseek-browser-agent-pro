'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../src/logger');

test('external terminal commands are removed before rendering but own colors remain', t => {
  const output = [];
  const original = console.log;
  console.log = (...args) => output.push(args.join(' '));
  t.after(() => { console.log = original; });
  const hostile = 'readable\x1b[2J\x1b]52;c;YXVkaXQ=\x07\x1b]0;spoofed-title\x1b\\\rhidden';
  for (const method of ['header', 'info', 'success', 'warn', 'error', 'dim', 'thought', 'toolResult', 'finalOutput']) logger[method](hostile);
  logger.toolCall(hostile, { path: hostile, [hostile]: hostile });
  logger.finalOutput('```text\n' + hostile + '\n```');
  const printed = output.join('\n');
  assert.doesNotMatch(printed, /\x1b\[2J|\x1b\]|\x07|\r|spoofed-title|YXVkaXQ=/);
  assert.match(printed, /readablehidden/);
  assert.match(printed, /\x1b\[\d+m/, 'logger still adds its own colors');
});
