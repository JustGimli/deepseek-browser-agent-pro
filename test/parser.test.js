'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const { parseResponse, extractCommentary, endsInUnterminatedString } = require('../src/parser');

const FENCE = '```';

test('fenced tool_call block', () => {
  const r = parseResponse(`${FENCE}tool_call\n{"name":"read_file","args":{"path":"a.js"}}\n${FENCE}`);
  assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', 'read_file', { path: 'a.js' }]);
});

test('bare tool_call text (DOM-stripped fence)', () => {
  const r = parseResponse('tool_call\n{"name":"list_directory","args":{"path":"."}}');
  assert.strictEqual(r.name, 'list_directory');
});

test('trailing comma is repaired', () => {
  const r = parseResponse(`${FENCE}tool_call\n{"name":"read_file","args":{"path":"a",},}\n${FENCE}`);
  assert.strictEqual(r.type, 'tool_call');
});

test('invalid JSON in tool_call fence is a parse error', () => {
  assert.strictEqual(parseResponse(`${FENCE}tool_call\n{nope\n${FENCE}`).type, 'error');
});

test('final answer quoting a package.json is NOT a tool call', () => {
  const r = parseResponse(`Done. Your package:\n${FENCE}json\n{"name":"my-app","version":"1.0.0"}\n${FENCE}`);
  assert.strictEqual(r.type, 'final');
});

test('loose json block with a real tool name still works', () => {
  const r = parseResponse(`${FENCE}json\n{"name":"run_command","args":{"command":"ls"}}\n${FENCE}`);
  assert.strictEqual(r.name, 'run_command');
});

test('thinking blocks are stripped', () => {
  const r = parseResponse('<think>hmm {"name":"delete_file"}</think>All done.');
  assert.deepStrictEqual([r.type, r.content], ['final', 'All done.']);
});

test('commentary before a tool call is extracted', () => {
  const t = `Reading the file first.\n${FENCE}tool_call\n{"name":"read_file","args":{"path":"a"}}\n${FENCE}`;
  assert.strictEqual(extractCommentary(t), 'Reading the file first.');
});

test('browser tool via loose json block', () => {
  const r = parseResponse(`${FENCE}json\n{"name":"browser_click","args":{"ref":3}}\n${FENCE}`);
  assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', 'browser_click', { ref: 3 }]);
});

test('registered MCP tool is recognised, unknown one is not', () => {
  require('../src/tools').registerTool('mcp__demo__ping', { description: 'x', parameters: {}, execute: async () => 'pong' });
  assert.strictEqual(parseResponse(`${FENCE}json\n{"name":"mcp__demo__ping","args":{}}\n${FENCE}`).name, 'mcp__demo__ping');
  assert.strictEqual(parseResponse(`${FENCE}json\n{"name":"mcp__nope__x","args":{}}\n${FENCE}`).type, 'final');
});

// ── Mid-stream reads: truncated tool calls are "incomplete", not "error" ─────

test('tool_call read mid-stream (unterminated string) is incomplete, not an error', () => {
  // Captured before DeepSeek finished streaming a large content field.
  const r = parseResponse('tool_call\n{"name":"write_files","args":{"files":[{"path":"a.c","content":"/* start of a long file');
  assert.strictEqual(r.type, 'incomplete');
});

test('unclosed tool_call fence is incomplete', () => {
  const r = parseResponse(`${FENCE}tool_call\n{"name":"write_files","args":{"files":[`);
  assert.strictEqual(r.type, 'incomplete');
});

test('complete-but-malformed JSON (not mid-stream) stays an error', () => {
  // `{nope` is unbalanced but never inside an open string → a real model mistake.
  assert.strictEqual(parseResponse(`${FENCE}tool_call\n{nope\n${FENCE}`).type, 'error');
});

test('complete valid tool_call still parses (regression)', () => {
  const r = parseResponse(`${FENCE}tool_call\n{"name":"read_file","args":{"path":"a.js"}}\n${FENCE}`);
  assert.deepStrictEqual([r.type, r.name], ['tool_call', 'read_file']);
});

test('endsInUnterminatedString distinguishes truncation from malformed/complete', () => {
  assert.strictEqual(endsInUnterminatedString('{"a":"oops'), true);   // cut inside a string
  assert.strictEqual(endsInUnterminatedString('{nope'), false);       // malformed, no open string
  assert.strictEqual(endsInUnterminatedString('{"a":"ok"}'), false);  // balanced & complete
  assert.strictEqual(endsInUnterminatedString('{"a":"has \\" escaped"}'), false); // escaped quote
});

// ── ``` inside a JSON string must not end the tool_call block ───────────────

const README = `# app\n\n${FENCE}bash\nnpm i\n${FENCE}\n\nDone.`;
const writeReadme = JSON.stringify({ name: 'write_file', args: { path: 'README.md', content: README } });

