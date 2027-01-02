import { $, el } from '../core/dom.js';
import { same } from '../core/format.js';
import { S, subscribe, notify } from '../core/store.js';
import { act } from '../ui/act.js';
import { toast } from '../ui/toast.js';
import { getTheme, setTheme } from '../ui/theme.js';
import { button } from '../ui/button.js';
import { field, secretField, proxyToggle } from '../ui/field.js';
import { switchControl } from '../ui/switch.js';

function markDirty(dirty) {
  const dot = $('nav-settings-dot');
  dot.hidden = !dirty;
  if (dirty) dot.parentElement.setAttribute('aria-description', 'Есть несохранённые изменения');
  else dot.parentElement.removeAttribute('aria-description');
}

const GROUPS = [
  { title: 'Подключение', hint: 'Браузер DeepSeek, DeepSeek API или другой OpenAI-совместимый API. Адрес, модель и ключ нужны только для API.', keys: ['PROVIDER', 'API_BASE_URL', 'API_MODEL', 'API_KEY'] },
  { title: 'Браузер', hint: 'Окно, прокси и ожидания. Паузы и повторы действуют только в режиме браузера.', keys: ['HEADLESS', 'PROXY', 'RESPONSE_TIMEOUT', 'STABLE_DELAY', 'SEND_DELAY', 'BUSY_MAX_RETRIES', 'BUSY_RETRY_DELAY'] },
  { title: 'Агент', hint: 'Лимиты шагов и контекста, свои инструкции.', keys: ['MAX_ITERATIONS', 'CONTEXT_LIMIT', 'CONTEXT_ROLLOVER', 'MAX_MESSAGE_CHARS', 'MAX_OUTPUT_LENGTH', 'EXTRA_INSTRUCTIONS'] },
  { title: 'Субагенты', hint: 'Каждый работает в своём профиле; если профилей не хватает, то во вкладке основного аккаунта.', keys: ['SUBAGENTS_ENABLED', 'MAX_SUBAGENTS', 'SUBAGENT_RATE', 'SUBAGENT_RETRIES', 'SUBAGENT_RETRY_DELAY'] },
  { title: 'MCP', hint: 'Внешние серверы с дополнительными инструментами.', keys: ['mcpServers', 'MCP_START_TIMEOUT', 'MCP_CALL_TIMEOUT'] },
];
/** Russian texts for the schema keys; an unknown key keeps the schema's own label and description. */
export const TEXT = {
  PROVIDER: { label: 'Через что работает агент', desc: 'Браузер с вашим входом в DeepSeek или API с ключом.' },
  API_BASE_URL: { label: 'Адрес API', desc: 'Корневой адрес DeepSeek API или другого OpenAI-совместимого. Смена адреса в режиме API начинает новый чат (только когда агент свободен).' },
  API_MODEL: { label: 'Модель', desc: 'Идентификатор модели у поставщика API. Её можно сменить и в чате.' },
  API_KEY: { label: 'Ключ API', desc: 'Хранится локально в профиле.' },
  HEADLESS: { label: 'Скрывать окно браузера', desc: 'Chromium работает без окна. Сначала войдите в DeepSeek с видимым окном.' },
  PROXY: { label: 'Прокси', desc: 'http://, https:// или socks5://. Пустое поле: без прокси. Только для браузера: запросы к API идут напрямую.' },
  RESPONSE_TIMEOUT: { label: 'Ожидание ответа', desc: 'Сколько ждать, если новый текст ответа не появляется. В режиме API это время на весь ответ, только если платформа не передаёт его по частям.', unit: 'мс' },
  STABLE_DELAY: { label: 'Пауза перед концом ответа', desc: 'Ответ считается готовым, если текст не менялся это время.', unit: 'мс' },
  SEND_DELAY: { label: 'Пауза перед отправкой', desc: 'Между вводом сообщения и отправкой.', unit: 'мс' },
  BUSY_MAX_RETRIES: { label: 'Повторы при занятом сервере', desc: 'Сколько раз нажать «Продолжить» или отправить сообщение заново, когда DeepSeek сообщает, что сервер занят.' },
  BUSY_RETRY_DELAY: { label: 'Пауза между повторами', desc: 'Перед первым повтором. С каждым повтором удваивается, но не больше минуты.', unit: 'мс' },
  MAX_ITERATIONS: { label: 'Шагов на задачу', desc: 'После этого числа шагов агент останавливается, работу можно продолжить.' },
  CONTEXT_LIMIT: { label: 'Размер контекста', desc: 'Оценка, сколько токенов помещается в один чат. Для DeepSeek API значение по умолчанию 256000 означает 1 048 576 (его настоящее окно); другое берётся как есть.', unit: 'токенов' },
  CONTEXT_ROLLOVER: { label: 'Когда начинать новый чат', desc: 'Доля контекста от 0 до 1. После неё агент кратко пересказывает чат и продолжает в новом.' },
  MAX_OUTPUT_LENGTH: { label: 'Длина результата инструмента', desc: 'Сколько символов результата видит модель. Чтение файла отдаёт до 100 000 символов (не больше четверти контекста, а в режиме браузера — не больше половины длины одного сообщения).', unit: 'символов' },
  MAX_MESSAGE_CHARS: { label: 'Длина одного сообщения', desc: 'Сколько символов агент вводит в веб-чат за раз; середина более длинного сохраняется в файл. Не меньше 25 000.', unit: 'символов' },
  EXTRA_INSTRUCTIONS: { label: 'Свои инструкции', desc: 'Добавляются в системные инструкции каждого нового чата.' },
  SUBAGENTS_ENABLED: { label: 'Субагенты', desc: 'Главный агент может раздавать части работы другим агентам.' },
  MAX_SUBAGENTS: { label: 'Субагентов одновременно' },
  SUBAGENT_RATE: { label: 'Сообщений в минуту', desc: 'Максимум отправок в DeepSeek для активного профиля и всех его вкладок. В режиме API значение по умолчанию 6 означает 120.' },
  SUBAGENT_RETRIES: { label: 'Повторы при сбое', desc: 'Сколько раз перезапустить агента в новом чате после лимита API, долгого ответа или сбоя сети и браузера. При лимите веб-чата агент останавливается.' },
  SUBAGENT_RETRY_DELAY: { label: 'Пауза перед повтором', desc: 'С каждым повтором удваивается.', unit: 'мс' },
  WEB_TIMEOUT: { label: 'Ожидание веб-инструментов', desc: 'Для инструментов browser_*.', unit: 'мс' },
  MCP_START_TIMEOUT: { label: 'Запуск MCP-сервера', unit: 'мс' },
  MCP_CALL_TIMEOUT: { label: 'Вызов инструмента MCP', unit: 'мс' },
  mcpServers: { label: 'MCP-серверы', desc: 'JSON, например {"name": {"command": "npx", "args": []}}. Применяется после перезапуска приложения.' },
  DEBUG: { label: 'Подробный журнал', desc: 'Больше служебных строк в чате.' },
};
const RELAUNCH = new Set(['HEADLESS', 'PROXY', 'PROVIDER']);
const SECRETS = new Set(['PROXY', 'API_KEY']);
const SECRET_MASK = '__DSA_SECRET__'; // what src/profiles.js sends instead of a stored secret
const DEFAULT_BASE_URL = 'https://api.openai.com/v1'; // the built-in default in src/config.js
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const API_BASE_URLS = [DEEPSEEK_BASE_URL, 'https://api.quotum.org/v1', DEFAULT_BASE_URL, 'https://openrouter.ai/api/v1', 'https://api.groq.com/openai/v1', 'http://localhost:11434/v1'];
export const form = { fields: [], dirty: false, profile: null };
let stale = false; // a render was skipped because the view was hidden

