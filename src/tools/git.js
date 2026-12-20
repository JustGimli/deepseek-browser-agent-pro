// src/tools/git.js — Read-only git inspection (execFile, no shell: same on Linux and Windows)
'use strict';

const { execFile } = require('child_process');
const config = require('../config');
const { truncate } = require('./util');

function git(args, ctx = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=off', ...args], { cwd: config.WORKING_DIR, signal: ctx.signal, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return reject(new Error('git aborted'));
          if (err.code === 'ENOENT') return reject(new Error('git is not installed or not in PATH'));
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve(stdout); // huge diff: the tail is cut by truncate()
          return reject(new Error(truncate((stderr || err.message).trim())));
        }
        resolve(stdout);
      });
  });
}

const out = s => truncate(s.trim()) || '(no output)';

module.exports.tools = {

  git_status: {
    description: 'Show the git working tree status (branch, staged / modified / untracked files) of the working directory.',
    parameters: {},
    async execute(_args, ctx) {
      return out(await git(['status', '--short', '--branch'], ctx));
    },
  },

  git_diff: {
    description: 'Show uncommitted changes as a unified diff (unstaged by default).',
    parameters: {
      path  : { type: 'string',  required: false, description: 'Limit the diff to this file or directory' },
      staged: { type: 'boolean', required: false, description: 'Show staged changes instead of unstaged (default: false)' },
    },
    async execute({ path: p, staged = false } = {}, ctx) {
      const args = ['diff', '--no-color'];
      if (staged) args.push('--staged');
      if (p) args.push('--', p);
      return out(await git(args, ctx));
    },
  },

  git_log: {
    description: 'Show recent commits (hash, author, date, subject).',
    parameters: {
      limit: { type: 'number', required: false, description: 'How many commits (default 20, max 200)' },
      path : { type: 'string', required: false, description: 'Only commits touching this path' },
    },
    async execute({ limit = 20, path: p } = {}, ctx) {
      const n    = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
      const args = ['log', `-n${n}`, '--no-color', '--date=short', '--pretty=format:%h %ad %an  %s'];
      if (p) args.push('--', p);
      return out(await git(args, ctx));
    },
  },

};
