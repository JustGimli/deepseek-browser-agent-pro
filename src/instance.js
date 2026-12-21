// src/instance.js — single instance handoff over a user-private Unix socket
'use strict';

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const socketPath = () => path.join(os.homedir(), '.deepseek-agent', 'panel.sock');

function legacyPanelRunning() {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.deepseek-agent', 'panel.lock'), 'utf8'));
    if (!Number.isInteger(lock.pid) || lock.pid <= 0) return false;
    process.kill(lock.pid, 0);
    return fs.readFileSync(`/proc/${lock.pid}/cmdline`, 'utf8').includes('/src/index.js');
  } catch { return false; }
}

function secureRoot() {
  const root = path.dirname(socketPath());
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error(`Managed directory is a symbolic link: ${root}`);
  fs.chmodSync(root, 0o700);
}

function handoff(dir, socket = socketPath()) {
  return new Promise(resolve => {
    const client = net.createConnection(socket);
    let answer = '';
    client.setTimeout(2000);
    client.on('connect', () => client.write(JSON.stringify({ dir: dir || null }) + '\n'));
    client.on('data', chunk => { answer += chunk; });
    client.on('end', () => resolve(answer.trim() === 'ok'));
    client.on('timeout', () => { client.destroy(); resolve(false); });
    client.on('error', () => resolve(false));
  });
}

async function listen(open, socket = socketPath()) {
  if (socket === socketPath()) secureRoot();
  else fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  const server = net.createServer(client => {
    let raw = '';
    let handling = false;
    client.setTimeout(2000, () => client.destroy());
    client.on('error', () => {});
    client.on('data', async chunk => {
      if (handling) return;
      raw += chunk;
      if (raw.length > 4096) return client.destroy();
      if (!raw.includes('\n')) return;
      handling = true;
      try {
        const request = JSON.parse(raw.trim());
        if (request.dir != null && typeof request.dir !== 'string') throw new Error('Bad directory');
        await open(request.dir);
        if (!client.destroyed) client.end('ok\n');
      } catch { if (!client.destroyed) client.end('error\n'); }
    });
  });
  const bind = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => { server.removeListener('error', reject); resolve(); });
  });
  try {
    await bind();
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const refused = await new Promise(resolve => {
      const probe = net.createConnection(socket);
      probe.setTimeout(2000, () => { probe.destroy(); resolve(false); });
      probe.on('connect', () => { probe.destroy(); resolve(false); });
      probe.on('error', cause => resolve(cause.code === 'ECONNREFUSED'));
    });
    if (!refused) throw error;
    const stale = fs.lstatSync(socket);
    if (!stale.isSocket()) throw error;
    const again = fs.lstatSync(socket);
    if (again.ino !== stale.ino || again.dev !== stale.dev) throw error;
    fs.unlinkSync(socket);
    await bind();
  }
  fs.chmodSync(socket, 0o600);
  const identity = fs.lstatSync(socket);
  return {
    close() {
      return new Promise((resolve, reject) => server.close(() => {
        try {
          const current = fs.lstatSync(socket);
          if (current.ino === identity.ino && current.dev === identity.dev) fs.unlinkSync(socket);
        } catch (error) { if (error.code !== 'ENOENT') return reject(error); }
        resolve();
      }));
    },
  };
}

module.exports = { socketPath, secureRoot, legacyPanelRunning, handoff, listen };
