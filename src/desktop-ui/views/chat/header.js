import { $, el } from '../../core/dom.js';
import { home, setHome, parseCtx, shortPath, trunc, STATUS_LABEL } from '../../core/format.js';
import { S, subscribe, notify } from '../../core/store.js';
import { api } from '../../core/bridge.js';
import { act } from '../../ui/toast.js';

let homeAsked = false;

export function renderAgentChips() {
  const wrap = $('agent-chips'); wrap.textContent = '';
  const mk = (id, label, st) => el('button', { type: 'button', 'aria-pressed': String(S.filter === id), onclick: () => setFilter(S.filter === id ? '' : id), title: st ? id + ' · ' + st : 'Все агенты' },
    st ? el('i', { class: 'dot st st-' + st }) : null, el('span', { text: label }));
  wrap.append(mk('', 'Все'));
  for (const a of S.archive?.agents || S.agents.values()) wrap.append(mk(a.id, a.id + (a.label && a.label !== a.id ? ' · ' + trunc(a.label, 18) : ''), a.status || 'idle'));
}

function setFilter(id) {
  S.filter = id || '';
  notify('agents', 'messages', 'todos', 'graph');
}

export function renderStatus() {
  const s = S.status;
  const archived = S.archive?.chat;
  const shown = archived || s;
  const archivedState = archived?.status === 'running' ? 'последняя запись: работал' + (archived.step ? ' · шаг ' + archived.step : '') : STATUS_LABEL[archived?.status] || archived?.status || 'архив';
  const settings = S.settings?.values || {};
  const apiMode = settings.PROVIDER === 'api';
  const liveState = s.loginRequired ? 'нужен вход' + (s.loginProfile ? ' · ' + s.loginProfile : '')
    : s.browserStarting ? 'запускается'
    : !s.browserRunning ? apiMode ? 'не запущен' : 'браузер закрыт'
    : !s.browserReady ? 'не готов'
    : s.busy ? 'работает' + (s.step != null ? ' · шаг ' + s.step : '') : 'ожидает';
  const statusText = archived ? archivedState : liveState;
  $('chat-title').textContent = archived?.title || S.chats.get(s.chatId)?.title || 'Новый чат';
  $('chat-status-label').textContent = statusText;
  $('chat-status-details').title = statusText;
  $('chat-status-dot').className = 'dot st st-' + (archived ? archived.status === 'running' ? 'idle' : archived.status || 'idle' : s.loginRequired ? 'error' : s.busy ? 'running' : 'idle');
  const activePause = S.profiles?.profiles?.find(p => p.name === s.profile)?.pauseUntil;
  $('st-profile').querySelector('b').textContent = (shown.profile || '—') + (!archived && activePause && Date.parse(activePause) > Date.now() ? ' · пауза до ' + new Date(activePause).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const busy = !!s.busy && !archived;
  const b = $('st-busy'); b.classList.toggle('busy', busy);
  b.lastChild.textContent = statusText;
  const ctx = parseCtx(shown.ctx), c = $('st-ctx');
  c.querySelector('.bar i').style.width = (ctx || 0) + '%';
  c.querySelector('b').textContent = ctx == null ? '—' : ctx + '%';
  c.classList.toggle('mid', ctx >= 70 && ctx < 90); c.classList.toggle('high', ctx >= 90);
  c.title = 'Заполнение контекста чата' + (ctx != null ? ': ' + ctx + '%' : '') + '. При переполнении чат переносится в новый с кратким итогом.';
  $('st-headless').textContent = !archived && apiMode ? 'API' : shown.headless == null ? '—' : shown.headless ? 'headless' : 'окно браузера';
  $('st-subagents').checked = !!shown.subagents;
  $('st-subagents').disabled = !!archived;
  $('composer-subagents').checked = !!shown.subagents;
  $('composer-subagents').disabled = !!archived;
  $('st-subcount').textContent = typeof shown.subagents === 'number' && shown.subagents > 0 ? String(shown.subagents) : '';
  const dc = $('btn-dir');
  const workingDir = S.archive?.project.path || s.workingDir;
  $('dir-text').textContent = shortPath(workingDir) || '—';
  dc.title = archived ? 'Рабочая папка архивного чата' : busy ? 'Нельзя сменить папку во время работы агента' : 'Рабочая папка чата: ' + (workingDir || '—') + ' (нажмите, чтобы сменить)';
  dc.disabled = busy || !!archived;
  if (!home && s.workingDir && !homeAsked) { homeAsked = true; api('GET', '/api/dirs').then((r) => { setHome(r.home || ''); renderStatus(); }).catch(() => {}); }
  const provider = $('composer-provider');
  provider.value = apiMode ? 'api' : 'browser';
  provider.disabled = !S.settings || !!s.busy || !!s.browserStarting || !!archived;
  provider.parentElement.title = 'Режим работы. Переключение начинает новый чат.';
  const model = $('btn-model');
  model.hidden = !apiMode;
  model.disabled = !!archived;
  $('model-text').textContent = settings.API_MODEL ? 'Модель: ' + settings.API_MODEL : 'Выберите модель';
  model.title = settings.API_MODEL ? 'Модель API: ' + settings.API_MODEL + ' (нажмите, чтобы сменить)' : 'Выберите модель API';
  $('login-banner').hidden = !s.loginRequired;
  $('login-profile').textContent = s.loginProfile ? ` для профиля «${s.loginProfile}»` : '';
  $('btn-stop').hidden = !busy;
  $('composer').classList.toggle('busy', busy);
  $('send-label').textContent = busy ? 'В очередь' : 'Отправить';
  $('btn-continue').disabled = busy || !!archived; $('btn-new').disabled = !!s.busy;
}

export function init() {
  $('btn-login').addEventListener('click', () => act('POST', '/api/login-done', { profile: S.status.loginProfile }, 'Проверяю вход…'));
  for (const toggle of [$('st-subagents'), $('composer-subagents')]) toggle.addEventListener('change', async (e) => {
    const want = e.target.checked;
    $('st-subagents').checked = $('composer-subagents').checked = want;
    if (!(await act('PUT', '/api/settings', { values: { SUBAGENTS_ENABLED: want } }))) {
      $('st-subagents').checked = $('composer-subagents').checked = !!S.status.subagents;
    }
  });
  $('composer-subagents').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  subscribe('status', renderStatus);
  subscribe('agents', renderAgentChips);
}
