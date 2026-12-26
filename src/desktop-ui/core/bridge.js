import { loadSnapshot, onEvent, publish } from './store.js';

export const api = (method, path, body) => window.desktopBridge.call(method, path, body);

const conn = { attempt: 0, timer: 0, generation: 0 };
export async function connect() {
  clearTimeout(conn.timer);
  const generation = ++conn.generation;
  const pending = [];
  let ready = false;
  try {
    const snapshot = await window.desktopBridge.subscribe((event) => {
      if (generation !== conn.generation || !event?.type) return;
      if (ready) onEvent(event); else pending.push(event);
    });
    if (generation !== conn.generation) return;
    loadSnapshot(snapshot);
    ready = true;
    for (const event of pending) onEvent(event);
    conn.attempt = 0;
    publish('connection', { ok: true });
  } catch (error) {
    if (generation !== conn.generation) return;
    publish('connection', { ok: false, text: 'переподключение…', detail: error.message || 'Не удалось подключиться к приложению.' });
    conn.timer = setTimeout(connect, Math.min(1000 * 2 ** conn.attempt++, 8000));
  }
}

export function retry() {
  conn.attempt = 0;
  connect();
}
