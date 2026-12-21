'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createTestBrowser } = require('../src/testBrowser');

test('isolated screenshot browser clicks and types into a real page', async t => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<input id="name" style="position:absolute;left:20px;top:20px;width:200px;height:30px"><button style="position:absolute;left:20px;top:80px" onclick="document.title=document.querySelector(\'#name\').value;this.textContent=document.title">Send</button>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = createTestBrowser();
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/`;
  await assert.rejects(browser.run({ action: 'navigate', url: 'file:///etc/passwd' }), /http/);
  const initial = await browser.run({ action: 'navigate', url: base });
  assert.equal(initial.url, base);
  assert.match(initial.image, /^data:image\/png;base64,/);
  await assert.rejects(browser.run({ action: 'click', x: 1200, y: 40 }), /пределами/);
  await browser.run({ action: 'click', x: 40, y: 40 });
  await browser.run({ action: 'type', text: 'Привет, мир' });
  const result = await browser.run({ action: 'click', x: 40, y: 95 });
  assert.notEqual(result.image, initial.image);
  assert.equal(result.title, 'Привет, мир');
  assert.match(result.image, /^data:image\/png;base64,/);
  assert.equal(result.width, 1100);
});
