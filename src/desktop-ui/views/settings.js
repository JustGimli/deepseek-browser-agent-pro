import { $, el } from '../core/dom.js';
import { same } from '../core/format.js';
import { S, subscribe, notify } from '../core/store.js';
import { act } from '../ui/act.js';
import { toast } from '../ui/toast.js';
import { getTheme, setTheme } from '../ui/theme.js';

function markDirty(dirty) {
  const dot = $('nav-settings-dot');
  dot.hidden = !dirty;
  if (dirty) dot.parentElement.setAttribute('aria-description', 'Есть несохранённые изменения');
  else dot.parentElement.removeAttribute('aria-description');
}

const GROUPS = [
  { title: 'Подключение', hint: 'Браузер DeepSeek или OpenAI-совместимый API. Для API укажите адрес и ключ; модель можно выбрать прямо в чате.', keys: ['PROVIDER', 'API_BASE_URL', 'API_MODEL', 'API_KEY'] },
  { title: 'Браузер', hint: 'Окно DeepSeek, прокси и ожидание ответа.', keys: ['HEADLESS', 'PROXY', 'RESPONSE_TIMEOUT', 'STABLE_DELAY', 'SEND_DELAY', 'BUSY_MAX_RETRIES', 'BUSY_RETRY_DELAY'] },
  { title: 'Агент', hint: 'Лимиты шагов и контекста, свои инструкции.', keys: ['MAX_ITERATIONS', 'CONTEXT_LIMIT', 'CONTEXT_ROLLOVER', 'MAX_OUTPUT_LENGTH', 'EXTRA_INSTRUCTIONS'] },
  { title: 'Субагенты и отказоустойчивость', hint: 'Задачи автоматически распределяются по отдельным профилям; каждый профиль использует свою сессию, прокси и лимитер. Если профилей не хватает, оставшиеся задачи открываются во вкладках главного аккаунта.', keys: ['SUBAGENTS_ENABLED', 'MAX_SUBAGENTS', 'SUBAGENT_RATE', 'SUBAGENT_RETRIES', 'SUBAGENT_RETRY_DELAY'] },
  { title: 'MCP', hint: 'Внешние MCP-серверы с дополнительными инструментами.', keys: ['mcpServers', 'MCP_START_TIMEOUT', 'MCP_CALL_TIMEOUT'] },
];
const RELAUNCH = new Set(['HEADLESS', 'PROXY', 'PROVIDER']);
const API_BASE_URLS = ['https://api.quotum.org/v1', 'https://api.openai.com/v1', 'https://openrouter.ai/api/v1', 'https://api.deepseek.com', 'https://api.groq.com/openai/v1', 'http://localhost:11434/v1'];
export const form = { fields: [], dirty: false, profile: null };
let stale = false; // a render was skipped because the view was hidden

const normalize = (type, v) => (type === 'boolean' ? !!v : type === 'number' || type === 'json' ? (v === undefined ? null : v) : v == null ? '' : String(v));

