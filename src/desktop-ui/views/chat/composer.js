import { $ } from '../../core/dom.js';
import { S, subscribe } from '../../core/store.js';
import { actions } from '../../core/actions.js';
import { act } from '../../ui/act.js';
import { toast } from '../../ui/toast.js';
import { scrollEnd } from './timeline.js';
import { openModelDialog } from './model-dialog.js';

function renderChatContext() {
  const selected = S.archive?.chat;
  const input = $('input');
  $('btn-live-chat').hidden = !selected;
  $('history-resume').hidden = !selected;
  $('composer-box').hidden = $('btn-send').hidden = !!selected;
  const hasText = !!S.archive?.messages?.some(item => item.type === 'message' && item.role !== 'prompt');
  const canResume = !!(selected?.url || hasText || S.archive?.tasks?.length);
  // Another account cannot open the saved DeepSeek chat: the local history goes to the active one.
  const moved = hasText && !!selected?.profile && !!S.status.profile && selected.profile !== S.status.profile &&
    (!selected.agentId || selected.agentId === 'main');
  const done = selected?.status === 'done';
  $('btn-resume-chat').hidden = !canResume;
  $('btn-resume-chat').disabled = !!S.status.busy;
  $('btn-resume-chat').title = S.status.busy ? 'Дождитесь окончания работы агента' : '';
  $('btn-resume-chat').textContent = selected?.url || moved ? 'Продолжить этот чат' : 'Продолжить по локальной истории';
  $('history-resume-text').textContent = (selected?.archivedAt ? 'Чат в архиве. ' : '') + (moved ? (done ? `Чат откроется в профиле «${S.status.profile}». История уйдёт вместе с вашим первым сообщением.` : `Агент сразу продолжит работу в профиле «${S.status.profile}»: получит историю успешных действий. Вход в старый профиль не нужен.`) : selected?.url ? 'Продолжите сохранённый чат DeepSeek.' : canResume ? `Адрес чата DeepSeek не сохранился. Будет открыт новый чат с контекстом локальной переписки${done ? '' : ', и агент сразу продолжит работу'}.` : 'У этого чата нет сохранённого адреса или переписки для продолжения.');
  input.disabled = !!selected;
  syncSend();
}

async function resumeSelectedChat() {
  const archive = S.archive;
  if (!archive) return;
  if (archive.project.id !== S.project?.id && !await act('POST', '/api/workdir', { path: archive.project.path })) return;
  if (await act('POST', '/api/chats/' + encodeURIComponent(archive.chat.id) + '/resume', undefined, 'Чат восстановлен')) actions.showLiveChat();
}

let sending = false;
/** The field grows by CSS (field-sizing); only the button's state is ours. */
export function syncSend() {
  const t = $('input'), b = $('btn-send');
  b.disabled = sending || t.disabled || !t.value.trim();
  b.title = sending ? 'Сообщение отправляется…' : b.disabled ? 'Напишите сообщение, чтобы отправить' : 'Отправить (Enter)';
}
async function send() {
  const t = $('input'), text = t.value.trim();
  if (!text || sending) return;
  const settings = S.settings?.values;
  if (!S.archive && settings?.PROVIDER === 'api' && !settings.API_MODEL) { openModelDialog(); return; }
  sending = true; syncSend();
  const original = t.value;
  try {
    const r = await act('POST', '/api/task', { text, agentId: S.filter || undefined });
    if (!r) return;
    if (t.value === original) t.value = '';
    syncSend(); scrollEnd();
    if (r.queued) toast('Агент занят: сообщение в очереди', 'ok');
  } finally { sending = false; syncSend(); }
}

export function init() {
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('input').addEventListener('input', syncSend);
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229) return;
      $('composer').requestSubmit();
    }
  });
  $('btn-stop').addEventListener('click', () => act('POST', '/api/stop'));
  $('btn-continue').addEventListener('click', () => act('POST', '/api/continue', { agentId: S.filter || undefined }));
  $('btn-live-chat').addEventListener('click', () => actions.showLiveChat());
  $('btn-resume-chat').addEventListener('click', resumeSelectedChat);
  subscribe('context', renderChatContext);
}
