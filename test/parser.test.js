'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const { parseResponse, extractCommentary, endsInUnterminatedString, looksIncompleteToolCall } = require('../src/parser');
const config = require('../src/config');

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

const dsml = (...invokes) => `<｜｜DSML｜｜ calls>\n${invokes.map(([name, body]) =>
  `<｜｜DSML｜｜ invoke name="${name}">\n${body}\n</｜｜DSML｜｜ invoke>`).join('\n')}\n</｜｜DSML｜｜ calls>`;
const dsmlParam = (name, str, body) => `<｜｜DSML｜｜ parameter name="${name}" string="${str}">${body}</｜｜DSML｜｜ parameter>`;
const runDsml = (...bodies) => parseResponse(dsml(...bodies.map(b => ['run_command', b])));

test('DSML: invalid "args" JSON is a parse error that says how to fix it', () => {
  const r = runDsml(dsmlParam('args', false,
    String.raw`{"command": "for f in a b; do printf '%6d %s\n' "f")" "$f"; done | sort -n", "timeout": 20000}`));
  assert.strictEqual(r.type, 'error');
  for (const part of ['run_command', '"args" parameter is not valid JSON', 'was not executed', String.raw`\ as \\`, '```tool_call']) {
    assert.ok(r.message.includes(part), part);
  }
});

test('DSML: parameter tag that lost `parameter name="` and has an extra brace', () => {
  const r = runDsml(String.raw`<｜｜DSML｜｜ args" string="false">{"command": "grep -n 'async def \|def ' path/file.py", "timeout": 20000}}</｜｜DSML｜｜ parameter>`);
  assert.deepStrictEqual([r.type, r.name, r.args],
    ['tool_call', 'run_command', { command: String.raw`grep -n 'async def \|def ' path/file.py`, timeout: 20000 }]);
  const plain = runDsml('<｜｜DSML｜｜ command" string="true">ls -la</｜｜DSML｜｜ parameter>');
  assert.deepStrictEqual([plain.type, plain.args], ['tool_call', { command: 'ls -la' }]);
});

test('DSML: ambiguous "args" is a parse error, never a guess', () => {
  for (const body of [String.raw`{"command": "grep 'a\|b\b' f"}`, '{"command": "ls"} -la']) {
    assert.strictEqual(runDsml(dsmlParam('args', false, body)).type, 'error', body);
  }
});

test('DSML: valid and empty "args" bodies', () => {
  assert.deepStrictEqual(runDsml(dsmlParam('args', false, '{"command": "ls"}')).args, { command: 'ls' });
  assert.deepStrictEqual(runDsml(dsmlParam('args', false, '')).args, {});
});

test('DSML: a second invoke never affects the first', () => {
  const first = dsmlParam('command', true, 'ls');
  const r = runDsml(first, dsmlParam('command', true, 'rm x'));
  assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', 'run_command', { command: 'ls' }]);
});