const normalize = (type, v) => (type === 'boolean' ? !!v : type === 'number' || type === 'json' ? (v === undefined ? null : v) : v == null ? '' : String(v));

function writeField(f, v) {
  const i = f.input;
  if (f.type === 'boolean') i.checked = !!v;
  else if (f.key === 'SUBAGENT_RATE') i.value = v?.perMin ?? '';
  else if (f.type === 'json') i.value = v == null ? '' : JSON.stringify(v, null, 2);
  else i.value = v ?? '';
  f.sync?.();
}
function control(s, id) {
  const base = { id, name: s.key, autocomplete: 'off' };
  if (s.key === 'PROVIDER') return el('select', base, el('option', { value: 'browser', text: 'Браузер DeepSeek' }), el('option', { value: 'api', text: 'DeepSeek API или другой OpenAI-совместимый' }));
  if (s.key === 'SUBAGENT_RATE') return el('input', { ...base, type: 'number', min: 1, step: 1 });
  if (s.type === 'number') return el('input', { ...base, type: 'number', step: 'any' });
  if (s.type === 'json') return el('textarea', { ...base, rows: 5, spellcheck: 'false', class: 'mono' });
  if (s.key === 'EXTRA_INSTRUCTIONS') return el('textarea', { ...base, rows: 4 });
  return el('input', { ...base, type: SECRETS.has(s.key) ? 'password' : s.key === 'API_BASE_URL' ? 'url' : 'text', spellcheck: 'false' });
}
function buildField(s, v) {
  const id = 'set-' + s.key;
  const text = TEXT[s.key] || { label: s.label || s.key, desc: s.description };
  const f = { key: s.key, type: s.type, orig: normalize(s.type, v), err: '', value: null };
  const hint = [text.desc, RELAUNCH.has(s.key) ? 'Сохранение перезапускает браузер (только когда агент свободен).' : ''].filter(Boolean).join(' ');
  const boolean = s.type === 'boolean';
  const toggle = boolean ? switchControl({ label: '', id, name: s.key }) : null;
  const input = f.input = toggle?.input || control(s, id);
  const built = field({ label: text.label, hint, input });
  f.node = built.node;
  f.setError = built.setError;
  f.node.className = 'form-field field' + (boolean ? ' bool' : '');
  const label = f.node.querySelector('label');
  label.title = s.key;
  f.mark = el('span', { class: 'changed', text: 'изменено', hidden: true });
  f.revert = button({ label: 'Вернуть', kind: 'ghost', hidden: true, 'aria-label': 'Вернуть: ' + text.label, onclick: () => { writeField(f, f.orig); update(); input.focus(); } });
  f.node.prepend(el('div', { class: 'field-head' }, label, f.mark, f.revert));
  if (toggle) { toggle.node.prepend(input); f.node.append(toggle.node); } // field() took the input out of its switch
  if (text.unit) {
    const unit = el('span', { class: 'unit', id: id + '-unit', text: text.unit });
    input.setAttribute('aria-describedby', unit.id + ' ' + input.getAttribute('aria-describedby'));
    const row = el('div', { class: 'unit-row' });
    input.replaceWith(row);
    row.append(input, unit);
  }
  if (SECRETS.has(s.key)) {
    const slot = el('div');
    input.replaceWith(slot);
    const { node, toggle } = secretField(input);
    slot.replaceWith(node);
    // A stored secret arrives as a marker: there is nothing to show, and typing must replace it whole.
    f.sync = () => {
      toggle.hidden = input.value === SECRET_MASK;
      if (toggle.hidden && input.type === 'text') proxyToggle(input, toggle);
    };
    input.addEventListener('focus', () => { if (input.value === SECRET_MASK) input.select(); });
  }
  if (s.key === 'API_BASE_URL') {
    input.setAttribute('list', 'api-base-urls');
    f.node.append(el('datalist', { id: 'api-base-urls' }, ...API_BASE_URLS.map((url) => el('option', { value: url }))));
  }
  writeField(f, f.orig);
  function update() { form.failed = false; f.sync?.(); readField(f); markField(f); refreshBar(); }
  const typed = () => { f.suggested = false; update(); };
  input.addEventListener('input', typed); input.addEventListener('change', typed);
  return f;
}
/**
 * DeepSeek is what a new user gets with API mode. The built-in default stays OpenAI (profiles store only
 * differences from it), so the address is filled in as a visible unsaved draft, and only while no key is stored.
 */
