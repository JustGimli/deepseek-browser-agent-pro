import { $ } from '../../core/dom.js';
import { S, subscribe } from '../../core/store.js';
import { actions } from '../../core/actions.js';
import { act, toast } from '../../ui/toast.js';
import { renderStatus } from './header.js';
import { scrollEnd } from './timeline.js';
import { openModelDialog } from './model-dialog.js';

export function renderChatContext() {
  const selected = S.archive?.chat;
  const context = $('chat-context'), live = $('btn-live-chat'), input = $('input');
  context.hidden = !selected; live.hidden = !selected;
  $('history-resume').hidden = !selected;
  $('composer-box').hidden = !!selected;
  const canResume = !!(selected?.url || S.archive?.messages?.some(item => item.type === 'message' && item.role !== 'prompt') || S.archive?.tasks?.length);
  $('btn-resume-chat').hidden = !canResume;
  $('btn-resume-chat').disabled = !!S.status.busy;
  $('btn-resume-chat').textContent = selected?.url ? 'Продолжить этот чат' : 'Продолжить по локальной истории';
  $('history-resume-text').textContent = selected?.url ? 'Продолжите сохранённый чат DeepSeek.' : canResume ? 'Адрес чата DeepSeek не сохранился. Будет открыт новый чат с контекстом локальной переписки.' : 'У этого чата нет сохранённого адреса или переписки для продолжения.';
  if (selected) context.textContent = `${selected.archivedAt ? 'Архивный чат' : 'Локальный чат'}: ${selected.title || selected.id}`;
  input.disabled = !!selected;
  input.placeholder = 'Опишите задачу…';
  renderStatus();
  if (selected) {
    $('btn-continue').disabled = true;
  }
  autoGrow();
}

async function resumeSelectedChat() {
  const archive = S.archive;
  if (!archive) return;
  if (archive.project.id !== S.project?.id && !await act('POST', '/api/workdir', { path: archive.project.path })) return;
  if (await act('POST', '/api/chats/' + encodeURIComponent(archive.chat.id) + '/resume', undefined, 'Чат восстановлен')) actions.showLiveChat();
}

let sending = false;
export function autoGrow() {
  const t = $('input');
  t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 200) + 'px';
  $('btn-send').disabled = sending || t.disabled || !t.value.trim();
}
async function send() {
  const t = $('input'), text = t.value.trim();
  if (!text || sending) return;
  const settings = S.settings?.values;
  if (!S.archive && settings?.PROVIDER === 'api' && !settings.API_MODEL) { openModelDialog(); return; }
  sending = true; autoGrow();
  const original = t.value;
  try {
    const r = await act('POST', '/api/task', { text, agentId: S.filter || undefined });
    if (!r) return;
    if (t.value === original) t.value = '';
    autoGrow(); scrollEnd();
    if (r.queued) toast('Агент занят: сообщение в очереди', 'ok');
  } finally { sending = false; autoGrow(); }
}

export function init() {
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('input').addEventListener('input', autoGrow);
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) return;
      $('composer').requestSubmit();
    }
  });
  $('btn-stop').addEventListener('click', () => act('POST', '/api/stop'));
  $('btn-continue').addEventListener('click', () => act('POST', '/api/continue', { agentId: S.filter || undefined }));
  $('btn-new').addEventListener('click', async () => { if (await act('POST', '/api/new-chat')) actions.showLiveChat(); });
  $('btn-live-chat').addEventListener('click', () => actions.showLiveChat());
  $('btn-resume-chat').addEventListener('click', resumeSelectedChat);
  subscribe('context', renderChatContext);
}
