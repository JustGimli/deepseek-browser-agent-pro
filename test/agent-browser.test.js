'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright');
const { executeTool } = require('../src/tools');
const web = require('../src/tools/browser');

test('agent launches a separate browser with profile login and controls its pages', async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<title>Agent page</title><button onclick="document.title=\'Clicked\'">Click me</button>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => web.closeWeb());

  const host = await chromium.launch({ headless: true });
  t.after(() => host.close());
  const hostContext = await host.newContext();
  await hostContext.addCookies([{ name: 'profile', value: 'same-login', url: `http://127.0.0.1:${server.address().port}/` }]);
  web.bind({ context: hostContext, config: { HEADLESS: true, PROXY: '' } });

  await assert.rejects(executeTool('browser_snapshot', {}), /browser_launch first/);
  const help = await executeTool('browser_launch', {});
  assert.match(help, /### browser_open[\s\S]*url \(string, REQUIRED\)/);
  assert.match(help, /### browser_click[\s\S]*ref \(number\)/);
  assert.match(help, /### browser_tab[\s\S]*action \(string, REQUIRED\)/);
  assert.doesNotMatch(help, /### read_file/);

  const url = `http://127.0.0.1:${server.address().port}/`;
  assert.match(await executeTool('browser_open', { url }), /Agent page[\s\S]*\[1\] button/);
  assert.equal(await executeTool('browser_eval', { script: 'document.cookie' }), 'profile=same-login');
  assert.match(await executeTool('browser_click', { ref: 1 }), /Clicked/);
  assert.match(await executeTool('browser_tab', { action: 'list' }), /\[0\] http:\/\/127\.0\.0\.1/);
  await executeTool('browser_close', {});
  await assert.rejects(executeTool('browser_snapshot', {}), /browser_launch first/);
  assert.equal(host.isConnected(), true);
});
