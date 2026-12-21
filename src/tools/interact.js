// src/tools/interact.js — Talking to the user (desktop panel) and tracking the plan
'use strict';

const STATUSES = ['pending', 'in_progress', 'completed'];
const MARK     = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };

module.exports.tools = {

  ask_user: {
    description: 'Ask the user a question in the desktop panel and wait for the answer. Only for decisions that are genuinely theirs or information you cannot find yourself — not for confirmation of routine steps.',
    parameters: {
      question: { type: 'string', required: true,  description: 'The question, short and specific' },
      options : { type: 'array',  required: false, description: 'Optional list of answer choices (the user may still type a free answer)' },
    },
    async execute({ question, options }, ctx = {}) {
      if (typeof ctx.askUser !== 'function') throw new Error('ask_user is not available here — decide yourself and note the assumption in your final answer.');
      if (typeof question !== 'string' || !question.trim()) throw new Error('"question" must be a non-empty string');
      const opts = Array.isArray(options) ? options.map(String).filter(Boolean) : undefined;
      const answer = await ctx.askUser(String(question), opts);
      return `User answered: ${answer}`;
    },
  },

  todo_write: {
    description: 'Write or update your task plan (replaces the whole list; shown to the user in the panel). Keep exactly one item in_progress; mark items completed as soon as they are done.',
    parameters: {
      items: { type: 'array', required: true, description: 'Array of {content, status} where status is pending | in_progress | completed' },
    },
    async execute({ items }, ctx = {}) {
      if (typeof items === 'string') { try { items = JSON.parse(items); } catch {} } // model sent the array as a JSON string
      if (!Array.isArray(items)) throw new Error('"items" must be an array of {content, status}');
      if (items.length > 50) throw new Error('At most 50 plan items — keep the plan short');
      const list = items.map((it, i) => {
        if (typeof it === 'string') it = { content: it };
        if (!it || typeof it.content !== 'string' || !it.content.trim()) throw new Error(`item ${i + 1}: "content" must be a non-empty string`);
        const status = it.status || 'pending';
        if (!STATUSES.includes(status)) throw new Error(`item ${i + 1}: status must be one of ${STATUSES.join(', ')}`);
        return { content: it.content.trim(), status };
      });
      try { require('../events').emit('todo', { agentId: ctx.agentId || 'main', chatId: ctx.chatId || null, taskId: ctx.taskId || null, items: list }); } catch { /* events bus not available */ }
      const done   = list.filter(t => t.status === 'completed').length;
      const active = list.filter(t => t.status === 'in_progress').length;
      const warn   = active > 1 ? `\n⚠ ${active} items are in_progress — keep exactly one.` : '';
      return `Plan updated (${done}/${list.length} done):\n${list.map(t => `${MARK[t.status]} ${t.content}`).join('\n')}${warn}`;
    },
  },

};
