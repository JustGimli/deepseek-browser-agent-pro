// src/events.js — process-wide event bus for the desktop panel
'use strict';

const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(0);

function emit(type, payload = {}) {
  bus.emit('event', { type, ts: Date.now(), ...payload });
}

// The `status` event always carries the full object, so every client can just replace its copy.
const statusState = {
  busy: false, step: null, ctx: '0%', profile: 'default', headless: false,
  subagents: false, workingDir: '', loginRequired: false,
  browserRunning: false, browserReady: false, browserStarting: false,
};

function setStatus(patch = {}) {
  Object.assign(statusState, patch);
  emit('status', statusState);
}

const getStatus = () => ({ ...statusState });

module.exports = { bus, emit, setStatus, getStatus };