test('tool_call whose content contains ``` parses (fenced)', () => {
  const r = parseResponse(`${FENCE}tool_call\n${writeReadme}\n${FENCE}`);
  assert.deepStrictEqual([r.type, r.name, r.args.content], ['tool_call', 'write_file', README]);
});

test('tool_call whose content contains ``` parses (bare)', () => {
  const r = parseResponse(`tool_call\n${writeReadme}`);
  assert.deepStrictEqual([r.type, r.args.content], ['tool_call', README]);
});

test('mid-stream read cut after an inner ``` is incomplete', () => {
  const cut = writeReadme.slice(0, writeReadme.indexOf('npm'));
  assert.strictEqual(parseResponse(`${FENCE}tool_call\n${cut}`).type, 'incomplete');
});

test('JSON repair preserves string contents, escapes and inner object syntax', () => {
  const content = 'keep,} literally; keep,] too; {key: value}; \\"quote\\"; \\\\; ```\nпривет';
  const raw = 'tool_call\n{name:"write_file",args:{path:"x.txt",content:' + JSON.stringify(content) + ',},}';
  const result = parseResponse(raw);
  assert.strictEqual(result.type, 'tool_call');
  assert.strictEqual(result.args.content, content);
  assert.strictEqual(result.args.path, 'x.txt');
});

// ── DeepSeek-native DSML markup ──────────────────────────────────────────────

test('DSML: noisy "<｜｜DSML｜｜ calls>" variant with string and non-string parameters', () => {
  const raw = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="read_file">',
    '<｜｜DSML｜｜ parameter name="path" string="true">src/a.js</｜｜DSML｜｜ parameter>',
    '<｜｜DSML｜｜ parameter name="limit" string="false">42</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>',
  ].join('\n');
  const r = parseResponse(raw);
  assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', 'read_file', { path: 'src/a.js', limit: 42 }]);
});

test('DSML: standard markup, string="true" keeps JSON-looking text as a string, first invoke wins', () => {
  const raw = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="git_status">\n' +
    '<｜DSML｜parameter name="path" string="true">123</｜DSML｜parameter>\n</｜DSML｜invoke>\n' +
    '<｜DSML｜invoke name="read_file">\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';
  const r = parseResponse(raw);
  assert.deepStrictEqual([r.name, r.args], ['git_status', { path: '123' }]);
});

test('XML-ish <tool_call> variants (name attribute, arguments/parameters tags, function=, empty or missing args)', () => {
  const parse = s => parseResponse(s);
  const cases = [
    ['<tool_call name="read_file">{"path":"a.js"}</tool_call>', 'read_file', { path: 'a.js' }],
    ['<tool_call><name>read_file</name><arguments>{"path":"a"}</arguments></tool_call>', 'read_file', { path: 'a' }],
    ['<tool_call>\n<name>read_file</name>\n<parameters>{"path":"a"}</parameters>\n</tool_call>', 'read_file', { path: 'a' }],
    ['<tool_call><tool_name>read_file</tool_name><args>{"path":"a"}</args></tool_call>', 'read_file', { path: 'a' }],
    ['<tool_call>\n<function=read_file>\n<parameter=path>a.js</parameter>\n</function>\n</tool_call>', 'read_file', { path: 'a.js' }],
    ['<tool_call><name>list_directory</name><args></args></tool_call>', 'list_directory', {}],
    ['<tool_call><name>list_directory</name></tool_call>', 'list_directory', {}],
    ['<tool_call>{"name":"list_directory","args":{}}</tool_call>', 'list_directory', {}],
  ];
  for (const [text, name, args] of cases) {
    const r = parse(text);
    assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', name, args], text);
  }
  assert.strictEqual(parse('<tool_call><name>read_file</name><args>{nope</args></tool_call>').type, 'error');
});

test('tool call wrapped in {"tool_call": …} and single-quoted JSON are accepted', () => {
  const wrapped = parseResponse(`${FENCE}tool_call\n{"tool_call":{"name":"list_directory","args":{}}}\n${FENCE}`);
  assert.deepStrictEqual([wrapped.type, wrapped.name], ['tool_call', 'list_directory']);
  const single = parseResponse(`${FENCE}tool_call\n{'name':'read_file','args':{'path':'a'}}\n${FENCE}`);
  assert.deepStrictEqual([single.type, single.args], ['tool_call', { path: 'a' }]);
});

test('looksLikeToolCall: leftover markup yes, prose that merely names a tool no', () => {
  const { looksLikeToolCall } = require('../src/parser');
  assert.ok(looksLikeToolCall(`${FENCE}tool_call\n{oops`));
  assert.ok(looksLikeToolCall('<tool_call><name>x</name>'));
  assert.ok(looksLikeToolCall('{"name": "read_file", "args": 1'));
  assert.ok(!looksLikeToolCall('Done. I used read_file and write_file to update the config.'));
  assert.ok(!looksLikeToolCall('The package.json has {"name": "my-app"}'));
});
