import { $, el, icon, setText } from '../../core/dom.js';
import { home, setHome, parseCtx, shortPath, STATUS_LABEL } from '../../core/format.js';
import { S, subscribe, notify, agentRef } from '../../core/store.js';
import { api } from '../../core/api.js';
import { act } from '../../ui/act.js';
import { menu } from '../../ui/menu.js';

let homeAsked = false;
let filterButton, filterMenu;

const agentList = () => S.archive?.agents || [...S.agents.values()];
const dot = (st) => el('i', { class: 'dot st st-' + st, 'aria-hidden': 'true' });
const runningSubagents = () => agentList().filter((a) => a.id !== 'main' && a.status === 'running').length;
const running = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? ' работает' : ' работают');

export function renderAgentFilter() {
  const agents = agentList(), wrap = $('agent-chips');
  wrap.hidden = agents.length < 2;
  const chosen = S.filter ? agentRef(S.filter) : null;
  const n = runningSubagents();
  setText(filterButton.querySelector('.lbl'), chosen ? chosen.short : 'Все агенты');
  setText(filterButton.querySelector('small'), n ? running(n) : '');
  filterButton.title = 'Показать сообщения: ' + (chosen ? chosen.hint : 'все агенты') + (n ? ' · субагенты: ' + running(n) : '');
  filterButton.setAttribute('aria-label', filterButton.title);
  filterButton.classList.toggle('chosen', !!chosen);
  filterMenu.fill([
    { label: 'Все агенты', checked: !S.filter, onclick: () => setFilter('') },
    ...agents.map((a) => {
      const ref = agentRef(a.id), st = a.status || 'idle';
      return { label: ref.name, title: ref.hint, checked: S.filter === a.id, onclick: () => setFilter(a.id), content: [dot(st), el('small', { text: STATUS_LABEL[st] || st })] };
    }),
  ]);
}

function setFilter(id) {
  S.filter = id;
  notify('status', 'agents', 'messages', 'todos', 'graph');
}

const STOPPED = new Set(['stopped', 'error', 'interrupted']);
/** /api/continue resumes interrupted work, so offer it only when the last run stopped or failed. */
function canContinue() {
  if (S.archive || S.status.busy) return false;
  const id = S.filter || 'main';
  return STOPPED.has(S.agents.get(id)?.status) || (id === 'main' && STOPPED.has(S.chats.get(S.status.chatId)?.status));
}

const steps = (step) => String(step).replace('/', ' из ');