function suggestDeepSeek() {
  const [provider, base, key] = ['PROVIDER', 'API_BASE_URL', 'API_KEY'].map((k) => form.fields.find((f) => f.key === k));
  if (!provider || !base || !key || key.orig || base.orig !== DEFAULT_BASE_URL) return;
  const api = provider.input.value === 'api';
  if (api ? base.input.value !== base.orig : !base.suggested || base.input.value !== DEEPSEEK_BASE_URL) return;
  writeField(base, api ? DEEPSEEK_BASE_URL : base.orig);
  base.input.dispatchEvent(new Event('change'));
  base.suggested = api;
}
/** Kept in this browser, applied at once: not a profile setting and not part of the save bar. */
function appearance() {
  const choice = ([value, text]) => {
    const input = el('input', { type: 'radio', name: 'theme', value, onchange: () => setTheme(value) });
    input.checked = getTheme() === value;
    return el('label', null, input, text);
  };
  return [el('fieldset', { class: 'choices' }, el('legend', { text: 'Тема' }),
    ...[['system', 'Системная'], ['light', 'Светлая'], ['dark', 'Тёмная']].map(choice))];
}
function section(title, hint, nodes) {
  return el('section', { class: 'group', 'aria-label': title }, el('h3', { text: title }), hint ? el('p', { class: 'group-hint', text: hint }) : null, ...nodes);
}

