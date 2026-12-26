import { $, el, setText, keyedList } from '../core/dom.js';
import { shortPath } from '../core/format.js';
import { S, subscribe, notify } from '../core/store.js';
import { api } from '../core/api.js';
import { act } from '../ui/act.js';
import { toast } from '../ui/toast.js';
import { confirmDialog, openDialog, closeDialog } from '../ui/dialog.js';
import { button, iconButton } from '../ui/button.js';
import { menu } from '../ui/menu.js';
import { statusDot } from '../ui/status.js';
import { disclosure } from '../ui/disclosure.js';
import { proxyToggle, secretField, validProxy } from '../ui/field.js';

// Runtime label -> the dot's state class. Nothing here pulses: only running tasks animate.
const DOT = { 'запущен': 'done', 'запускается': 'waiting', 'требуется вход': 'waiting', 'не готов': 'error', 'не запущен': 'idle' };
const LOGIN_HINT = 'Войдите в DeepSeek в окне Chromium и нажмите «Я вошёл» вверху панели. Вход сохранится в папке профиля.';

export async function reloadProfiles() {
  const p = await act('GET', '/api/profiles');
  if (p) { S.profiles = p; renderProfiles(); notify('tasks'); }
}

function profileRuntime(p, active) {
  const s = S.status;
  const opening = s.profileStarting?.includes(p.name);
  if (s.loginRequired && s.loginProfile === p.name) return { label: 'требуется вход', action: active ? 'Открыт' : 'Активировать', disabled: !!active || !!opening, secondary: opening ? 'Отменить запуск' : 'Закрыть' };
  if (!active) return s.profileBrowsers?.[p.name]
    ? { label: opening ? 'запускается' : 'запущен', action: 'Активировать', disabled: !!opening, secondary: opening ? 'Отменить запуск' : 'Закрыть' }
    : { label: opening ? 'запускается' : 'не запущен', action: 'Активировать', disabled: !!opening, secondary: opening ? 'Отменить запуск' : 'Запустить' };
  const login = s.loginRequired && (!s.loginProfile || s.loginProfile === S.profiles?.active);
  if (s.browserRunning && login) return { label: 'требуется вход', action: 'Открыт', disabled: true };
  if (s.browserStarting) return { label: 'запускается', action: 'Запускается…', disabled: true };
  if (!s.browserRunning) return { label: 'не запущен', action: 'Запустить', disabled: false };
  if (!s.browserReady) return { label: 'не готов', action: 'Перезапустить', disabled: false };
  return { label: 'запущен', action: 'Запущен', disabled: true };
}
const isPaused = (p) => !!(p.pauseUntil && Date.parse(p.pauseUntil) > Date.now());