export function renderStatus() {
  const s = S.status;
  const archived = S.archive?.chat;
  const shown = archived || s;
  const settings = S.settings?.values || {};
  const apiMode = settings.PROVIDER === 'api';
  const busy = !!s.busy && !archived;
  const statusText = archived
    ? archived.status === 'running' ? 'Последняя запись: работал' + (archived.step ? ', шаг ' + steps(archived.step) : '') : capital(STATUS_LABEL[archived.status] || archived.status || 'архив')
    : s.loginRequired ? 'Нужен вход' + (s.loginProfile ? ' · ' + s.loginProfile : '')
    : s.browserStarting ? 'Запускается'
    : !s.browserRunning ? apiMode ? 'Не запущен' : 'Браузер закрыт'
    : !s.browserReady ? 'Не готов'
    : s.busy ? 'Работает' + (s.step != null ? ', шаг ' + steps(s.step) : '') : 'Ожидает';
  const state = 'dot st st-' + (archived ? archived.status === 'running' ? 'idle' : archived.status || 'idle' : s.loginRequired ? 'error' : s.busy ? 'running' : 'idle');
  const title = archived?.title || S.chats.get(s.chatId)?.title || 'Новый чат';
  $('chat-title').textContent = $('chat-title').title = title;
  $('chat-status-label').textContent = statusText;
  $('chat-status-btn').title = statusText;
  $('chat-status-btn').setAttribute('aria-label', 'Состояние чата: ' + statusText);
  $('chat-status-dot').className = state;

  const pause = S.profiles?.profiles?.find((p) => p.name === s.profile)?.pauseUntil;
  $('st-profile').querySelector('b').textContent = (shown.profile || '—') + (!archived && pause && Date.parse(pause) > Date.now() ? ' · пауза до ' + new Date(pause).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  $('st-busy').firstElementChild.className = state;
  $('st-busy').lastElementChild.textContent = statusText;
  const ctx = parseCtx(shown.ctx), c = $('st-ctx');
  c.querySelector('.bar i').style.width = (ctx || 0) + '%';
  c.querySelector('b').textContent = ctx == null ? '—' : ctx + '%';
  const tokens = /\((\d+k)\/(\d+k)\)/.exec(shown.ctx || '');
  $('st-tokens').textContent = tokens ? `${tokens[1]} из ${tokens[2]} токенов` : '';
  c.classList.toggle('mid', ctx >= 70 && ctx < 90); c.classList.toggle('high', ctx >= 90);
  $('st-mode').textContent = !archived && apiMode ? 'Режим' : 'Браузер';
  $('st-headless').textContent = !archived && apiMode ? 'API' : shown.headless == null ? '—' : shown.headless ? 'без окна' : 'с окном';
  $('st-model').textContent = !archived && apiMode && settings.API_MODEL ? ' · ' + settings.API_MODEL : '';
  const n = runningSubagents();
  $('st-subcount').textContent = n ? running(n) : shown.subagents ? 'нет активных' : 'выключены';

  const toggle = $('composer-subagents');
  toggle.checked = !!shown.subagents;
  toggle.disabled = !!archived;
  toggle.parentElement.title = archived ? 'Это старый чат: настройки меняются в текущем' : 'Режим субагентов';
  const dc = $('btn-dir');
  const dir = S.archive?.project.path || s.workingDir;
  $('dir-text').textContent = dir ? dir.split(/[\\/]/).filter(Boolean).pop() || dir : '—';
  dc.title = archived ? 'Папка старого чата: ' + dir : busy ? 'Нельзя сменить папку во время работы агента: ' + dir : 'Рабочая папка чата: ' + (dir || '—') + ' (нажмите, чтобы сменить)';
  dc.disabled = busy || !!archived;
  if (!home && s.workingDir && !homeAsked) { homeAsked = true; api('GET', '/api/dirs').then((r) => { setHome(r.home || ''); notify('status'); }).catch(() => {}); }
  const provider = $('composer-provider');
  provider.value = apiMode ? 'api' : 'browser';
  provider.disabled = !S.settings || !!s.busy || !!s.browserStarting || !!archived;
  provider.parentElement.title = archived ? 'Это старый чат: режим меняется в текущем'
    : s.busy ? 'Нельзя сменить режим во время работы агента'
    : s.browserStarting ? 'Дождитесь запуска браузера'
    : !S.settings ? 'Настройки ещё загружаются'
    : 'Режим работы. Переключение начинает новый чат.';
  const model = $('btn-model');
  model.hidden = !apiMode;
  model.disabled = !!archived;
  $('model-text').textContent = settings.API_MODEL ? 'Модель: ' + settings.API_MODEL : 'Выберите модель';
  model.title = archived ? 'Это старый чат: модель меняется в текущем' : settings.API_MODEL ? 'Модель API: ' + settings.API_MODEL + ' (нажмите, чтобы сменить)' : 'Выберите модель API';
  $('login-banner').hidden = !s.loginRequired;
  $('login-profile').textContent = s.loginProfile ? ` (профиль «${s.loginProfile}»)` : '';
  $('btn-stop').hidden = !busy;
  $('send-label').textContent = busy ? 'В очередь' : 'Отправить';
  $('btn-continue').hidden = !canContinue();
}
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

export function init() {
  filterButton = el('button', { type: 'button', class: 'ghost' }, icon('agents'), el('span', { class: 'lbl' }), el('small'));
  filterMenu = menu(filterButton, [], { heading: 'Показать сообщения' });
  filterMenu.classList.add('agent-menu');
  $('agent-chips').append(filterButton, filterMenu);
  $('chat-status-pop').addEventListener('toggle', (e) => $('chat-status-btn').setAttribute('aria-expanded', String(e.newState === 'open')));
  $('btn-login').addEventListener('click', () => act('POST', '/api/login-done', { profile: S.status.loginProfile }, 'Проверяю вход…'));
  $('composer-subagents').addEventListener('change', async (e) => {
    if (!(await act('PUT', '/api/settings', { values: { SUBAGENTS_ENABLED: e.target.checked } }))) e.target.checked = !!S.status.subagents;
  });
  $('composer-subagents').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  subscribe(['status', 'agents'], renderStatus);
  subscribe('agents', renderAgentFilter);
}
