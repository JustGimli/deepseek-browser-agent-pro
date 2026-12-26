import { $, el, icon } from '../core/dom.js';
import { plural } from '../core/format.js';
import { S, subscribe, notify } from '../core/store.js';
import { api } from '../core/bridge.js';
import { act, toast } from '../ui/toast.js';
import { confirmDialog } from '../ui/dialog.js';
import { proxyToggle, validProxy } from '../ui/field.js';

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
function syncProfileRuntime() {
  for (const p of S.profiles?.profiles || []) {
    const card = [...document.querySelectorAll('#profiles-list .profile')].find(card => card.dataset.profile === p.name);
    if (!card) continue;
    const runtime = profileRuntime(p, p.name === S.profiles.active);
    card.querySelector('.profile-runtime').textContent = runtime.label;
    const button = card.querySelector('.profile-activate');
    button.textContent = runtime.action;
    button.disabled = runtime.disabled || !!(p.pauseUntil && Date.parse(p.pauseUntil) > Date.now());
    const secondary = card.querySelector('.profile-start');
    if (secondary) {
      secondary.textContent = runtime.secondary;
      secondary.disabled = !!(p.pauseUntil && Date.parse(p.pauseUntil) > Date.now());
      secondary.setAttribute('aria-label', `${runtime.secondary} профиль ${p.name}`);
    }
  }
}
function profileCard(p, active) {
  const settings = p.settings || {};
  const paused = p.pauseUntil && Date.parse(p.pauseUntil) > Date.now();
  const runtime = profileRuntime(p, active);
  const pauseText = paused ? 'Пауза до ' + new Date(p.pauseUntil).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const fieldBase = 'profile-' + p.name;
  const advanced = Object.fromEntries(Object.entries(settings).filter(([key]) => !['PROXY', 'EXTRA_INSTRUCTIONS'].includes(key)));
  const ta = el('textarea', { id: fieldBase + '-advanced', name: fieldBase + '-advanced', rows: 5, class: 'mono', spellcheck: 'false', autocomplete: 'off' }); ta.value = JSON.stringify(advanced, null, 2);
  const proxy = el('input', { id: fieldBase + '-proxy', name: fieldBase + '-proxy', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: settings.PROXY ? 'Прокси сохранён — оставьте пустым без изменений…' : 'http://user:password@host:port…' });
  const proxyBtn = el('button', { class: 'ghost', type: 'button', 'aria-pressed': 'false' }, icon('eye'), el('span', { text: 'Показать' }));
  proxyBtn.addEventListener('click', () => proxyToggle(proxy, proxyBtn));
  const clearId = 'clear-proxy-' + p.name;
  const clearProxy = el('input', { type: 'checkbox', id: clearId, name: clearId });
  const instructions = el('textarea', { id: fieldBase + '-instructions', name: fieldBase + '-instructions', rows: 3, maxlength: '65536', autocomplete: 'off', placeholder: 'Особые инструкции для этого аккаунта…' });
  instructions.value = settings.EXTRA_INSTRUCTIONS || '';
  const err = el('div', { class: 'e', role: 'alert' });
  const tags = el('div', { class: 'tags' });
  tags.append(el('span', { class: 'tag', title: 'Прокси профиля', text: 'прокси ' + (p.proxy || 'напрямую') }));
  const n = Object.keys(settings).length;
  tags.append(el('span', { class: 'tag', text: n ? n + ' ' + plural(n, 'переопределение', 'переопределения', 'переопределений') : 'настройки по умолчанию' }));
  const url = '/api/profiles/' + encodeURIComponent(p.name);
  const save = async () => {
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
      const current = [...$('profiles-list').querySelectorAll('.profile')].find(card => card.dataset.profile === p.name);
      if (current) current.querySelector('details').open = false;
      reloadProfiles();
    }
  };
  const activate = async () => { if (await act('POST', url + '/activate', undefined, 'Профиль активируется: войдите в открывшемся окне Chromium')) reloadProfiles(); };
  const startOrStop = async () => {
    const running = !!S.status.profileBrowsers?.[p.name] || !!S.status.profileStarting?.includes(p.name);
    await act('POST', url + (running ? '/stop' : '/start'), undefined,
      running ? 'Браузер закрыт' : 'Браузер запускается: при необходимости войдите в Chromium');
  };
  const remove = async () => {
    if (!(await confirmDialog('Удалить профиль «' + p.name + '»?', 'Профиль исчезнет из списка. Папка сессии останется на диске.', 'Удалить'))) return;
    if (await act('DELETE', url, undefined, 'Профиль удалён')) reloadProfiles();
  };
  const locked = active || p.name === 'default';
  return el('article', { class: 'card profile' + (active ? ' active' : ''), 'data-profile': p.name },
    el('h3', null, p.name, active ? el('span', { class: 'badge', text: 'выбран' }) : null, el('span', { class: 'tag profile-runtime', role: 'status', text: runtime.label }), paused ? el('span', { class: 'tag', text: 'пауза' }) : null),
    paused ? el('p', { class: 'muted', text: pauseText }) : null,
    el('div', { class: 'path', text: p.sessionDir || '', title: 'Папка сессии браузера' }), tags,
    el('details', null, el('summary', { text: 'Настроить профиль' }), el('div', null,
      el('label', { class: 'f', for: fieldBase + '-proxy', text: 'Прокси' }), el('div', { class: 'secret-field' }, proxy, proxyBtn),
      el('label', { class: 'check-inline', for: clearId }, clearProxy, el('span', { text: 'Очистить сохранённый прокси' })),
      el('label', { class: 'f', for: fieldBase + '-instructions', text: 'Отдельный промпт' }), instructions,
      el('label', { class: 'f', for: fieldBase + '-advanced', text: 'Расширенные настройки (JSON)' }), ta, err,
      el('div', { class: 'row' }, el('button', { type: 'button', text: 'Сохранить настройки', onclick: save })))),
    el('div', { class: 'row' },
      el('button', { class: 'primary profile-activate', type: 'button', text: runtime.action, disabled: paused || runtime.disabled, title: paused ? pauseText : null, onclick: activate }),
      active ? null : el('button', { class: 'profile-start', type: 'button', text: runtime.secondary, 'aria-label': `${runtime.secondary} профиль ${p.name}`, disabled: paused, onclick: startOrStop }),
      el('button', { class: 'danger', type: 'button', text: 'Удалить', disabled: locked, title: active ? 'Активный профиль удалить нельзя' : p.name === 'default' ? 'Профиль default удалить нельзя' : null, onclick: remove })));
}
export function renderProfiles() {
  const list = $('profiles-list');
  const focused = document.activeElement?.id;
  const drafts = new Map([...list.querySelectorAll('.profile')].flatMap(card => {
    const details = card.querySelector('details');
    return details?.open ? [[card.dataset.profile, [...details.querySelectorAll('input, textarea')].map(field => ({ value: field.value, checked: field.checked }))]] : [];
  }));
  list.textContent = '';
  const P = S.profiles;
  if (!P) { list.append(el('p', { class: 'muted', text: 'Загрузка…' })); return; }
  for (const p of P.profiles || []) {
    const card = profileCard(p, p.name === P.active);
    const draft = drafts.get(p.name);
    if (draft) {
      const details = card.querySelector('details');
      details.open = true;
      [...details.querySelectorAll('input, textarea')].forEach((field, index) => {
        if (!draft[index]) return;
        field.value = draft[index].value;
        if (field.type === 'checkbox') field.checked = draft[index].checked;
      });
    }
    list.append(card);
  }
  if (focused && list.contains($(focused))) $(focused).focus();
  clearTimeout(renderProfiles.pauseTimer);
  const next = P.profiles.map(p => Date.parse(p.pauseUntil)).filter(time => time > Date.now()).sort((a, b) => a - b)[0];
  if (next) renderProfiles.pauseTimer = setTimeout(() => { renderProfiles(); notify('status'); }, Math.min(next - Date.now() + 100, 2_147_483_647));
}
async function createProfile(e) {
  e.preventDefault();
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
  try {
    await api('POST', '/api/profiles', { name, settings });
    toast('Профиль создан', 'ok');
    $('profile-create').reset(); reloadProfiles();
  } catch (x) {
    const field = x.message.startsWith('PROXY:') ? $('pc-proxy') : $('pc-name');
    (field === $('pc-proxy') ? proxyErr : nameErr).textContent = x.message;
    field.focus();
  }
}

export function init() {
  $('profile-create').addEventListener('submit', createProfile);
  $('pc-proxy-toggle').addEventListener('click', () => proxyToggle($('pc-proxy'), $('pc-proxy-toggle')));
  subscribe('profiles', renderProfiles);
  subscribe('runtime', syncProfileRuntime);
}
