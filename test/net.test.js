'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const http   = require('node:http');
const { executeTool } = require('../src/tools');

test('read_url follows a relative redirect (was "Invalid URL")', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { Location: '/final?x=1' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><h1>Final page</h1><p>' + 'docs text '.repeat(30) + '</p></body></html>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const out = await executeTool('read_url', { url: `http://127.0.0.1:${server.address().port}/start` });
  assert.match(out, /^\[HTTP 200 http:\/\/127\.0\.0\.1:\d+\/final\?x=1\]/);
  assert.match(out, /Final page/);
});

test('read_url rejects a relative URL with a clear message', async () => {
  await assert.rejects(executeTool('read_url', { url: '/docs/x' }), /Invalid URL "\/docs\/x"/);
});

test('missing required parameter is reported by name', async () => {
  await assert.rejects(executeTool('read_url', {}), /Missing required parameter\(s\) for read_url: url/);
});

test('http_request / read_url: size cap, binary skipped, bad method, abort', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/big') { res.writeHead(200, { 'Content-Type': 'text/plain' }); const chunk = 'x'.repeat(1 << 20); let n = 0; const go = () => { while (n++ < 40) if (!res.write(chunk)) return res.once('drain', go); res.end(); }; return go(); }
    if (req.url === '/img') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(Buffer.from([137, 80, 78, 71, 0, 1])); }
    if (req.url === '/hang') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.write('start'); }
    res.end('ok');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const big = await executeTool('http_request', { url: base + '/big' });
  assert.match(big, /Response cut at 5 MB/);
  assert.ok(big.length < 200_000);
  assert.match(await executeTool('http_request', { url: base + '/img' }), /binary image\/png, [\w ]+ bytes/);
  assert.match(await executeTool('read_url', { url: base + '/img' }), /binary image\/png/);
  await assert.rejects(executeTool('http_request', { url: base, method: 'TRACE' }), /Unsupported method/);
  await assert.rejects(executeTool('http_request', { url: base, method: 'POST', body: 'x'.repeat(5 * 1024 * 1024 + 1) }), /too large/);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(executeTool('read_url', { url: base + '/hang' }, { signal: ac.signal }), /aborted/);
});