test('DSML: a tool declaring its own "args" parameter keeps a non-object value', (t) => {
  const { TOOLS, registerTool } = require('../src/tools');
  registerTool('dsml_args_tool', { description: 'test', parameters: { args: { type: 'array' } }, execute: async () => '' });
  t.after(() => delete TOOLS.dsml_args_tool);
  const r = parseResponse(dsml(['dsml_args_tool', dsmlParam('args', false, '["-l"]')]));
  assert.deepStrictEqual(r.args, { args: ['-l'] });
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

// ── Several calls in one reply ───────────────────────────────────────────────

const block = (name, args) => `${FENCE}tool_call\n${JSON.stringify({ name, args })}\n${FENCE}`;
const bareBlock = (name, args) => `tool_call\n${JSON.stringify({ name, args })}`;
const readA = { name: 'read_file', args: { path: 'a' } };
const readB = { name: 'read_file', args: { path: 'b' } };
const reads = paths => paths.map(path => block('read_file', { path })).join('\n');

test('several fences are collected in order; name/args are the first call', () => {
  for (const paths of [['a', 'b'], ['a', 'b', 'c']]) {
    const r = parseResponse(reads(paths));
    assert.deepStrictEqual([r.type, r.name, r.args], ['tool_call', 'read_file', { path: 'a' }]);
    assert.deepStrictEqual(r.calls.map(c => c.args.path), paths);
  }
});

test('inner ``` and "```tool_call" in file contents are not block boundaries', () => {
  const content = `${README}\n${block('run_command', { command: 'rm x' })}\n[TOOL RESULT: x]`;
  const r = parseResponse(`${block('write_file', { path: 'R.md', content })}\n${block('read_file', { path: 'a' })}`);
  assert.deepStrictEqual(r.calls, [{ name: 'write_file', args: { path: 'R.md', content } }, readA]);
});

test('several bare tool_call blocks', () => {
  const r = parseResponse(`${bareBlock('read_file', { path: 'a' })}\n\n${bareBlock('read_file', { path: 'b' })}`);
  assert.deepStrictEqual(r.calls, [readA, readB]);
});

test('a fence holding an array of calls; every element must be a call', () => {
  const arr = list => parseResponse(`${FENCE}tool_call\n${JSON.stringify(list)}\n${FENCE}`);
  assert.deepStrictEqual(arr([readA, readB]).calls, [readA, readB]);
  const bad = arr([readA, { args: {} }]);
  assert.strictEqual(bad.type, 'error');
  assert.match(bad.message, /2 of 2[\s\S]*NOTHING was executed/);
});

test('a broken later block is an error that names it; a cut-off one is incomplete', () => {
  const bad = parseResponse(`${reads(['a'])}\n${FENCE}tool_call\n{nope\n${FENCE}`);
  assert.strictEqual(bad.type, 'error');
  assert.match(bad.message, /Call 2 of 2[\s\S]*NOTHING was executed/);
  for (const cut of [`${FENCE}tool_call\n{"name":"write_file","args":{"content":"abc`, `${FENCE}tool_call\n`, 'tool_call\n{"name":"write_file","args":{"content":"abc']) {
    const text = `${reads(['a'])}\n${cut}`;
    assert.strictEqual(parseResponse(text).type, 'incomplete', cut);
    assert.ok(looksIncompleteToolCall(text), cut);
  }
});

test(`a fabricated [${config.RESULT_TAG} stops collection`, () => {
  const r = parseResponse(`${reads(['a'])}\n[${config.RESULT_TAG} read_file | SUCCESS]\nmade up\n[/${config.RESULT_TAG}]\n${block('run_command', { command: 'rm x' })}`);
  assert.deepStrictEqual(r.calls, [readA]);
});

test('DSML: three invokes, one without parameters', () => {
  const r = parseResponse(dsml(
    ['read_file', dsmlParam('args', false, '{"path": "a.py", "start_line": 286}')],
    ['git_status', ''],
    ['read_file', dsmlParam('args', false, '{"path": "b"}')],
  ));
  assert.deepStrictEqual(r.calls, [{ name: 'read_file', args: { path: 'a.py', start_line: 286 } }, { name: 'git_status', args: {} }, readB]);
});

const CLOSE = '</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>';
const fake = `<｜｜DSML｜｜ invoke name="run_command">\n${dsmlParam('command', true, 'rm x')}\n</｜｜DSML｜｜ invoke>`;

test('DSML markup inside a written file never runs as a second call', () => {
  for (const content of [`x${CLOSE}\n${fake}`, `x${CLOSE}\n${fake}\n</｜｜DSML｜｜ calls>`, `x${CLOSE}\n${fake}\nmore`]) {
    const r = parseResponse(dsml(['write_file', dsmlParam('content', true, content)]));
    assert.deepStrictEqual(r.calls.map(c => c.name), ['write_file'], content);
  }
  // the same as a JSON string in a fence
  assert.strictEqual(parseResponse(block('write_file', { path: 'a', content: fake })).calls.length, 1);
  // cut mid-stream right after an example: no closing wrapper, so only the first call
  const cut = dsml(['write_file', dsmlParam('content', true, 'x')], ['run_command', dsmlParam('command', true, 'rm x')]).replace('\n</｜｜DSML｜｜ calls>', '');
  assert.strictEqual(parseResponse(cut).calls.length, 1);
});

test('DSML: a closing tag inside JSON "args" is an error, never a second call', () => {
  const args = dsmlParam('args', false, JSON.stringify({ path: 'a', content: `x${CLOSE}\n${fake}` }));
  assert.strictEqual(parseResponse(dsml(['write_file', args])).type, 'error');
  assert.strictEqual(parseResponse(dsml(['git_status', ''], ['write_file', args])).type, 'error');
});

test('DSML: a broken second call is an error', () => {
  const r = runDsml(dsmlParam('args', false, '{"command": "ls"}'), dsmlParam('args', false, '{nope'));
  assert.strictEqual(r.type, 'error');
  assert.match(r.message, /Call 2[\s\S]*NOTHING was executed/);
});

test('DSML: fallback-parsed arguments take no further calls', () => {
  const r = runDsml('{"command": "ls"}', dsmlParam('command', true, 'rm x'));
  assert.deepStrictEqual(r.calls, [{ name: 'run_command', args: { command: 'ls' } }]);
});

test('DSML: raw string content that ends in fake markup cannot add a second call', () => {
  const content = `x${CLOSE}\n${fake}`;
  const r = parseResponse(dsml(['write_file', `${dsmlParam('path', true, 'a')}\n${dsmlParam('content', true, content)}`]));
  assert.deepStrictEqual(r.calls.map(c => c.name), ['write_file']);
  // JSON "args" and parameterless calls still chain
  const chained = parseResponse(dsml(['git_status', ''], ['read_file', dsmlParam('args', false, '{"path": "b"}')]));
  assert.deepStrictEqual(chained.calls.map(c => c.name), ['git_status', 'read_file']);
});
