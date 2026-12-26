import { $, el, icon } from '../../core/dom.js';
import { S, publish } from '../../core/store.js';
import { api } from '../../core/api.js';
import { actions } from '../../core/actions.js';
import { toast } from '../../ui/toast.js';
import { openDialog } from '../../ui/dialog.js';
import { renderStatus } from './header.js';

/** Save one setting from the chat. The settings form hears about it through 'setting-saved'. */
async function saveFromChat(key, value) {
  await api('PUT', '/api/settings', { values: { [key]: value } });
  if (S.settings) S.settings.values[key] = value;
  publish('setting-saved', { key, value });
  renderStatus();
}
async function changeProvider(e) {
  const want = e.target.value;
  if (want === 'api' && !S.settings?.values?.API_KEY) {
    renderStatus();
    actions.show('settings');
    actions.focusApiSettings();
    toast('Для режима API нужен ключ: введите его и сохраните настройки.');
    return;
  }
  e.target.disabled = true;
  try { await saveFromChat('PROVIDER', want); }
  catch (err) { toast(err.message, 'bad'); renderStatus(); }
}

const models = { list: null, seq: 0, saving: false };
const matchingModels = (query) => (models.list || []).filter((id) => id.toLowerCase().includes(query.toLowerCase()));
function renderModelList() {
  const query = $('model-search').value.trim(), list = $('model-list');
  $('model-custom').disabled = !query;
  if (list.hasAttribute('aria-busy')) return;
  list.textContent = '';
  if (!models.list) return;
  const current = S.settings?.values?.API_MODEL;
  const shown = matchingModels(query);
  for (const id of shown) {
    list.append(el('li', null, el('button', { type: 'button', title: id, 'aria-current': id === current ? 'true' : null, onclick: () => chooseModel(id) }, el('span', { text: id }), id === current ? icon('check') : null)));
  }
  if (!shown.length) list.append(el('li', { class: 'none', text: models.list.length ? 'Ничего не найдено' : 'Платформа не вернула моделей' }));
}
export async function openModelDialog() {
  const my = ++models.seq, list = $('model-list');
  models.list = null;
  $('model-search').value = ''; $('model-err').textContent = '';
  list.textContent = '';
  list.setAttribute('aria-busy', 'true');
  list.append(el('li', { class: 'none', text: 'Загрузка…' }));
  renderModelList();
  openDialog($('model-dialog'));
  $('model-search').focus();
  let r, error = '';
  try { r = await api('GET', '/api/models'); }
  catch (e) { error = e.message; }
  if (my !== models.seq) return;
  list.removeAttribute('aria-busy');
  models.list = r ? r.models : null;
  $('model-err').textContent = error;
  renderModelList();
}
async function chooseModel(id) {
  if (models.saving) return;
  models.saving = true;
  try { await saveFromChat('API_MODEL', id); $('model-dialog').close(); }
  catch (err) { $('model-err').textContent = err.message; }
  finally { models.saving = false; }
}
/** Enter: an exact id, else the only match; typed text is used as is when nothing matches. */
function submitModel(e) {
  e.preventDefault();
  const query = $('model-search').value.trim();
  if (!query) return;
  const matches = matchingModels(query);
  if (models.list?.includes(query) || !matches.length) chooseModel(query);
  else if (matches.length === 1) chooseModel(matches[0]);
}

export function init() {
  $('composer-provider').addEventListener('change', changeProvider);
  $('btn-model').addEventListener('click', openModelDialog);
  $('model-close').addEventListener('click', () => $('model-dialog').close());
  $('model-cancel').addEventListener('click', () => $('model-dialog').close());
  $('model-search').addEventListener('input', renderModelList);
  $('model-form').addEventListener('submit', submitModel);
  $('model-custom').addEventListener('click', () => chooseModel($('model-search').value.trim()));
}