function buildField(s, v) {
  const id = 'set-' + s.key;
  const f = { key: s.key, type: s.type, orig: normalize(s.type, v), err: '', value: null };
  let input;
  if (s.type === 'boolean') { input = el('input', { type: 'checkbox', id, name: s.key }); input.checked = f.orig; }
  else if (s.key === 'PROVIDER') { input = el('select', { id, name: s.key }, el('option', { value: 'browser', text: 'Браузер DeepSeek' }), el('option', { value: 'api', text: 'OpenAI-совместимый API' })); input.value = f.orig; }
  else if (s.key === 'SUBAGENT_RATE') input = el('input', { type: 'number', id, name: s.key, min: 1, step: 1, value: f.orig.perMin, autocomplete: 'off' });
  else if (s.type === 'number') input = el('input', { type: 'number', id, name: s.key, step: 'any', value: f.orig == null ? '' : f.orig });
  else if (s.type === 'json') { input = el('textarea', { id, name: s.key, rows: 5, spellcheck: 'false', class: 'mono', autocomplete: 'off' }); input.value = f.orig == null ? '' : JSON.stringify(f.orig, null, 2); }
  else if (s.key === 'EXTRA_INSTRUCTIONS') { input = el('textarea', { id, name: s.key, rows: 4, autocomplete: 'off' }); input.value = f.orig; }
  else input = el('input', { type: ['PROXY', 'API_KEY'].includes(s.key) ? 'password' : s.key === 'API_BASE_URL' ? 'url' : 'text', id, name: s.key, value: f.orig, autocomplete: 'off', spellcheck: 'false' });
  f.input = input;
  f.errNode = el('div', { class: 'e', role: 'alert' });
  const desc = [(s.description || '').trim().replace(/([^.!?])$/, '$1.'), RELAUNCH.has(s.key) ? 'Применение перезапускает браузер (только когда агент свободен).' : ''].filter((x) => x && x !== '.').join(' ');
  const head = el('div', { class: 'field-head' }, el('label', { class: 'title', for: id, text: s.label || s.key }), el('span', { class: 'key', text: s.key }));
  const descNode = desc.trim() ? el('div', { class: 'desc', text: desc.trim() }) : null;
  f.node = s.type === 'boolean'
    ? el('div', { class: 'field bool' }, head, descNode, el('label', { class: 'tog' }, input, el('span', { class: 'switch', 'aria-hidden': 'true' })))
    : el('div', { class: 'field' }, head, descNode, input, f.errNode);
  if (s.key === 'API_BASE_URL') {
    input.setAttribute('list', 'api-base-urls');
    f.node.append(el('datalist', { id: 'api-base-urls' }, ...API_BASE_URLS.map((url) => el('option', { value: url }))));
  }
  const update = () => { readField(f); markField(f); refreshBar(); };
  input.addEventListener('input', update); input.addEventListener('change', update);
  return f;
}
/** Kept in this browser, applied at once: not a profile setting and not part of the save bar. */
function appearance() {
  const choice = ([value, text]) => {
    const input = el('input', { type: 'radio', name: 'theme', value, onchange: () => setTheme(value) });
    input.checked = getTheme() === value;
    return el('label', null, input, text);
  };
  return el('section', { class: 'card' }, el('h3', { text: 'Внешний вид' }),
    el('fieldset', { class: 'choices' }, el('legend', { text: 'Тема' }),
      ...[['system', 'Системная'], ['light', 'Светлая'], ['dark', 'Тёмная']].map(choice)),
    el('p', { class: 'group-hint', text: 'Ctrl + и Ctrl − меняют масштаб всего окна.' }));
}
function markField(f) {
  f.node.classList.toggle('invalid', !!f.err);
  f.node.classList.toggle('dirty', !f.err && !same(f.value, f.orig));
  f.input.setAttribute('aria-invalid', String(!!f.err));
  f.errNode.textContent = f.err;
}
function readField(f) {
  const i = f.input; f.err = '';
  if (f.key === 'SUBAGENT_RATE') {
    const perMin = Number(i.value);
    if (!Number.isSafeInteger(perMin) || perMin < 1 || i.value.trim() === '') f.err = 'Укажите целое число больше нуля';
    else f.value = { ...f.orig, perMin };
  } else if (f.type === 'boolean') f.value = i.checked;
  else if (f.type === 'number') {
    if (i.value.trim() === '') { if (f.orig == null) f.value = null; else f.err = 'Нужно число'; }
    else if (!Number.isFinite(Number(i.value))) f.err = 'Нужно число';
    else f.value = Number(i.value);
  } else if (f.type === 'json') {
    try { f.value = i.value.trim() === '' ? null : JSON.parse(i.value); } catch (x) { f.err = 'Некорректный JSON: ' + x.message; }
  } else if (f.key === 'API_BASE_URL') {
    f.value = i.value.trim();
    try { if (!['http:', 'https:'].includes(new URL(f.value).protocol)) throw new Error(); }
    catch { f.err = 'Укажите адрес API с http:// или https://'; }
  } else f.value = i.value;
  return f;
}
export function renderSettings() {
  stale = $('view-settings').hidden;
  if (stale) { form.dirty = false; markDirty(false); return; } // edits are discarded either way
  const root = $('settings-form'); root.textContent = '';
  form.fields = [];
  form.profile = S.profiles?.active || S.status.profile || null;
  const page = el('div', { class: 'page' }, el('h2', { text: 'Настройки' }), el('p', { class: 'lead', text: 'Сохраняются в активный профиль: ' + (S.status.profile || '—') + '.' }));
  root.append(page);
  page.append(appearance());
  if (!S.settings || !S.settings.schema) { page.append(el('p', { class: 'muted', text: 'Загрузка…' })); return; }
  const { values, schema } = S.settings;
  const byKey = new Map(schema.map((s) => [s.key, s]));
  const placed = new Set(GROUPS.flatMap((g) => g.keys));
  const groups = GROUPS.concat({ title: 'Дополнительно', hint: '', keys: schema.map((s) => s.key).filter((k) => !placed.has(k)) });
  for (const g of groups) {
    const specs = g.keys.map((k) => byKey.get(k)).filter(Boolean);
    if (!specs.length) continue;
    const card = el('section', { class: 'card' }, el('h3', { text: g.title }), g.hint ? el('p', { class: 'group-hint', text: g.hint }) : null);
    for (const s of specs) { const f = buildField(s, values[s.key]); form.fields.push(f); card.append(f.node); }
    page.append(card);
  }
  root.append(el('div', { class: 'savebar', id: 'savebar' }, el('div', null,
    el('span', { class: 'state', id: 'save-state', role: 'status' }),
    el('button', { type: 'button', id: 'btn-reset', class: 'ghost', text: 'Сбросить', onclick: renderSettings }),
    el('button', { type: 'submit', id: 'btn-save', class: 'primary', text: 'Сохранить' }))));
  form.fields.forEach(readField);
  refreshBar();
  if (form.saving) form.fields.forEach(f => { f.input.disabled = true; });
}
function refreshBar() {
  const changed = form.fields.filter((f) => !f.err && !same(f.value, f.orig)).length;
  const bad = form.fields.filter((f) => f.err).length;
  form.dirty = changed > 0 || bad > 0;
  markDirty(form.dirty);
  const st = $('save-state'); if (!st) return;
  $('savebar').classList.toggle('dirty', form.dirty);
  st.classList.toggle('bad', bad > 0);
  st.textContent = form.saving ? 'Сохранение…' : bad ? 'Исправьте ошибки в полях: ' + bad : changed ? 'Несохранённых изменений: ' + changed : 'Все изменения сохранены';
  $('btn-save').disabled = form.saving || !changed || bad > 0; $('btn-reset').disabled = form.saving || !form.dirty;
}
async function saveSettings(e) {
  e.preventDefault();
  if (form.saving) return;
  if (form.profile && form.profile !== (S.profiles?.active || S.status.profile)) {
    form.dirty = false; renderSettings(); toast('Профиль изменился — форма обновлена', 'bad'); return;
  }
  form.fields.forEach((f) => { readField(f); markField(f); });
  const bad = form.fields.find((f) => f.err);
  if (bad) { bad.input.focus(); refreshBar(); return; }
  const values = {};
  for (const f of form.fields) if (!same(f.value, f.orig)) values[f.key] = f.value;
  if (!Object.keys(values).length) return;
  form.saving = true;
  form.fields.forEach(f => { f.input.disabled = true; });
  $('btn-save').disabled = $('btn-reset').disabled = true;
  $('save-state').textContent = 'Сохранение…';
  if (await act('PUT', '/api/settings', { values, profile: form.profile }, 'Настройки сохранены')) {
    const fresh = await act('GET', '/api/settings');
    if (fresh) S.settings = fresh;
    form.saving = false;
    renderSettings();
  } else {
    form.saving = false;
    form.fields.forEach(f => { f.input.disabled = false; });
    refreshBar();
  }
}

/** A setting saved from outside the form. Unsaved edits stay; an untouched field follows the new value. */
function followSaved({ key, value }) {
  const f = form.fields.find((item) => item.key === key);
  if (f && !f.err && same(f.value, f.orig)) { f.input.value = f.orig = f.value = value; }
}
export function focusApiSettings() {
  const field = $('set-PROVIDER');
  if (field) { field.value = 'api'; field.dispatchEvent(new Event('change')); $('set-API_KEY').focus(); }
}
/** Re-read settings when the view opens, unless the user has unsaved edits. */
export function refreshSettings() {
  if (stale) renderSettings();
  if (!form.dirty) act('GET', '/api/settings').then((s) => { if (s && !form.dirty) { S.settings = s; renderSettings(); notify('status'); } });
}
export function init() {
  $('settings-form').addEventListener('submit', saveSettings);
  window.addEventListener('beforeunload', (e) => { if (form.dirty) e.preventDefault(); });
  subscribe('settings', () => { if (!form.dirty) renderSettings(); });
  subscribe('profile-reset', () => { form.dirty = false; });
  subscribe('setting-saved', followSaved);
}
