// src/tools/projectTasks.js — agent-facing access to the durable project backlog
'use strict';

let service = null;

function bind(next) { service = next; }
function ready() {
  if (!service?.store || typeof service.getDir !== 'function') throw new Error('Project task store is not ready.');
  return service;
}
function profile(name) {
  if (name == null || name === '') return null;
  const api = ready();
  if (!api.profiles.list().profiles.some(item => item.name === name)) throw new Error(`Unknown profile: ${name}`);
  return name;
}
function changed(task) { service.onChange?.(task); return JSON.stringify(task, null, 2); }

module.exports.tools = {
  project_task_create: {
    description: 'Create a durable task in the current project backlog. Use this for follow-up work that should survive chats and restarts; it is separate from your temporary todo_write plan.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short task title' },
      brief: { type: 'string', required: false, description: 'Self-contained execution brief' },
      role: { type: 'string', required: false, description: 'architect | implementer | reviewer | tester | researcher' },
      profile: { type: 'string', required: false, description: 'Named browser profile; omit for automatic assignment' },
      dependencies: { type: 'array', required: false, description: 'Project task IDs that must complete first' },
    },
    async execute(args) {
      const api = ready();
      return changed(api.store.createTask(api.getDir(), { ...args, profile: profile(args.profile) }));
    },
  },

  project_task_list: {
    retrySafe: true,
    description: 'List the durable tasks for the current project, including role, profile, dependencies and status.',
    parameters: {},
    async execute() {
      const api = ready();
      return JSON.stringify(api.store.listTasks(api.getDir()), null, 2);
    },
  },

  project_task_update: {
    description: 'Update a durable project task. Use completed only when the described work and verification actually finished.',
    parameters: {
      id: { type: 'string', required: true, description: 'Project task ID' },
      title: { type: 'string', required: false, description: 'Replacement title' },
      brief: { type: 'string', required: false, description: 'Replacement execution brief' },
      role: { type: 'string', required: false, description: 'architect | implementer | reviewer | tester | researcher' },
      profile: { type: 'string', required: false, description: 'Named browser profile' },
      dependencies: { type: 'array', required: false, description: 'Replacement dependency IDs' },
      status: { type: 'string', required: false, description: 'pending | blocked | completed | failed | stopped | interrupted' },
      result: { type: 'string', required: false, description: 'Completion summary' },
      error: { type: 'string', required: false, description: 'Failure details' },
      expectedRevision: { type: 'number', required: false, description: 'Reject an update based on stale data' },
    },
    async execute({ id, result, error, ...patch }) {
      const api = ready();
      if (patch.profile !== undefined) patch.profile = profile(patch.profile);
      let task;
      if (['completed', 'failed', 'stopped', 'interrupted'].includes(patch.status)) {
        const status = patch.status; delete patch.status;
        let expectedRevision = patch.expectedRevision;
        const fields = Object.keys(patch).filter(key => key !== 'expectedRevision');
        if (fields.length) expectedRevision = api.store.updateTask(api.getDir(), id, patch).revision;
        task = api.store.finishTask(api.getDir(), id, { status, result, error, expectedRevision });
      } else {
        task = api.store.updateTask(api.getDir(), id, patch);
      }
      return changed(task);
    },
  },
};

module.exports.bind = bind;