let picked = null; // the group chosen in the list stays marked while the page cannot scroll further
function markGroup() {
  const view = $('view-settings'), sections = [...view.querySelectorAll('.group')], buttons = view.querySelectorAll('.settings-nav button');
  if (!sections.length) return;
  const top = view.getBoundingClientRect().top;
  const atEnd = view.scrollTop > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 2;
  const current = atEnd ? (sections.includes(picked) ? picked : sections.at(-1))
    : sections.findLast((node) => node.getBoundingClientRect().top - top <= 120) || sections[0];
  buttons.forEach((item, i) => item.setAttribute('aria-current', String(sections[i] === current)));
}
function markField(f) {
  const changed = !!f.err || !same(f.value, f.orig);
  f.node.classList.toggle('dirty', changed);
  f.mark.hidden = f.revert.hidden = !changed;
  f.setError(f.err);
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
  form.failed = false;
  form.profile = S.profiles?.active || S.status.profile || null;
  const nav = el('nav', { class: 'settings-nav', 'aria-label': 'Группы настроек' }), groupsNode = el('div', { class: 'settings-groups' });
  root.append(el('div', { class: 'page' },
    el('div', { class: 'page-head' }, el('div', null, el('h2', { text: 'Настройки' }), el('p', { class: 'lead', text: 'Сохраняются в активный профиль: ' + (S.status.profile || '—') + '.' }))),
    el('div', { class: 'settings-layout' }, nav, groupsNode)));
  const add = (title, hint, nodes) => {
    const node = section(title, hint, nodes);
    groupsNode.append(node);
    nav.append(button({ label: title, kind: 'ghost', onclick: () => { picked = node; node.scrollIntoView(); markGroup(); } }));
  };
  add('Внешний вид', 'Ctrl + и Ctrl − меняют масштаб всего окна.', appearance());
  if (!S.settings || !S.settings.schema) { groupsNode.append(el('p', { class: 'muted', text: 'Загрузка…' })); return; }
  const { values, schema } = S.settings;
  const byKey = new Map(schema.map((s) => [s.key, s]));
  const placed = new Set(GROUPS.flatMap((g) => g.keys));
  const groups = GROUPS.concat({ title: 'Дополнительно', hint: '', keys: schema.map((s) => s.key).filter((k) => !placed.has(k)) });
  for (const g of groups) {
    const fields = g.keys.map((k) => byKey.get(k)).filter(Boolean).map((s) => buildField(s, values[s.key]));
    if (!fields.length) continue;
    form.fields.push(...fields);
    add(g.title, g.hint, fields.map((f) => f.node));
  }
  root.append(el('div', { class: 'savebar', id: 'savebar' }, el('div', null,
    el('span', { class: 'state', id: 'save-state', role: 'status' }),
    button({ label: 'Отменить', kind: 'ghost', id: 'btn-reset', onclick: renderSettings }),
    button({ label: 'Сохранить', kind: 'primary', type: 'submit', id: 'btn-save' }))));
  form.fields.forEach(readField);
  $('set-PROVIDER')?.addEventListener('change', suggestDeepSeek);
  refreshBar();
  markGroup();
  if (form.saving) form.fields.forEach(f => { f.input.disabled = true; });
}
function refreshBar() {
  const changed = form.fields.filter((f) => !f.err && !same(f.value, f.orig)).length;
  const bad = form.fields.filter((f) => f.err).length;
  form.dirty = changed > 0 || bad > 0;
  markDirty(form.dirty);
  const st = $('save-state'); if (!st) return;
  $('savebar').hidden = !form.dirty && !form.saving;
  st.classList.toggle('bad', bad > 0 || !!form.failed);
  st.textContent = form.saving ? 'Сохранение…' : bad ? 'Исправьте ошибки в полях: ' + bad : (form.failed ? 'Не удалось сохранить. ' : '') + 'Несохранённых изменений: ' + changed;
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
  form.failed = false;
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
    form.failed = true;
    form.fields.forEach(f => { f.input.disabled = false; });
    refreshBar();
  }
}

/** A setting saved from outside the form. Unsaved edits stay; an untouched field follows the new value. */
function followSaved({ key, value }) {
  const f = form.fields.find((item) => item.key === key);
  if (f && !f.err && same(f.value, f.orig)) { writeField(f, value); f.orig = f.value = value; }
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
  $('view-settings').addEventListener('scroll', markGroup, { passive: true });
  window.addEventListener('beforeunload', (e) => { if (form.dirty) e.preventDefault(); });
  subscribe('settings', () => { if (!form.dirty) renderSettings(); });
  subscribe('profile-reset', () => { form.dirty = false; });
  subscribe('setting-saved', followSaved);
}
