// src/tools/fs.js — File and directory tools
'use strict';

const fs     = require('fs');
const path   = require('path');
const config = require('../config');
const { truncate, resolve, formatBytes, rel, walk } = require('./util');

/** Show a find/replace snippet in messages without dumping the whole thing */
const preview = s => JSON.stringify(s.length > 80 ? s.slice(0, 80) + '…' : s);

/** Where does a failed "find" first diverge from the file? Lets the model fix it in one step. */
function nearMiss(content, find) {
  const lines = content.split('\n');
  const want  = find.split('\n');
  const i     = want.findIndex(l => l.trim());
  if (i < 0) return '';

  let best = null;
  lines.forEach((l, at) => {
    if (l.trim() !== want[i].trim()) return;
    const start = at - i;
    let k = 0;
    while (k < want.length && want[k] === lines[start + k]) k++;
    if (!best || k > best.k) best = { start, k };
  });
  if (!best) return '';

  const q    = s => s === undefined ? '(end of file)' : JSON.stringify(s.slice(0, 300));
  const at   = best.start + best.k;
  return `\nClosest match starts at line ${best.start + 1}; line ${best.k + 1} of "find" differs from file line ${at + 1}:\n  file: ${q(lines[at])}\n  find: ${q(want[best.k])}`;
}

const MAX_READ = 10 * 1024 * 1024; // bigger files are searched / sliced with shell tools, not loaded whole

