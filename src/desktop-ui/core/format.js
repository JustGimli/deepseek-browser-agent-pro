export const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
export const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const plural = (n, one, few, many) => {
  const m = n % 100, d = n % 10;
  return m > 10 && m < 15 ? many : d === 1 ? one : d >= 2 && d <= 4 ? few : many;
};
export function fmtDur(ms) {
  if (!(ms >= 0)) return '';
  if (ms < 1000) return Math.round(ms) + ' мс';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' с';
  return Math.floor(ms / 60000) + ' мин ' + Math.round((ms % 60000) / 1000) + ' с';
}
/**
 * The one way the panel names an agent. `index` is the 0-based position among subagents (-1: unknown),
 * `title` the linked project task's title; without one the first line of the agent's task is used.
 */
export function agentName(agent, index, { short, title } = {}) {
  if (agent.id === 'main') return 'Главный агент';
  const base = index >= 0 ? 'Субагент ' + (index + 1) : 'Субагент';
  // A retried subagent is handed a wrapper prompt that starts with "ORIGINAL TASK:".
  const text = title || String(agent.task || '').replace(/^ORIGINAL TASK:\s*/, '').split('\n')[0].trim();
  return short || !text ? base : base + ': ' + text;
}

const AGENT_COLORS = 8; // --agent-0 … --agent-7 in styles/tokens.css; 0 is the main agent
export function agentColor(id) {
  let n = 0;
  if (id && id !== 'main') n = 1 + ((parseInt(String(id).replace(/\D/g, ''), 10) || 0) % (AGENT_COLORS - 1));
  return `var(--agent-${n})`;
}

export const parseCtx = (c) => {
  if (c == null) return null;
  const n = typeof c === 'number' ? (c <= 1 ? c * 100 : c) : parseFloat(String(c));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
};

export const STATUS_LABEL = { idle: 'ожидает', running: 'работает', waiting: 'ждёт', done: 'готов', error: 'ошибка', failover: 'перенос', stopped: 'остановлен' };

export const ROLE_LABEL = { architect: 'Архитектор', implementer: 'Разработчик', reviewer: 'Ревьюер', tester: 'Тестировщик', researcher: 'Исследователь' };
export const PROJECT_TASK_STATUS = {
  pending: 'К запуску', blocked: 'Заблокирована', running: 'В работе', stopping: 'Останавливается', completed: 'Готово', failed: 'Ошибка',
  stopped: 'Остановлена', interrupted: 'Прервана',
};

const KEY_ARGS = ['path', 'file_path', 'filepath', 'file', 'command', 'cmd', 'url', 'pattern', 'query', 'q', 'from', 'source', 'name', 'dir', 'directory', 'question', 'selector', 'text', 'content', 'code'];
export function keyArg(args) {
  if (!args || typeof args !== 'object') return '';
  let v = KEY_ARGS.map((k) => args[k]).find((x) => typeof x === 'string' && x);
  if (v == null) v = Object.values(args).find((x) => typeof x === 'string' && x) || '';
  if (args.url === v && typeof args.method === 'string') v = args.method.toUpperCase() + ' ' + v;
  return oneLine(v);
}
export function parseArgs(text) { try { const o = JSON.parse(text); return o && typeof o === 'object' ? o : null; } catch { return null; } }
const CAP = 20000;
export const capText = (t) => (t.length > CAP ? t.slice(0, CAP) + '\n… (обрезано в панели, всего ' + t.length + ' симв.)' : t);

export let home = '';
export const setHome = (value) => { home = value; };
/** Shorten a path for display: ~ for home, middle ellipsis when long. */
export function shortPath(p, max = 48) {
  if (!p) return '';
  if (home && (p === home || p.startsWith(home + '/') || p.startsWith(home + '\\'))) p = '~' + p.slice(home.length);
  if (p.length <= max) return p;
  const k = Math.floor((max - 1) / 2);
  return p.slice(0, k) + '…' + p.slice(p.length - (max - 1 - k));
}
