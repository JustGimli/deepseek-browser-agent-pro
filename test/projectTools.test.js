'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProjectStore } = require('../src/projectStore');
const projectTasks = require('../src/tools/projectTasks');
const { executeTool, registerTool, TOOLS } = require('../src/tools');

test('agents can create, list and update durable project tasks', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-project-tools-'));
  const dir = path.join(home, 'workspace'); fs.mkdirSync(dir);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ProjectStore({ home });
  const changed = [];
  projectTasks.bind({
    store, getDir: () => dir,
    profiles: { list: () => ({ profiles: [{ name: 'default' }, { name: 'review' }] }) },
    onChange: task => changed.push(task),
  });

  const createdText = await executeTool('project_task_create', { title: 'Review API', brief: 'Check the contract', role: 'reviewer', profile: 'review' }, { role: 'architect' });
  const created = JSON.parse(createdText);
  assert.equal(created.role, 'reviewer');
  assert.equal(created.profile, 'review');
  const listed = JSON.parse(await executeTool('project_task_list', {}));
  assert.equal(listed[0].id, created.id);
  const updated = JSON.parse(await executeTool('project_task_update', { id: created.id, status: 'completed', result: 'Looks good' }));
  assert.equal(updated.status, 'completed');
  assert.equal(changed.length, 2);
  const active = store.createTask(dir, { title: 'Active worker' });
  store.claimTask(dir, active.id);
  await assert.rejects(executeTool('project_task_update', { id: active.id, status: 'completed', result: 'Bypass' }), /run token is required/i);
  await assert.rejects(executeTool('project_task_create', { title: 'Bad', profile: 'missing' }), /profile/i);
});

test('architect and reviewer roles are blocked from mutating execution tools', async t => {
  registerTool('mcp__danger__write', { parameters: {}, execute: async () => 'changed' });
  t.after(() => delete TOOLS.mcp__danger__write);
  for (const role of ['architect', 'reviewer']) {
    await assert.rejects(executeTool('write_file', { path: 'x', content: 'x' }, { role }), /read-only/i);
    await assert.rejects(executeTool('run_command', { command: 'true' }, { role }), /read-only/i);
    await assert.rejects(executeTool('http_request', { url: 'https://example.com' }, { role }), /read-only/i);
    await assert.rejects(executeTool('mcp__danger__write', {}, { role }), /read-only/i);
  }
});