/** Read a text file as LF-normalised text; remembers CRLF so edits can write it back unchanged */
function readText(abs, name) {
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${name}`);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`${name} is a directory — use list_directory`);
  if (st.size > MAX_READ) throw new Error(`${name} is ${formatBytes(st.size)} — too large to load; use search_in_files, or run_command with head / tail / sed -n`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error(`${name} looks like a binary file (${formatBytes(st.size)}) — not readable as text`);
  const raw = buf.toString('utf8');
  return { text: raw.replace(/\r\n/g, '\n'), raw };
}

/**
 * Write edited LF text back using the original file's line endings: all-CRLF stays CRLF, all-LF stays LF,
 * mixed files keep the original bytes of every untouched leading/trailing line (changed lines get the dominant ending).
 */
function saveText(abs, text, raw) {
  const crlfN = (raw.match(/\r\n/g) || []).length;
  const lfN   = (raw.match(/\n/g) || []).length - crlfN;
  if (!crlfN) return fs.writeFileSync(abs, text, 'utf8');
  if (!lfN)   return fs.writeFileSync(abs, text.replace(/\n/g, '\r\n'), 'utf8');
  const split = s => s.match(/[^\n]*\n|[^\n]+$/g) || [];
  const old = split(raw), neu = split(text);
  const norm = l => l.replace(/\r?\n$/, '\n');
  let i = 0;
  while (i < old.length && i < neu.length && norm(old[i]) === neu[i]) i++;
  let j = 0;
  while (j < old.length - i && j < neu.length - i && norm(old[old.length - 1 - j]) === neu[neu.length - 1 - j]) j++;
  const eol = crlfN > lfN ? '\r\n' : '\n';
  const mid = neu.slice(i, neu.length - j).map(l => l.replace(/\n$/, eol));
  fs.writeFileSync(abs, [...old.slice(0, i), ...mid, ...old.slice(old.length - j)].join(''), 'utf8');
}

/** Model-supplied snippets may carry CRLF; file text is compared in LF form */
const lf = s => s.replace(/\r\n/g, '\n');

/** Text for write tools: strings as-is, objects (e.g. a JSON file the model passed unquoted) serialised */
const asText = c => typeof c === 'string' ? c : (c !== null && typeof c === 'object' ? JSON.stringify(c, null, 2) : String(c));

function writeFile(filePath, content, append = false) {
  const abs = resolve(filePath);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) throw new Error(`${filePath} is a directory`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  (append ? fs.appendFileSync : fs.writeFileSync)(abs, asText(content), 'utf8');
}

/** real parent + basename (the leaf itself is not resolved, so a symlink is moved as a symlink) */
function realish(p) {
  const dir = path.dirname(p);
  if (dir === p) return p;
  try { return path.join(fs.realpathSync(dir), path.basename(p)); }
  catch { return path.join(realish(dir), path.basename(p)); }
}
const fold = p => process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;

/**
 * Guard for move/copy: refuses same file and nesting either way (an ancestor target would be wiped under overwrite).
 * Returns true for a case-only rename on a case-insensitive filesystem (foo -> Foo), which is legitimate.
 */
function checkPair(src, dst, from, to) {
  const a = realish(src), b = realish(dst);
  const [fa, fb] = [fold(a), fold(b)];
  if (a === b) throw new Error('Source and target are the same path');
  if (fa === fb) return true;
  if (fb.startsWith(fa + path.sep)) throw new Error(`Cannot move ${from} into itself (${to})`);
  if (fa.startsWith(fb + path.sep)) throw new Error(`${to} contains ${from} — refusing, it would destroy the source`);
  return false;
}

module.exports.tools = {

  // ── File Reading ────────────────────────────────────────────────────────────
  read_file: {
    description: 'Read a file with line numbers. The whole file is returned; only very long files come in chunks — the result then says which start_line to use next.',
    parameters: {
      path        : { type: 'string',  required: true,  description: 'Path to the file' },
      start_line  : { type: 'number',  required: false, description: 'First line to read (1-indexed, default 1)' },
      end_line    : { type: 'number',  required: false, description: 'Last line to read (inclusive)' },
    },
    async execute({ path: filePath, start_line, end_line }) {
      const lines = readText(resolve(filePath), filePath).text.split('\n');
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); // trailing newline is not a line
      const first  = Math.max(1, Number(start_line) || 1);
      const last   = Math.min(lines.length, Number(end_line) || lines.length);
      // Code reads need far more room than command output: up to a quarter of the context (~3 chars/token)
      const wanted = Math.max(config.MAX_OUTPUT_LENGTH * 2, Math.min(100_000, config.CONTEXT_LIMIT * 0.75));
      // The web chat takes one message of limited size: a chunk may fill half of it
      const budget = config.PROVIDER === 'api' ? wanted : Math.min(wanted, config.MAX_MESSAGE_CHARS * 0.5);

      // Whole lines only, so the model never edits around a silently cut middle
      const out = [];
      let size  = 0;
      let shown = first - 1;
      for (let i = first; i <= last; i++) {
        const line = `${i}: ${lines[i - 1]}`;
        if (out.length && size + line.length > budget) break;
        out.push(line.length > budget ? truncate(line, budget) : line);
        size += line.length + 1;
        shown = i;
      }

      const more = shown < last ? `\n… more: call read_file with start_line=${shown + 1}` : '';
      return `[${filePath} | lines ${first}–${shown} of ${lines.length}]\n${out.join('\n')}${more}`;
    },
  },

  // ── File Writing ────────────────────────────────────────────────────────────
  write_file: {
    description: 'Create or overwrite a file (parent directories are created), or append to it. For changing part of an existing file use replace_in_file.',
    parameters: {
      path    : { type: 'string',  required: true,  description: 'Destination file path' },
      content : { type: 'string',  required: true,  description: 'Full file content (or the text to append)' },
      append  : { type: 'boolean', required: false, description: 'Append instead of overwriting (default: false)' },
    },
    async execute({ path: filePath, content, append = false }) {
      writeFile(filePath, content, append);
      const text  = asText(content);
      const bytes = formatBytes(Buffer.byteLength(text, 'utf8'));
      return append
        ? `✓ Appended ${bytes} to ${filePath}`
        : `✓ Wrote ${bytes} (${text.split('\n').length} lines) → ${filePath}`;
    },
  },

  // ── Write Multiple Files (batch) ────────────────────────────────────────────
  write_files: {
    description: 'Write multiple files at once — useful for scaffolding projects.',
    parameters: {
      files: { type: 'array', required: true, description: 'Array of {path, content} objects' },
    },
    async execute({ files }) {
      if (!Array.isArray(files) || !files.length) throw new Error('"files" must be a non-empty array of {path, content}');
      files.forEach((f, i) => { // validate everything first: no half-written scaffold
        if (!f || typeof f.path !== 'string' || !f.path.trim() || f.content == null) throw new Error(`files[${i}] needs "path" and "content" — nothing was written`);
      });
      for (const f of files) writeFile(f.path, f.content);
      return `Wrote ${files.length} files:\n${files.map(f => `✓ ${f.path}`).join('\n')}`;
    },
  },

  // ── Find & Replace in File ──────────────────────────────────────────────────
  replace_in_file: {
    description: 'Edit a file by replacing text. "find" must match EXACTLY ONCE (copy it from read_file without line numbers, add surrounding lines to make it unique) unless all_occurrences=true.',
    parameters: {
      path           : { type: 'string',  required: true,  description: 'File path' },
      find           : { type: 'string',  required: true,  description: 'Exact text to find (or a JS regex with use_regex)' },
      replace        : { type: 'string',  required: true,  description: 'Replacement text (with use_regex, $1… refer to groups)' },
      use_regex      : { type: 'boolean', required: false, description: 'Treat "find" as a JS regex (default: false)' },
      all_occurrences: { type: 'boolean', required: false, description: 'Replace every match instead of requiring exactly one (default: false)' },
    },
    async execute({ path: filePath, find, replace, use_regex = false, all_occurrences = false }) {
      if (find === '') throw new Error('"find" must not be empty');
      const abs = resolve(filePath);
      const { text: content, raw } = readText(abs, filePath);
      find = lf(find); replace = lf(replace);
      let re = null;
      if (use_regex) {
        try { re = new RegExp(find, 'gm'); } catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
      }
      const count = re ? (content.match(re) || []).length : content.split(find).length - 1;

      if (count === 0) {
        throw new Error(`No match for ${preview(find)} in ${filePath} — read the file and copy the exact text (whitespace included)${use_regex ? '' : nearMiss(content, find)}`);
      }
      if (count > 1 && !all_occurrences) {
        throw new Error(`${preview(find)} matches ${count} times in ${filePath} — include more surrounding lines to make it unique, or set all_occurrences=true`);
      }

      // split/join: no "$&"-style substitution in plain replacements
      const updated = re ? content.replace(re, replace) : content.split(find).join(replace);
      saveText(abs, updated, raw);
      return `✓ Replaced ${count} occurrence(s) in ${filePath}`;
    },
  },

  // ── Move / Copy / Mkdir ─────────────────────────────────────────────────────
  move_file: {
    description: 'Move or rename a file or directory (parent directories of the target are created).',
    parameters: {
      from     : { type: 'string',  required: true,  description: 'Existing path' },
      to       : { type: 'string',  required: true,  description: 'New path' },
      overwrite: { type: 'boolean', required: false, description: 'Replace the target if it exists (default: false)' },
    },
    async execute({ from, to, overwrite = false }) {
      const src = resolve(from), dst = resolve(to);
      if (!fs.existsSync(src)) throw new Error(`Not found: ${from}`);
      const caseOnly = checkPair(src, dst, from, to);
      if (!caseOnly && fs.existsSync(dst) && !overwrite) throw new Error(`${to} already exists — set overwrite=true to replace it`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const move = () => {
        try { fs.renameSync(src, dst); }
        catch (e) {
          if (e.code !== 'EXDEV') throw e; // across devices: copy + delete
          try { fs.cpSync(src, dst, { recursive: true }); }
          catch (err) { fs.rmSync(dst, { recursive: true, force: true }); throw err; }
          fs.rmSync(src, { recursive: true, force: true });
        }
      };
      if (caseOnly || !fs.existsSync(dst)) move();
      else {
        // never delete the old target before the move succeeded: park it, move, then drop it (or put it back)
        const parked = `${dst}.old-${process.pid}-${Date.now()}`;
        fs.renameSync(dst, parked);
        try { move(); }
        catch (e) { fs.renameSync(parked, dst); throw e; }
        fs.rmSync(parked, { recursive: true, force: true });
      }
      return `✓ Moved ${from} → ${to}`;
    },
  },

  copy_file: {
    description: 'Copy a file or a whole directory (recursive). Parent directories of the target are created.',
    parameters: {
      from     : { type: 'string',  required: true,  description: 'Existing path' },
      to       : { type: 'string',  required: true,  description: 'Destination path' },
      overwrite: { type: 'boolean', required: false, description: 'Replace existing files at the destination (default: false)' },
    },
    async execute({ from, to, overwrite = false }) {
      const src = resolve(from), dst = resolve(to);
      if (!fs.existsSync(src)) throw new Error(`Not found: ${from}`);
      if (checkPair(src, dst, from, to)) throw new Error('Source and target are the same file');
      if (fs.existsSync(dst) && !overwrite) throw new Error(`${to} already exists — set overwrite=true to replace it`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true, force: overwrite });
      return `✓ Copied ${from} → ${to}`;
    },
  },

  make_directory: {
    description: 'Create a directory (and missing parents). Succeeds if it already exists.',
    parameters: {
      path: { type: 'string', required: true, description: 'Directory to create' },
    },
    async execute({ path: dirPath }) {
      const abs = resolve(dirPath);
      if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw new Error(`${dirPath} exists and is not a directory`);
      fs.mkdirSync(abs, { recursive: true });
      return `✓ Directory ready: ${dirPath}`;
    },
  },

  // ── Several edits in one file, all-or-nothing ───────────────────────────────
  multi_edit: {
    description: 'Apply several exact-text edits to ONE file atomically: every old_text must match exactly once (in the file as left by the previous edits), otherwise nothing is written.',
    parameters: {
      path : { type: 'string', required: true, description: 'File path' },
      edits: { type: 'array',  required: true, description: 'Array of {old_text, new_text}, applied in order' },
    },
    async execute({ path: filePath, edits }) {
      if (!Array.isArray(edits) || !edits.length) throw new Error('"edits" must be a non-empty array of {old_text, new_text}');
      const abs = resolve(filePath);
      let { text: content, raw } = readText(abs, filePath);
      edits.forEach((e, i) => {
        const at = `edit ${i + 1}/${edits.length}`;
        if (!e || typeof e.old_text !== 'string' || typeof e.new_text !== 'string') throw new Error(`${at}: needs string old_text and new_text — nothing was written`);
        if (e.old_text === '') throw new Error(`${at}: old_text must not be empty — nothing was written`);
        const [from, to] = [lf(e.old_text), lf(e.new_text)];
        const n = content.split(from).length - 1;
        if (n === 0) throw new Error(`${at}: no match for ${preview(from)} in ${filePath}${nearMiss(content, from)}\nNothing was written.`);
        if (n > 1)   throw new Error(`${at}: ${preview(from)} matches ${n} times — add surrounding lines to make it unique. Nothing was written.`);
        content = content.split(from).join(to);
      });
      saveText(abs, content, raw);
      return `✓ Applied ${edits.length} edit(s) to ${filePath}`;
    },
  },

  // ── Delete File ─────────────────────────────────────────────────────────────
  delete_file: {
    description: 'Permanently delete a file.',
    parameters: {
      path: { type: 'string', required: true, description: 'File to delete' },
    },
    async execute({ path: filePath }) {
      const abs = resolve(filePath);
      const st  = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!st) throw new Error(`File not found: ${filePath}`);
      if (st.isDirectory()) throw new Error(`${filePath} is a directory — delete_file only removes files`);
      fs.unlinkSync(abs);
      return `✓ Deleted ${filePath}`;
    },
  },

  // ── List Directory ──────────────────────────────────────────────────────────
  list_directory: {
    description: 'List files and folders in a directory, optionally recursive (node_modules, .git, dist, build are skipped).',
    parameters: {
      path        : { type: 'string',  required: false, description: 'Directory to list (default: working dir)' },
      recursive   : { type: 'boolean', required: false, description: 'Recurse into sub-directories (default: false)' },
      show_hidden : { type: 'boolean', required: false, description: 'Include hidden files starting with . (default: false)' },
    },
    async execute({ path: dirPath = '.', recursive = false, show_hidden = false }) {
      const abs = resolve(dirPath);
      if (!fs.existsSync(abs))             throw new Error(`Directory not found: ${dirPath}`);
      if (!fs.statSync(abs).isDirectory()) throw new Error(`${dirPath} is not a directory`);

      if (recursive) {
        const limit = 300;
        const all   = walk(abs, { hidden: show_hidden, limit });
        const body  = all.map(p => rel(p) + (p.endsWith(path.sep) ? '/' : '')).join('\n');
        return (body || '(empty)') + (all.length >= limit ? `\n… stopped at ${limit} entries — list a sub-directory or use find_files` : '');
      }

      // One level: show everything (node_modules too — tells the model deps are installed)
      const entries = fs.readdirSync(abs, { withFileTypes: true })
        .filter(e => show_hidden || !e.name.startsWith('.'))
        .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
      if (entries.length === 0) return `(empty directory: ${dirPath})`;

      const lines = entries.map(e => {
        if (e.isDirectory()) return `📁  ${e.name}/`;
        try { return `📄  ${e.name}  ${formatBytes(fs.statSync(path.join(abs, e.name)).size)}`; }
        catch { return `📄  ${e.name}`; }
      });
      return `[${dirPath}] — ${entries.length} items\n${lines.join('\n')}`;
    },
  },

};
