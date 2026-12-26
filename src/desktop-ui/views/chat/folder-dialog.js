import { $, el, icon } from '../../core/dom.js';
import { home, setHome, shortPath } from '../../core/format.js';
import { S } from '../../core/store.js';
import { api } from '../../core/api.js';
import { toast } from '../../ui/toast.js';
import { openDialog } from '../../ui/dialog.js';

const dir = { cur: null, hidden: false, seq: 0 };

function dirRows(ul, names, toPath, label) {
  ul.textContent = '';
  for (const n of names) {
    ul.append(el('li', null, el('button', { type: 'button', title: toPath(n), onclick: () => loadDir(toPath(n)) }, icon('folder'), el('span', { text: label ? label(n) : n }))));
  }
}
async function loadDir(p) {
  const my = ++dir.seq, err = $('dir-err'), list = $('dir-list');
  err.textContent = '';
  list.setAttribute('aria-busy', 'true');
  let r;
  try { r = await api('GET', '/api/dirs' + (p != null ? '?path=' + encodeURIComponent(p) : '')); }
  catch (e) { if (my === dir.seq) { err.textContent = e.message; list.removeAttribute('aria-busy'); } return; }
  if (my !== dir.seq) return;
  list.removeAttribute('aria-busy');
  dir.cur = r; setHome(r.home || home);
  const pathInput = $('dir-path');
  pathInput.value = r.path;
  pathInput.scrollLeft = pathInput.scrollWidth; // long paths: keep the current folder name visible
  $('dir-up').hidden = r.parent == null;
  $('dir-ok').disabled = !r.path; // virtual "drives" listing has no path to select
  renderDirList();
  const rec = (r.recent || []).filter((x) => x !== r.path);
  $('dir-recent-title').hidden = !rec.length;
  dirRows($('dir-recent'), rec, (x) => x, (x) => shortPath(x, 60));
  list.scrollTop = 0;
}
function renderDirList() {
  const r = dir.cur; if (!r) return;
  const names = [...(r.dirs || []), ...(dir.hidden ? r.hidden || [] : [])].sort((a, b) => a.localeCompare(b));
  const join = (n) => (r.path === '' ? n : r.path.endsWith(r.sep) ? r.path + n : r.path + r.sep + n);
  dirRows($('dir-list'), names, join);
  if (!names.length) $('dir-list').append(el('li', { class: 'none', text: 'Подпапок нет' }));
}
function openDirPicker() {
  if (S.status.busy) return;
  $('dir-note').hidden = !S.messages.some((m) => m.role === 'user');
  $('dir-list').textContent = '';
  $('dir-recent-title').hidden = true; $('dir-recent').textContent = '';
  $('dir-show-hidden').checked = dir.hidden;
  openDialog($('dir-dialog'));
  loadDir(S.status.workingDir || null);
  $('dir-path').focus();
}
async function chooseDir() {
  const p = dir.cur && dir.cur.path; if (!p) return;
  const btn = $('dir-ok'); btn.disabled = true;
  try { await api('POST', '/api/workdir', { path: p }); }
  catch (e) { $('dir-err').textContent = e.message; btn.disabled = false; return; }
  btn.disabled = false;
  $('dir-dialog').close();
  toast('Папка: ' + shortPath(p), 'ok');
}

export function init() {
  $('btn-dir').addEventListener('click', openDirPicker);
  $('dir-close').addEventListener('click', () => $('dir-dialog').close());
  $('dir-cancel').addEventListener('click', () => $('dir-dialog').close());
  $('dir-ok').addEventListener('click', chooseDir);
  $('dir-up').addEventListener('click', () => dir.cur && dir.cur.parent != null && loadDir(dir.cur.parent));
  $('dir-form').addEventListener('submit', (e) => { e.preventDefault(); loadDir($('dir-path').value.trim()); });
  $('dir-show-hidden').addEventListener('change', (e) => { dir.hidden = e.target.checked; renderDirList(); });
}