function profileRow({ name }) {
  let p, active, menuFor;
  const fieldBase = 'profile-' + name;
  const url = '/api/profiles/' + encodeURIComponent(name);
  const node = el('article', { 'data-profile': name }), body = el('div', { class: 'item-body' });
  const { button: title, toggle, setTitle } = disclosure(node, body);
  setTitle(name);
  const ta = el('textarea', { id: fieldBase + '-advanced', name: fieldBase + '-advanced', rows: 5, class: 'mono', spellcheck: 'false', autocomplete: 'off' });
  const proxy = el('input', { id: fieldBase + '-proxy', name: fieldBase + '-proxy', type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const { node: proxyField, toggle: proxyBtn } = secretField(proxy);
  const clearId = 'clear-proxy-' + name;
  const clearProxy = el('input', { type: 'checkbox', id: clearId, name: clearId });
  const instructions = el('textarea', { id: fieldBase + '-instructions', name: fieldBase + '-instructions', rows: 3, maxlength: '65536', autocomplete: 'off', placeholder: 'Особые инструкции для этого аккаунта…' });
  const err = el('div', { class: 'e', role: 'alert' });
  let reset = false; // after a save the form takes the saved values again
  const followed = new Map(); // field -> the saved value it was last given
  const follow = (field, value, prop = 'value') => {
    if (reset || !followed.has(field) || field[prop] === followed.get(field)) field[prop] = value;
    followed.set(field, value);
  };
  const save = async () => {
    const settings = p.settings || {};
    err.textContent = '';
    let s; try { s = JSON.parse(ta.value || '{}'); } catch (x) { err.textContent = 'Некорректный JSON: ' + x.message; ta.focus(); return; }
    if (!s || typeof s !== 'object' || Array.isArray(s)) { err.textContent = 'Расширенные настройки должны быть JSON-объектом.'; ta.focus(); return; }
    if ('PROXY' in s || 'EXTRA_INSTRUCTIONS' in s) { err.textContent = 'Прокси и промпт изменяются в обычных полях выше.'; ta.focus(); return; }
    const newProxy = proxy.value.trim();
    if (!validProxy(newProxy)) { err.textContent = 'Прокси: укажите http://, https:// или socks5:// и адрес сервера.'; proxy.focus(); return; }
    if (newProxy) s.PROXY = newProxy;
    else if (clearProxy.checked) s.PROXY = '';
    else if (settings.PROXY) s.PROXY = settings.PROXY;
    if (instructions.value.trim()) s.EXTRA_INSTRUCTIONS = instructions.value.trim();
    if (await act('PUT', url, { settings: s }, 'Профиль сохранён')) {
      toggle(false);
      title.focus();
      if (proxy.type === 'text') proxyToggle(proxy, proxyBtn);
      reset = true;
      reloadProfiles();
    }
  };
  const activate = async () => { if (await act('POST', url + '/activate', undefined, 'Профиль активируется: войдите в открывшемся окне Chromium')) reloadProfiles(); };
  const startOrStop = async () => {
    const running = !!S.status.profileBrowsers?.[name] || !!S.status.profileStarting?.includes(name);
    await act('POST', url + (running ? '/stop' : '/start'), undefined,
      running ? 'Браузер закрыт' : 'Браузер запускается: при необходимости войдите в Chromium');
  };
  const remove = async () => {
    if (!(await confirmDialog('Удалить профиль «' + name + '»?', 'Профиль исчезнет из списка. Папка сессии останется на диске.', 'Удалить'))) return;
    if (await act('DELETE', url, undefined, 'Профиль удалён')) reloadProfiles();
  };
  const state = el('span', { class: 'profile-runtime', role: 'status' }), badge = el('span', { class: 'badge' });
  const meta = el('p', { class: 'item-meta' }), pauseNote = el('p', { class: 'item-meta warn' }), loginNote = el('p', { class: 'item-meta', text: LOGIN_HINT });
  const path = el('p', { class: 'mono-note' });
  const activateBtn = button({ class: 'profile-activate', onclick: activate });
  const startBtn = button({ class: 'profile-start', onclick: startOrStop });
  const more = iconButton({ label: 'Действия с профилем ' + name, icon: 'more' });
  const actionsMenu = menu(more, []);
  body.append(
    el('label', { class: 'f', for: fieldBase + '-proxy', text: 'Прокси' }), proxyField,
    el('label', { class: 'check-inline', for: clearId }, clearProxy, el('span', { text: 'Очистить сохранённый прокси' })),
    el('label', { class: 'f', for: fieldBase + '-instructions', text: 'Отдельный промпт' }), instructions,
    el('label', { class: 'f', for: fieldBase + '-advanced', text: 'Расширенные настройки (JSON)' }), ta, err,
    el('div', { class: 'row' }, button({ label: 'Сохранить настройки', onclick: save })));
  node.append(
    el('div', { class: 'item-main' },
      el('div', { class: 'item-line' }, el('h3', null, title), state, badge),
      meta, pauseNote, loginNote, path),
    el('div', { class: 'item-actions' }, activateBtn, startBtn, more, actionsMenu),
    body);
  return {
    node,
    update(item) {
      ({ p, active } = item);
      const settings = p.settings || {};
      const paused = isPaused(p);
      const runtime = profileRuntime(p, active);
      const pauseText = paused ? 'Пауза до ' + new Date(p.pauseUntil).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      node.className = 'item profile' + (active ? ' active' : '') + (body.hidden ? '' : ' open');
      badge.hidden = !active; setText(badge, active ? 'Используется' : '');
      if (state.textContent !== runtime.label) state.replaceChildren(statusDot(DOT[runtime.label] || 'idle', runtime.label));
      pauseNote.hidden = !paused; setText(pauseNote, pauseText);
      loginNote.hidden = runtime.label !== 'требуется вход';
      const full = p.sessionDir || '';
      setText(path, shortPath(full, 64)); path.title = 'Папка сессии браузера: ' + full;
      const n = Object.keys(settings).length;
      setText(meta, `Прокси: ${p.proxy || 'напрямую'} · ${n ? 'Свои настройки: ' + n : 'Настройки по умолчанию'}`);
      const advanced = Object.fromEntries(Object.entries(settings).filter(([key]) => !['PROXY', 'EXTRA_INSTRUCTIONS'].includes(key)));
      follow(ta, JSON.stringify(advanced, null, 2));
      follow(proxy, '');
      follow(clearProxy, false, 'checked');
      follow(instructions, (settings.EXTRA_INSTRUCTIONS || '').replace(/\r\n?/g, '\n')); // textareas normalise line ends
      if (reset) err.textContent = '';
      reset = false;
      proxy.placeholder = settings.PROXY ? 'Прокси сохранён — оставьте пустым без изменений…' : 'http://user:password@host:port…';
      setText(activateBtn, runtime.action);
      activateBtn.disabled = paused || !!runtime.disabled;
      activateBtn.title = pauseText;
      startBtn.hidden = active;
      setText(startBtn, active ? '' : runtime.secondary);
      startBtn.setAttribute('aria-label', `${runtime.secondary} профиль ${name}`);
      startBtn.disabled = paused;
      if (menuFor !== active) {
        menuFor = active;
        const blocked = active ? 'Активный профиль удалить нельзя' : name === 'default' ? 'Профиль default удалить нельзя' : '';
        actionsMenu.fill([
          { label: 'Настроить', icon: 'settings', onclick: () => { toggle(true); proxy.focus(); } },
          { label: 'Удалить', icon: 'x', danger: true, disabled: !!blocked, title: blocked || null, onclick: remove },
        ]);
      }
    },
  };
}
function loadingRow() {
  return { node: el('p', { class: 'muted', text: 'Загрузка…' }), update() {} };
}
export function renderProfiles() {
  const P = S.profiles;
  clearTimeout(renderProfiles.pauseTimer);
  const next = (P?.profiles || []).map(p => Date.parse(p.pauseUntil)).filter(time => time > Date.now()).sort((a, b) => a - b)[0];
  // The status bar shows the pause too, so the timer runs even while this view is hidden.
  if (next) renderProfiles.pauseTimer = setTimeout(() => { renderProfiles(); notify('status'); }, Math.min(next - Date.now() + 100, 2_147_483_647));
  if ($('view-profiles').hidden) return;
  keyedList($('profiles-list'), P ? (P.profiles || []).map(p => ({ p, name: p.name, active: p.name === P.active })) : [{}],
    (item) => item.name || '', (item) => (item.name ? profileRow(item) : loadingRow()));
}
let creating = false;
async function createProfile(e) {
  e.preventDefault();
  if (creating) return;
  const nameErr = $('pc-name-err'), proxyErr = $('pc-proxy-err'), setErr = $('pc-settings-err');
  nameErr.textContent = ''; proxyErr.textContent = ''; setErr.textContent = '';
  const name = $('pc-name').value.trim(); let settings = {};
  if (!/^(?:[\w-]{1,40}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/.test(name) || name.length > 254) { nameErr.textContent = 'Укажите имя до 40 символов или адрес электронной почты'; $('pc-name').focus(); return; }
  const t = $('pc-settings').value.trim();
  if (t) { try { settings = JSON.parse(t); } catch (x) { setErr.textContent = 'Некорректный JSON: ' + x.message; $('pc-settings').focus(); return; } }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) { setErr.textContent = 'Расширенные настройки должны быть JSON-объектом.'; return; }
  if ('PROXY' in settings || 'EXTRA_INSTRUCTIONS' in settings) { setErr.textContent = 'Прокси и промпт вводятся в обычных полях выше.'; return; }
  const proxy = $('pc-proxy').value.trim();
  if (!validProxy(proxy)) { proxyErr.textContent = 'Укажите http://, https:// или socks5:// и адрес сервера.'; $('pc-proxy').focus(); return; }
  if (proxy) settings.PROXY = proxy;
  const instructions = $('pc-instructions').value.trim();
  if (instructions) settings.EXTRA_INSTRUCTIONS = instructions;
  creating = true;
  $('pc-submit').disabled = true;
  try {
    await api('POST', '/api/profiles', { name, settings });
    toast('Профиль создан', 'ok');
    resetCreate(); closeDialog($('profile-dialog'));
    $('btn-new-profile').focus();
    reloadProfiles();
  } catch (x) {
    const field = x.message.startsWith('PROXY:') ? $('pc-proxy') : $('pc-name');
    (field === $('pc-proxy') ? proxyErr : nameErr).textContent = x.message;
    field.focus();
  } finally {
    creating = false;
    $('pc-submit').disabled = false;
  }
}
function resetCreate() {
  $('profile-create').reset();
  if ($('pc-proxy').type === 'text') proxyToggle($('pc-proxy'), $('pc-proxy-toggle'));
  for (const id of ['pc-name-err', 'pc-proxy-err', 'pc-settings-err']) $(id).textContent = '';
}

export function init() {
  $('profile-create').addEventListener('submit', createProfile);
  $('pc-proxy-toggle').addEventListener('click', () => proxyToggle($('pc-proxy'), $('pc-proxy-toggle')));
  $('btn-new-profile').addEventListener('click', () => openDialog($('profile-dialog')));
  $('pc-cancel').addEventListener('click', () => { resetCreate(); closeDialog($('profile-dialog')); });
  $('pc-close').addEventListener('click', () => closeDialog($('profile-dialog')));
  subscribe(['profiles', 'runtime'], renderProfiles);
}
