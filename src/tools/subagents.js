// src/tools/subagents.js — lets DeepSeek itself spawn parallel subagents
// (same binding pattern as tools/browser.js's `web`)
'use strict';

const config = require('../config');

let pool = null;

/** Give the tool access to the running SubagentPool (set once in agent.js init()) */
function bind(p) {
  pool = p;
}

module.exports.tools = {
  spawn_subagents: {
    description: 'Run 2+ INDEPENDENT subtasks at once across named browser profiles. ' +
      'Each profile has its own persistent login, proxy and rate budget; omit profile for automatic rotation. ' +
      'Only for pieces of work that do not depend on each other or on ' +
      'order; for a single task or ordered steps, just do them yourself. Disabled unless ' +
      'the user turned it on (/subagents on).',
    parameters: {
      tasks: { type: 'array', required: true, description: 'Array of task strings or {"task":"brief","profile":"name","role":"architect|implementer|reviewer|tester|researcher","projectTaskId":"pt-…"}. Omit profile for automatic rotation.' },
    },
    async execute({ tasks }, ctx = {}) {
      if (ctx.isSubagent) throw new Error('Subagents cannot spawn further subagents.');
      if (!config.SUBAGENTS_ENABLED) throw new Error('Subagents are disabled — ask the user to run /subagents on.');
      if (!pool) throw new Error('Subagent pool not ready.');

      const arr = Array.isArray(tasks) ? tasks : [tasks];
      if (!arr.length) throw new Error('tasks must be a non-empty array.');
      if (arr.length > config.MAX_SUBAGENTS) {
        throw new Error(`Max ${config.MAX_SUBAGENTS} subagents at once (MAX_SUBAGENTS).`);
      }

      const assigned = pool.assignTasks(arr, { allowUnavailable: true });
      const results = await Promise.allSettled(
        assigned.map((spec, i) => spec.profile
          ? pool.spawn(spec.task, i, assigned.length, ctx.signal, spec.profile, ctx.taskId, spec.role, spec.projectTaskId)
          : Promise.reject(new Error('no available profile: all profiles are paused or reserved')))
      );

      return results
        .map((r, i) => `[${assigned[i].role} ${i + 1} · ${assigned[i].profile || 'без профиля'}] ` + (r.status === 'fulfilled' ? r.value : `ERROR: ${r.reason?.message || r.reason}`))
        .join('\n\n');
    },
  },
};

module.exports.bind = bind;
