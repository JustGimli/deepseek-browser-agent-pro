// src/workdir.js — working-folder helpers: directory listing for the folder picker and the remembered/recent folders
'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const MAX_RECENT = 8;
const stateFile = () => path.join(os.homedir(), '.deepseek-agent', 'state.json');
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** Absolute path of `dirPath` (empty = home, leading "~" expanded). Throws if it is not a directory. */
function resolveDir(dirPath) {
  const home = os.homedir();
  let p = typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : home;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(1));
  p = path.resolve(p);
  if (!isDir(p)) throw new Error(`Not a directory: ${p}`);
  return p;
}

/** Subfolders of `dirPath` (empty = home, leading "~" expanded; 'drives' lists drive roots on Windows). Throws if it is not a directory. */
function listDirs(dirPath) {
  const home = os.homedir();
  if (process.platform === 'win32' && dirPath === 'drives') {
    const dirs = [];
    for (let c = 65; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; if (isDir(d)) dirs.push(d); }
    return { path: '', parent: null, home, sep: path.sep, dirs, hidden: [] };
  }
  const p = resolveDir(dirPath);
  let entries;
  try { entries = fs.readdirSync(p, { withFileTypes: true }); }
  catch (err) { throw new Error(`Cannot read ${p}: ${err.code || err.message}`); }
  const dirs = [], hidden = [];
  for (const e of entries) {
    if (!(e.isDirectory() || (e.isSymbolicLink() && isDir(path.join(p, e.name))))) continue;
    (e.name.startsWith('.') ? hidden : dirs).push(e.name);
  }
  const byName = (a, b) => a.toLowerCase().localeCompare(b.toLowerCase());
  const up = path.dirname(p);
  const parent = up !== p ? up : (process.platform === 'win32' ? 'drives' : null);
  return { path: p, parent, home, sep: path.sep, dirs: dirs.sort(byName), hidden: hidden.sort(byName) };
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return { lastDir: typeof s.lastDir === 'string' ? s.lastDir : null, recentDirs: Array.isArray(s.recentDirs) ? s.recentDirs.filter(d => typeof d === 'string') : [] };
  } catch { return { lastDir: null, recentDirs: [] }; }
}

/** Remember `dir` as the last and most recent folder */
function remember(dir) {
  const s = readState();
  s.lastDir = dir;
  s.recentDirs = [dir, ...s.recentDirs.filter(d => d !== dir)].slice(0, MAX_RECENT);
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const tmp = stateFile() + '.tmp'; // write + rename: never a half-written file
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, stateFile());
  } catch {}
}

const recent  = () => readState().recentDirs.filter(isDir);
const lastDir = () => { const d = readState().lastDir; return d && isDir(d) ? d : null; };

module.exports = { resolveDir, listDirs, remember, recent, lastDir, MAX_RECENT };
