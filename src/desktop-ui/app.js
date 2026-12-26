'use strict';
(() => {
  // ===== helpers =====
  const SVGNS = 'http://www.w3.org/2000/svg';
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const svgEl = (tag, attrs, text) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  };
  const icon = (name, cls) => {
    const s = svgEl('svg', { class: 'ico' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' });
    const u = svgEl('use', {}); u.setAttribute('href', '#i-' + name); s.append(u);
    return s;
  };
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const plural = (n, one, few, many) => {
    const m = n % 100, d = n % 10;
    return m > 10 && m < 15 ? many : d === 1 ? one : d >= 2 && d <= 4 ? few : many;
  };
  function fmtDur(ms) {
    if (!(ms >= 0)) return '';
    if (ms < 1000) return Math.round(ms) + ' мс';
    if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' с';
    return Math.floor(ms / 60000) + ' мин ' + Math.round((ms % 60000) / 1000) + ' с';
  }
  const AGENT_COLORS = ['#7c9cff', '#4ade80', '#fbbf24', '#f472b6', '#22d3ee', '#fb923c', '#c084fc', '#a3e635'];
  function agentColor(id) {
    if (!id || id === 'main') return AGENT_COLORS[0];
    const n = parseInt(String(id).replace(/\D/g, ''), 10) || 0;
    return AGENT_COLORS[1 + (n % (AGENT_COLORS.length - 1))];
  }
  function copyButton(getText, label) {
    const text = el('span', { text: label || '' });
    const b = el('button', { class: 'ghost', type: 'button', title: 'Копировать' }, icon('copy'), label ? text : null);
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(getText());
        if (label) { text.textContent = 'Скопировано'; setTimeout(() => { text.textContent = label; }, 1500); }
        else toast('Скопировано в буфер', 'ok');
      } catch { toast('Не удалось скопировать', 'bad'); }
    });
    return b;
  }

  // ===== api / toasts =====
  const api = (method, path, body) => window.desktopBridge.call(method, path, body);
  /** api() that reports failures as a toast; resolves null on failure so callers can `if (await act(...))` */
  async function act(method, path, body, okMsg) {
    try {
      const r = await api(method, path, body);
      if (okMsg) toast(okMsg, 'ok');
      return r;
    } catch (e) { toast(e.message, 'bad'); return null; }
  }
  function toast(text, kind) {
    const box = $('toasts');
    const n = el('div', { class: 'toast ' + (kind || '') }, el('span', { text }));
    n.append(el('button', { type: 'button', 'aria-label': 'Закрыть', onclick: () => n.remove() }, icon('x')));
    box.append(n);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => n.remove(), kind === 'bad' ? 8000 : 3500);
  }

  // ===== state =====
  const S = {
    agents: new Map(), chats: new Map(), tasks: new Map(), links: [], messages: [], todos: new Map(), asks: new Map(),
    projectTasks: new Map(), project: null, projects: [], status: {}, settings: null, profiles: null,
    filter: '', taskFilter: '', selectedChatId: null, archive: null, showArchived: false, expandedProjects: null, selectionSeq: 0, todosOpen: null,
  };
  const MAX_MSGS = 2000, MAX_NODES = 1500;
  const ACTIVE = new Set(['running', 'waiting']);
  function upsertProjectTask(task) {
    if (!task?.id) return;
    const current = S.projectTasks.get(task.id);
    if (!current || (task.revision || 0) >= (current.revision || 0)) S.projectTasks.set(task.id, task);
  }

  function renderProjects() {
    const list = $('project-list'), scroll = list.scrollTop;
    list.textContent = '';
    $('btn-show-archived').setAttribute('aria-pressed', String(S.showArchived));
    const projects = S.projects.slice();
    if (S.project && !projects.some(project => project.id === S.project.id)) projects.unshift({ ...S.project, chats: [] });
    S.expandedProjects ||= new Set(S.project ? [S.project.id] : []);
    for (const project of projects) {
      const chatsById = new Map((project.chats || []).map(chat => [chat.id, chat]));
      if (project.id === S.project?.id) for (const chat of S.chats.values()) chatsById.set(chat.id, { ...chatsById.get(chat.id), ...chat });
      const chats = [...chatsById.values()].filter(chat => S.showArchived || !chat.archivedAt)
        .sort((a, b) => String(b.updatedAt || b.ts || '').localeCompare(String(a.updatedAt || a.ts || '')));
      const expanded = S.expandedProjects.has(project.id);
      const group = el('section', { class: 'project-group' });
      const heading = el('button', { type: 'button', class: 'project-heading', 'data-project': project.id, 'aria-expanded': String(expanded), title: project.path, onclick: () => {
        if (expanded) S.expandedProjects.delete(project.id); else S.expandedProjects.add(project.id);
        renderProjects();
        [...document.querySelectorAll('.project-heading')].find(item => item.dataset.project === project.id)?.focus();
      } }, icon('folder'), el('span', { text: project.name || project.path }));
      group.append(heading);
      if (expanded) {
        if (!chats.length) group.append(el('div', { class: 'project-empty', text: [...chatsById.values()].some(chat => chat.archivedAt) ? 'Чаты в архиве' : 'Чатов пока нет' }));
        for (const chat of chats) {
          const current = project.id === S.project?.id && !S.archive && chat.id === S.status.chatId;
          const selected = S.archive?.project.id === project.id && S.archive.chat.id === chat.id;
          const stale = chat.status === 'running' && !current;
          const state = current && S.status.busy ? 'running' : stale ? 'idle' : chat.status || 'idle';
          const title = chat.title || 'Новый чат';
          group.append(el('div', { class: 'project-chat-row' + (chat.archivedAt ? ' archived' : '') },
            el('button', { type: 'button', class: 'project-chat', 'aria-current': selected || current ? 'page' : null, title: chat.title || chat.id, onclick: async () => { if (await selectProjectChat(project.id, chat.id)) { closeProjects(); show('chat'); } } },
              el('span', { text: title }), chat.archivedAt ? el('small', { text: 'архив' }) : el('i', { class: 'dot st st-' + state, 'aria-hidden': 'true' }), el('span', { class: 'visually-hidden', text: stale ? 'последняя запись: работал' : STATUS_LABEL[state] || state })),
            el('details', { class: 'project-chat-actions' },
              el('summary', { 'aria-label': 'Действия с чатом: ' + title, title: 'Действия с чатом' }, '⋯'),
              el('div', { class: 'project-chat-menu' },
                el('button', { type: 'button', text: chat.archivedAt ? 'Восстановить' : 'Архивировать', onclick: () => changeChatArchive(project.id, chat) }),
                el('button', { type: 'button', class: 'danger-text', text: 'Удалить', onclick: () => deleteProjectChat(project.id, chat) })))));
        }
      }
      list.append(group);
    }
    list.scrollTop = scroll;
  }

  function loadSnapshot(s) {
    const previousProfile = S.profiles?.active || S.status.profile;
    S.agents = new Map((s.agents || []).map((a) => [a.id, a]));
    S.chats = new Map((s.chats || []).map((c) => [c.id, c]));
    S.tasks = new Map((s.tasks || []).map((t) => [t.id, t]));
    S.links = s.links || [];
    S.messages = s.messages || [];
    const t = s.todos || {};
    S.todos = new Map(Array.isArray(t) ? t.map((x) => [x.agentId, x.items]) : Object.entries(t));
    S.asks = new Map((s.asks || []).map((a) => [a.id, a]));
    S.status = s.status || {};
    S.settings = s.settings || S.settings;
    S.profiles = s.profiles || S.profiles;
    S.project = s.project || S.project;
    S.projects = s.projects || S.projects;
    S.projectTasks = new Map((s.projectTasks || []).map((task) => [task.id, task]));
    if (!S.archive) S.selectedChatId = null;
    if (previousProfile && previousProfile !== (S.profiles?.active || S.status.profile)) form.dirty = false;
    if (S.filter && !S.agents.has(S.filter)) S.filter = '';
    graph.fitted = false;
    renderAll();
  }

  function onEvent(ev) {
    switch (ev.type) {
      case 'snapshot': return loadSnapshot(ev);
      case 'agent':
        S.agents.set(ev.id, Object.assign(S.agents.get(ev.id) || {}, ev));
        if (!ACTIVE.has(ev.status)) settleTools(ev.id, 'lost');
        renderAgentChips(); renderGraph(); return;
      case 'chat': S.chats.set(ev.id, Object.assign(S.chats.get(ev.id) || {}, ev)); renderProjects(); renderStatus(); renderGraph(); return;
      case 'projects': S.projects = ev.projects || []; renderProjects(); return;
      case 'task': S.tasks.set(ev.id, Object.assign(S.tasks.get(ev.id) || {}, ev)); renderGraph(); return;
      case 'project_task':
        upsertProjectTask(ev.task);
        renderProjectTasks(); return;
      case 'profiles': {
        const changed = S.profiles?.active && S.profiles.active !== ev.profiles?.active;
        S.profiles = ev.profiles || S.profiles; S.settings = ev.settings || S.settings; S.status = ev.status || S.status;
        if (changed) form.dirty = false;
        renderProfiles(); renderStatus();
        if (changed || !form.dirty) renderSettings();
        return;
      }
      case 'link':
        if (!S.links.some((l) => l.from === ev.from && l.to === ev.to && l.kind === ev.kind)) S.links.push(ev);
        renderGraph(); return;
      case 'message': case 'log':
        S.messages.push(ev);
        if (S.messages.length > MAX_MSGS) S.messages.splice(0, S.messages.length - MAX_MSGS);
        if (visible(ev)) addEvent(ev, true);
        if (ev.type === 'message') renderGraph();
        return;
      case 'todo': S.todos.set(ev.agentId, ev.items || []); renderTodos(); return;
      case 'ask': S.asks.set(ev.id, ev); syncAsks(); return;
      case 'ask_done': S.asks.delete(ev.id); syncAsks(); return;
      case 'status': {
        const changed = S.status.chatId !== ev.chatId || S.status.busy !== ev.busy;
        S.status = ev; renderStatus(); if (changed) renderProjects(); renderChatContext(); syncProfileRuntime(); return;
      }
      case 'storage_error': toast('Не удалось сохранить проект: ' + (ev.error || 'неизвестная ошибка'), 'bad'); return;
      default:
    }
  }

  // ===== desktop connection =====
  const conn = { attempt: 0, timer: 0, overlayTimer: 0, generation: 0 };
  function setOnline(ok, text) {
    $('conn-chip').className = 'nav-foot ' + (ok ? 'ok' : 'bad');
    $('conn-text').textContent = text || (ok ? 'онлайн' : 'нет связи');
    clearTimeout(conn.overlayTimer);
    if (ok) { $('conn-overlay').hidden = true; return; }
    conn.overlayTimer = setTimeout(() => { $('conn-overlay').hidden = false; }, 700);
  }
  async function connect() {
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
      setOnline(true);
    } catch (error) {
      if (generation !== conn.generation) return;
      setOnline(false, 'переподключение…');
      $('conn-detail').textContent = error.message || 'Не удалось подключиться к приложению.';
      conn.timer = setTimeout(connect, Math.min(1000 * 2 ** conn.attempt++, 8000));
    }
  }

  // ===== markdown (DOM-built, never innerHTML) =====
  const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\s][^*\n]*?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  function inline(text, parent) {
    let last = 0, m;
    INLINE_RE.lastIndex = 0;
    while ((m = INLINE_RE.exec(text))) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      if (m[1] != null) parent.append(el('code', { text: m[1] }));
      else if (m[2] != null) parent.append(el('strong', { text: m[2] }));
      else if (m[3] != null) parent.append(el('em', { text: m[3] }));
      else parent.append(el('a', { href: m[5], target: '_blank', rel: 'noopener noreferrer', text: m[4] }));
      last = INLINE_RE.lastIndex;
    }
    if (last < text.length) parent.append(text.slice(last));
  }
  function codeBlock(code, lang) {
    return el('div', { class: 'codeblock' },
      el('header', null, el('span', { text: lang || 'code' }), copyButton(() => code, 'Копировать')),
      el('pre', null, el('code', { text: code })));
  }
  const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const isBlockStart = (line, next) => /^\s*```|^#{1,4}\s|^\s*>/.test(line) || HR_RE.test(line) || LIST_RE.test(line) || (line.includes('|') && next != null && TABLE_SEP.test(next));
  const splitRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

  function buildList(items, root) {
    const stack = [];
    for (const it of items) {
      while (stack.length && stack[stack.length - 1].indent > it.indent) stack.pop();
      let top = stack[stack.length - 1];
      if (!top || top.indent < it.indent) {
        const list = el(it.ordered ? 'ol' : 'ul');
        (top ? top.list.lastElementChild || top.list : root).append(list);
        top = { indent: it.indent, list }; stack.push(top);
      }
      const li = el('li'); inline(it.text, li); top.list.append(li);
    }
  }
  function markdown(src) {
    const root = el('div', { class: 'md' });
    const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if ((m = /^\s*```\s*([\w+#.-]*)/.exec(line))) {
        const buf = []; i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
        i++; root.append(codeBlock(buf.join('\n'), m[1])); continue;
      }
      if (!line.trim()) { i++; continue; }
      if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { const h = el('h' + m[1].length); inline(m[2], h); root.append(h); i++; continue; }
      if (HR_RE.test(line)) { root.append(el('hr')); i++; continue; }
      if (/^\s*>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        root.append(el('blockquote', null, ...markdown(buf.join('\n')).childNodes)); continue;
      }
      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        const head = splitRow(line); i += 2;
        const tbody = el('tbody');
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const tr = el('tr');
          for (const c of splitRow(lines[i++])) { const td = el('td'); inline(c, td); tr.append(td); }
          tbody.append(tr);
        }
        const tr = el('tr'); for (const c of head) { const th = el('th'); inline(c, th); tr.append(th); }
        root.append(el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, tr), tbody))); continue;
      }
      if (LIST_RE.test(line)) {
        const items = [];
        while (i < lines.length && (m = LIST_RE.exec(lines[i]))) { items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered: /\d/.test(m[2]), text: m[3] }); i++; }
        buildList(items, root); continue;
      }
      const p = el('p'); let first = true;
      while (i < lines.length && lines[i].trim() && (first || !isBlockStart(lines[i], lines[i + 1]))) {
        if (!first) p.append(el('br'));
        inline(lines[i++], p); first = false;
      }
      root.append(p);
    }
    return root;
  }

  // ===== chat =====
  const chat = { stick: true, unseen: 0, sys: null, pending: new Map(), askNodes: new Map() };
  const box = () => $('messages');
  const activeChatId = () => S.selectedChatId || S.status.chatId || null;
  const belongsToSelectedChat = (ev) => {
    const id = activeChatId();
    if (!id) return true;
    return ev.chatId === id || (!ev.chatId && !S.selectedChatId);
  };
  const visible = (ev) => belongsToSelectedChat(ev) && (!S.filter || (ev.agentId || 'main') === S.filter);

  function agentTag(id) {
    if (S.filter || !id || id === 'main') return null;
    const t = el('span', { class: 'agent-tag', text: id });
    t.style.setProperty('--ag', agentColor(id));
    return t;
  }
  function appendNode(n, isSys) {
    const b = box();
    if (n.classList.contains('user') || S.filter) b.querySelector('.empty')?.remove(); // hint stays until the first user message
    if (!isSys) chat.sys = null;
    const firstAsk = b.querySelector('.ask');
    firstAsk ? b.insertBefore(n, firstAsk) : b.append(n);
  }
  function afterAppend(live) {
    const b = box();
    while (b.children.length > MAX_NODES) b.firstChild.remove();
    if (chat.stick) scrollEnd();
    else if (live) { chat.unseen++; updateJump(); }
  }
  function scrollEnd() {
    const b = box();
    b.scrollTop = b.scrollHeight;
    chat.stick = true; chat.unseen = 0; updateJump();
  }
  function updateJump() {
    $('jump').hidden = chat.stick;
    $('jump-n').textContent = chat.unseen ? String(chat.unseen) : '';
  }

  // --- tool cards (call + result paired into one card) ---
  const KEY_ARGS = ['path', 'file_path', 'filepath', 'file', 'command', 'cmd', 'url', 'pattern', 'query', 'q', 'from', 'source', 'name', 'dir', 'directory', 'question', 'selector', 'text', 'content', 'code'];
  function keyArg(args) {
    if (!args || typeof args !== 'object') return '';
    let v = KEY_ARGS.map((k) => args[k]).find((x) => typeof x === 'string' && x);
    if (v == null) v = Object.values(args).find((x) => typeof x === 'string' && x) || '';
    if (args.url === v && typeof args.method === 'string') v = args.method.toUpperCase() + ' ' + v;
    return oneLine(v);
  }
  function parseArgs(text) { try { const o = JSON.parse(text); return o && typeof o === 'object' ? o : null; } catch { return null; } }
  const CAP = 20000;
  const capText = (t) => (t.length > CAP ? t.slice(0, CAP) + '\n… (обрезано в панели, всего ' + t.length + ' симв.)' : t);
  const TOOL_STATE_TITLE = { run: 'выполняется', ok: 'готово', err: 'ошибка', lost: 'результат не получен' };

  function setToolState(card, st) {
    card.node.classList.remove('run', 'ok', 'err', 'lost');
    card.node.classList.add(st);
    card.stateNode.textContent = '';
    if (st === 'ok') card.stateNode.append(icon('check'));
    else if (st === 'err') card.stateNode.append(icon('x'));
    else if (st === 'lost') card.stateNode.textContent = '–';
    card.stateNode.title = TOOL_STATE_TITLE[st];
  }
  function toolSection(title, text) {
    return el('div', { class: 'tool-sec' }, el('h4', null, el('span', { text: title }), copyButton(() => text, 'Копировать')), el('pre', { class: 'mono', text: capText(text) }));
  }
  function toggleTool(card, open) {
    card.node.classList.toggle('open', open);
    card.head.setAttribute('aria-expanded', String(open));
    if (open && !card.body) {
      card.body = el('div', { class: 'tool-body' }, toolSection('Аргументы', card.argsText));
      if (card.resultText != null) card.body.append(toolSection('Результат', card.resultText || '(пусто)'));
      card.node.append(card.body);
    }
    if (card.body) card.body.hidden = !open;
  }
  function createToolCard(ev) {
    const args = parseArgs(ev.text || '');
    const arg = keyArg(args);
    const card = { argsText: ev.text || '{}', ts: ev.ts, resultText: null };
    card.stateNode = el('span', { class: 'tool-state' });
    card.durNode = el('span', { class: 'tool-dur' });
    card.head = el('button', { class: 'tool-head', type: 'button', 'aria-expanded': 'false' },
      el('span', { class: 'tool-name', text: ev.name || 'tool' }),
      el('span', { class: 'tool-arg', text: trunc(arg, 200), title: arg }),
      card.durNode, card.stateNode, icon('chevron', 'tool-chev'));
    card.head.addEventListener('click', () => toggleTool(card, !card.node.classList.contains('open')));
    card.node = el('div', { class: 'tool' }, card.head);
    const tag = agentTag(ev.agentId);
    if (tag) card.head.prepend(tag);
    setToolState(card, 'run');
    return card;
  }
  function settleTools(agentId, st) {
    const list = chat.pending.get(agentId);
    if (!list) return;
    for (const c of list) setToolState(c, st);
    chat.pending.delete(agentId);
  }
  function startTool(ev) {
    const id = ev.agentId || 'main';
    settleTools(id, 'lost'); // one call per response: an older call without a result never got one
    const card = createToolCard(ev);
    chat.pending.set(id, [card]);
    appendNode(card.node);
  }
  function finishTool(ev) {
    const id = ev.agentId || 'main';
    const list = chat.pending.get(id);
    const text = ev.text == null ? '' : String(ev.text);
    let card = list && list.shift();
    if (list && !list.length) chat.pending.delete(id);
    if (!card) { card = createToolCard({ name: ev.name || 'result', text: '{}', agentId: id, ts: ev.ts }); appendNode(card.node); }
    card.resultText = text;
    card.durNode.textContent = fmtDur(ev.ts - card.ts);
    setToolState(card, ev.isError ? 'err' : 'ok');
    if (ev.isError) card.node.insertBefore(el('div', { class: 'tool-note', text: trunc(oneLine(text), 240) }), card.body || null);
    if (card.body) card.body.append(toolSection('Результат', text || '(пусто)'));
  }

  // --- the rest of the timeline ---
  function addSys(ev) {
    const text = oneLine(ev.text == null ? '' : ev.text);
    if (!text) return;
    if (!chat.sys) {
      const sum = el('button', { class: 'sys-sum', type: 'button', 'aria-expanded': 'false' }, el('i', { class: 'dot' }), el('span', { class: 't' }), el('span', { class: 'n' }));
      const ul = el('ul', { class: 'sys-lines', hidden: true });
      const node = el('div', { class: 'sys' }, sum, ul);
      sum.addEventListener('click', () => { ul.hidden = !ul.hidden; sum.setAttribute('aria-expanded', String(!ul.hidden)); });
      chat.sys = { node, sum, ul, count: 0 };
      appendNode(node, true);
    }
    const g = chat.sys;
    g.count++;
    g.ul.append(el('li', { class: ev.level === 'dim' ? 'dim' : '', text }));
    g.node.classList.toggle('success', ev.level === 'success');
    g.sum.querySelector('.t').textContent = text;
    g.sum.querySelector('.n').textContent = g.count > 1 ? '+' + (g.count - 1) : '';
    g.sum.title = g.count > 1 ? 'Показать все ' + g.count + ' строк' : text;
  }
  function addAlert(ev) {
    const bad = ev.level === 'error';
    const body = el('div');
    const tag = agentTag(ev.agentId); if (tag) body.append(tag);
    body.append(ev.text == null ? '' : String(ev.text));
    appendNode(el('div', { class: 'alert ' + (bad ? 'error' : 'warn'), role: bad ? 'alert' : null }, icon('alert'), body));
  }
  function addFinal(ev) {
    const text = ev.text == null ? '' : String(ev.text);
    const head = el('div', { class: 'final-head' }, el('span', { text: 'Итог' }));
    const tag = agentTag(ev.agentId); if (tag) head.append(tag);
    head.append(copyButton(() => text, 'Копировать'));
    appendNode(el('article', { class: 'final' }, head, markdown(text)));
  }
  function addEvent(ev, live) {
    const text = ev.text == null ? '' : String(ev.text);
    if (ev.type === 'log') {
      if (/^\s*Task:/i.test(text)) return; // already shown as the user message
      if (ev.level === 'warn' || ev.level === 'error') addAlert(ev); else addSys(ev);
    } else if (ev.role === 'user' || ev.role === 'assistant') {
      const n = el('div', { class: 'msg ' + ev.role }); const tag = agentTag(ev.agentId);
      if (tag) n.append(tag);
      n.append(ev.role === 'user' ? text : markdown(text)); appendNode(n);
    } else if (ev.role === 'prompt' || ev.role === 'response') {
      appendNode(el('details', { class: 'raw-message' }, el('summary', { text: ev.role === 'prompt' ? 'Промпт, отправленный в DeepSeek' : 'Полный ответ DeepSeek' }), el('pre', { text })));
    } else if (ev.role === 'tool') {
      if (ev.phase === 'result' || (ev.phase == null && !ev.name)) finishTool(ev); else startTool(ev);
    } else if (ev.role === 'final') addFinal(ev);
    else addSys({ level: 'info', text });
    afterAppend(live);
  }

  function emptyState() {
    if (S.filter) return el('div', { class: 'empty' }, el('p', { text: 'У агента ' + S.filter + ' пока нет сообщений.' }));
    if (S.archive) return el('div', { class: 'empty' }, el('p', { text: S.archive.chat.legacy ? 'Для этого старого чата локальная переписка недоступна.' : 'В этом чате пока нет сохранённых сообщений.' }));
    return el('div', { class: 'empty' },
      el('div', { class: 'logo', text: 'DS' }),
      el('h2', { text: 'Что нужно сделать?' }));
  }
  function renderMessages() {
    const b = box();
    b.textContent = ''; chat.sys = null; chat.pending = new Map(); chat.askNodes = new Map();
    const visibleMessages = (S.archive?.messages || S.messages).filter(visible);
    for (const ev of visibleMessages) addEvent(ev, false);
    const archiveTasks = S.archive ? [...(S.archive.tasks || []), ...(S.archive.projectTasks || [])] : [];
    if (archiveTasks.length) b.prepend(el('section', { class: 'chat-task-history' },
      el('h3', { text: 'Задачи чата' }),
      el('ul', null, ...archiveTasks.map(task => el('li', null,
        el('span', { text: task.title || task.id }),
        el('small', { text: [STATUS_LABEL[task.status] || task.status, task.agentLabel || task.role || task.agentId].filter(Boolean).join(' · ') }))))));
    for (const [id, a] of S.agents) if (!ACTIVE.has(a.status)) settleTools(id, 'lost');
    syncAsks();
    if (S.archive ? !visibleMessages.length && !archiveTasks.length : S.filter ? !b.children.length : !visibleMessages.some((m) => m.role === 'user')) b.prepend(emptyState());
    scrollEnd();
  }

  // --- ask_user cards ---
  function askNode(a) {
    const answer = (v) => act('POST', '/api/ask/' + encodeURIComponent(a.id), { answer: v });
    const inp = el('input', { type: 'text', 'aria-label': 'Свой ответ', placeholder: 'Свой ответ…', autocomplete: 'off' });
    const card = el('div', { class: 'ask', role: 'group', 'aria-label': 'Вопрос агента' },
      el('div', null, el('span', { class: 'agent-tag', text: a.agentId || 'main' }), 'спрашивает:'),
      el('div', { class: 'q', text: a.question }));
    if (a.options && a.options.length) card.append(el('div', { class: 'opts' }, ...a.options.map((o) => el('button', { type: 'button', text: o, onclick: () => answer(o) }))));
    card.append(el('form', { onsubmit: (e) => { e.preventDefault(); if (inp.value.trim()) answer(inp.value.trim()); } }, inp, el('button', { class: 'primary', type: 'submit', text: 'Ответить' })));
    return card;
  }
  function syncAsks() {
    const b = box();
    for (const [id, n] of chat.askNodes) if (!S.asks.has(id)) { n.remove(); chat.askNodes.delete(id); }
    if (S.archive) return;
    for (const [id, a] of S.asks) {
      if (chat.askNodes.has(id) || (S.filter && (a.agentId || 'main') !== S.filter)) continue;
      const n = askNode(a); chat.askNodes.set(id, n);
      b.querySelector('.empty')?.remove();
      b.append(n);
      if (chat.stick) scrollEnd();
    }
    document.title = (S.asks.size ? '(' + S.asks.size + ') ' : '') + 'DeepSeek Agent';
  }

  // --- todos ---
  function renderTodos() {
    const list = $('todo-list'); list.textContent = '';
    const todos = S.archive ? new Map((S.archive.todos || []).map(todo => [todo.agentId, todo.items || []])) : S.todos;
    const groups = (S.filter ? [[S.filter, todos.get(S.filter) || []]] : [...todos]).filter(([, v]) => v && v.length);
    let done = 0, total = 0;
    for (const [id, items] of groups) {
      if (groups.length > 1) list.append(el('div', { class: 'todo-agent', text: id }));
      for (const it of items) {
        total++; if (it.status === 'completed') done++;
        list.append(el('div', { class: 'todo ' + it.status }, el('span', { class: 'box', 'aria-hidden': 'true' }, icon('check')), el('span', { text: it.content })));
      }
    }
    if (!total) list.append(el('div', { class: 'todos-empty', text: 'Агент ещё не составил список задач.' }));
    $('todo-count').textContent = total ? done + '/' + total : '';
    const show = S.todosOpen == null ? total > 0 && window.innerWidth > 1160 : S.todosOpen;
    $('todos').hidden = !show;
    $('btn-todos').setAttribute('aria-pressed', String(show));
  }

  // --- agent chips ---
  function renderAgentChips() {
    const wrap = $('agent-chips'); wrap.textContent = '';
    const mk = (id, label, st) => el('button', { type: 'button', 'aria-pressed': String(S.filter === id), onclick: () => setFilter(S.filter === id ? '' : id), title: st ? id + ' · ' + st : 'Все агенты' },
      st ? el('i', { class: 'dot st st-' + st }) : null, el('span', { text: label }));
    wrap.append(mk('', 'Все'));
    for (const a of S.archive?.agents || S.agents.values()) wrap.append(mk(a.id, a.id + (a.label && a.label !== a.id ? ' · ' + trunc(a.label, 18) : ''), a.status || 'idle'));
  }
  function setFilter(id) {
    S.filter = id || '';
    renderAgentChips(); renderMessages(); renderTodos(); renderGraph();
  }

  // ===== status bar =====
  const parseCtx = (c) => {
    if (c == null) return null;
    const n = typeof c === 'number' ? (c <= 1 ? c * 100 : c) : parseFloat(String(c));
    return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
  };
  function renderStatus() {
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
    if (!dir.home && s.workingDir && !dir.homeAsked) { dir.homeAsked = true; api('GET', '/api/dirs').then((r) => { dir.home = r.home || ''; renderStatus(); }).catch(() => {}); }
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

  // ===== graph =====
  const graph = { x: 0, y: 0, k: 1, fitted: false, manual: false, selectedId: null, w: 0, h: 0 };
  const NODE = { w: 220, h: 88, gx: 26, gy: 64, pad: 20 };
  const STATUS_LABEL = { idle: 'ожидает', running: 'работает', waiting: 'ждёт', done: 'готов', error: 'ошибка', failover: 'перенос', stopped: 'остановлен' };

  function layout(nodes) {
    const byId = new Map(nodes.map((a) => [a.id, a]));
    const depth = new Map();
    const dep = (id, seen = new Set()) => {
      if (depth.has(id)) return depth.get(id);
      if (seen.has(id)) return 0;
      seen.add(id);
      const a = byId.get(id);
      const d = a && byId.has(a.parentId) ? dep(a.parentId, seen) + 1 : 0;
      seen.delete(id);
      depth.set(id, d); return d;
    };
    nodes.forEach((a) => dep(a.id));
    const layers = [];
    nodes.forEach((a) => { const d = depth.get(a.id); (layers[d] = layers[d] || []).push(a); });
    const rows = layers.filter(Boolean);
    const maxN = Math.max(1, ...rows.map((r) => r.length));
    const width = NODE.pad * 2 + maxN * (NODE.w + NODE.gx) - NODE.gx;
    const height = NODE.pad * 2 + Math.max(1, rows.length) * (NODE.h + NODE.gy) - NODE.gy;
    const pos = new Map();
    rows.forEach((r, d) => r.forEach((a, i) => {
      const rowW = r.length * (NODE.w + NODE.gx) - NODE.gx;
      pos.set(a.id, { x: (width - rowW) / 2 + i * (NODE.w + NODE.gx), y: NODE.pad + d * (NODE.h + NODE.gy), row: d, col: i });
    }));
    return { pos, width, height };
  }
  function edgePath(a, b, kind) {
    const { w, h } = NODE;
    if (a.row === b.row) {
      if (Math.abs(a.col - b.col) === 1) { const y = a.y + h / 2 + (kind === 'result' ? 16 : 0), left = a.x < b.x; return `M${left ? a.x + w : a.x} ${y}L${left ? b.x : b.x + w} ${y}`; }
      const x1 = a.x + w / 2, x2 = b.x + w / 2; // skip over neighbours: arc above the row
      return `M${x1} ${a.y}C${x1} ${a.y - 50} ${x2} ${a.y - 50} ${x2} ${a.y}`;
    }
    const down = a.y < b.y, centerA = a.x + w / 2, centerB = b.x + w / 2;
    const x1 = centerA + (kind === 'result' ? 20 : Math.max(-w / 4, Math.min(w / 4, (centerB - centerA) / 3)));
    const x2 = centerB + (kind === 'result' ? 20 : 0);
    const y1 = a.y + (down ? h : 0), y2 = b.y + (down ? 0 : h), my = (y1 + y2) / 2;
    return `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`;
  }
  function renderGraph() {
    if ($('view-graph').hidden) return;
    const svg = $('graph'); svg.textContent = '';
    let rootChat = S.chats.get(S.selectedChatId) || S.chats.get(S.status.chatId) || [...S.chats.values()].findLast(c => c.agentId === 'main');
    const visited = new Set();
    while (rootChat && !visited.has(rootChat.id)) {
      visited.add(rootChat.id);
      const childTask = [...S.tasks.values()].find(t => t.chatId === rootChat.id && S.links.some(l => ['spawn', 'failover'].includes(l.kind) && l.to === t.id));
      const parentId = S.links.find(l => ['spawn', 'failover'].includes(l.kind) && l.to === childTask?.id)?.from;
      const parentChat = S.chats.get(S.tasks.get(parentId)?.chatId);
      if (!parentChat) break;
      rootChat = parentChat;
    }
    const chats = rootChat ? [{ ...rootChat, type: 'chat', parentId: null }] : [];
    const visibleTasks = new Map([...S.tasks.values()].filter(t => t.chatId === rootChat?.id).map(t => [t.id, t]));
    let added;
    do {
      added = false;
      for (const link of S.links) {
        if (!['spawn', 'failover'].includes(link.kind) || !visibleTasks.has(link.from) || visibleTasks.has(link.to) || !S.tasks.has(link.to)) continue;
        visibleTasks.set(link.to, S.tasks.get(link.to)); added = true;
      }
    } while (added);
    const tasks = [...visibleTasks.values()].map(t => ({ ...t, type: 'task', taskId: t.id, parentId: S.links.find(l => ['spawn', 'failover'].includes(l.kind) && l.to === t.id && visibleTasks.has(l.from))?.from || rootChat?.id }));
    const taskById = new Map(tasks.map(t => [t.id, t]));
    const nodes = [...chats, ...tasks];
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const graphList = $('graph-list'); graphList.textContent = '';
    for (const n of nodes) graphList.append(el('li', { text: `${n.type === 'chat' ? 'Чат' : n.type === 'task' ? 'Задача' : 'Агент'}: ${n.title || n.label || n.id}; профиль ${n.profile || 'не указан'}; ${STATUS_LABEL[n.status] || n.status || 'ожидает'}` }));
    $('graph-empty').hidden = nodes.length > 0;
    $('graph-count').textContent = nodes.length ? nodes.length + ' ' + plural(nodes.length, 'узел', 'узла', 'узлов') : '';
    const links = S.links.filter(l => nodeById.has(l.from) && nodeById.has(l.to));
    for (const t of tasks) if (t.parentId === rootChat?.id) links.push({ from: rootChat.id, to: t.id, kind: 'contains' });
    for (const link of links) graphList.append(el('li', { text: `${link.kind}: ${taskById.get(link.from)?.title || link.from} → ${taskById.get(link.to)?.title || link.to}` }));
    const { pos, width, height } = layout(nodes);
    const geometryChanged = graph.w !== width || graph.h !== height;
    graph.w = width; graph.h = height;
    if (!nodeById.has(graph.selectedId)) graph.selectedId = tasks.findLast(t => t.status === 'running')?.id || tasks.at(-1)?.id || rootChat?.id || null;
    const selectedNode = nodeById.get(graph.selectedId);
    const detail = $('graph-detail'); detail.textContent = '';
    if (selectedNode) {
      const name = selectedNode.title || selectedNode.label || selectedNode.id;
      const related = links.filter(l => l.kind !== 'contains' && (l.from === selectedNode.id || l.to === selectedNode.id));
      const recent = S.messages.filter(m => m.type !== 'log' && (selectedNode.type === 'chat' ? m.chatId === selectedNode.id : m.taskId === selectedNode.id)).slice(-3);
      const relationName = (id) => nodeById.get(id)?.title || nodeById.get(id)?.label || id;
      const relationLabel = { spawn: 'запустил', result: 'вернул результат', failover: 'перенос после сбоя' };
      detail.append(...[el('div', { class: 'graph-detail-kind', text: selectedNode.type === 'chat' ? 'Чат' : 'Задача' }),
        el('h3', { text: name }),
        el('dl', null,
          el('dt', { text: 'Статус' }), el('dd', { text: STATUS_LABEL[selectedNode.status] || selectedNode.status || 'ожидает' }),
          el('dt', { text: 'Исполнитель' }), el('dd', { text: selectedNode.agentLabel || selectedNode.label || S.agents.get(selectedNode.agentId)?.label || selectedNode.agentId || '—' }),
          el('dt', { text: 'Профиль' }), el('dd', { text: selectedNode.profile || '—' }),
          selectedNode.role ? el('dt', { text: 'Роль' }) : null, selectedNode.role ? el('dd', { text: selectedNode.role }) : null),
        recent.length ? el('h4', { text: 'Последние сообщения' }) : null,
        recent.length ? el('div', { class: 'graph-messages' }, ...recent.map(m => el('details', null,
          el('summary', { text: `${m.role || 'сообщение'}: ${trunc(oneLine(m.text || ''), 70)}` }),
          el('p', { text: m.text || '' })))) : null,
        related.length ? el('h4', { text: 'Взаимодействия' }) : null,
        related.length ? el('ul', { class: 'graph-relations' }, ...related.map((l) => el('li', { text: `${relationName(l.from)} → ${relationName(l.to)}: ${relationLabel[l.kind] || l.kind}` }))) : null].filter(Boolean));
      const chatId = selectedNode.type === 'chat' ? selectedNode.id : selectedNode.chatId || taskById.get(selectedNode.taskId)?.chatId;
      if (chatId && S.chats.has(chatId)) detail.append(el('button', { type: 'button', text: 'Открыть чат', onclick: async () => { if (await selectChat(chatId)) show('chat'); } }));
    } else detail.append(el('p', { class: 'muted', text: 'Выберите узел графа.' }));
    const root = svgEl('g', { id: 'graph-root' });
    const defs = svgEl('defs', {});
    for (const [k, c] of [['spawn', '#55607d'], ['result', '#4ade80'], ['failover', '#fb923c'], ['live', '#60a5fa']]) {
      const mk = svgEl('marker', { id: 'ar-' + k, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' });
      mk.append(svgEl('path', { d: 'M0 0L10 5L0 10z', fill: c })); defs.append(mk);
    }
    root.append(defs);
    for (const l of links) {
      const a = pos.get(l.from), b = pos.get(l.to); if (!a || !b) continue;
      const live = ['spawn', 'assign'].includes(l.kind) && nodeById.get(l.to)?.status === 'running';
      const kind = live ? 'live' : (['result', 'failover'].includes(l.kind) ? l.kind : 'spawn');
      const p = svgEl('path', { d: edgePath(a, b, l.kind), class: 'edge ' + kind, 'marker-end': `url(#ar-${kind})` });
      p.append(svgEl('title', {}, `${l.from} → ${l.to} (${l.kind})`));
      root.append(p);
    }
    for (const a of nodes) {
      const p = pos.get(a.id); if (!p) continue;
      const st = a.status || 'idle', task = oneLine(a.title || a.task || '');
      const kindLabel = a.type === 'chat' ? 'Чат' : a.type === 'task' ? 'Задача' : 'Агент';
      const logicalAgent = a.agentId || a.id;
      const title = a.type === 'agent' ? a.label || logicalAgent : a.title || a.id;
      const attrs = { class: `gnode type-${a.type} st-${st}` + (graph.selectedId === a.id ? ' sel' : ''), role: 'button', tabindex: 0, 'data-node-id': a.id, 'aria-label': `${kindLabel} ${title}, ${STATUS_LABEL[st] || st}. ${task}`, transform: `translate(${p.x},${p.y})` };
      const g = svgEl('g', attrs);
      g.append(svgEl('rect', { class: 'halo', width: NODE.w, height: NODE.h, rx: 12 }));
      g.append(svgEl('rect', { class: 'card', width: NODE.w, height: NODE.h, rx: 12 }));
      g.append(svgEl('circle', { class: 'led', cx: 16, cy: 19, r: 4.5 }));
      g.append(svgEl('text', { class: 'kind', x: 30, y: 22 }, kindLabel));
      g.append(svgEl('text', { class: 'state', x: NODE.w - 12, y: 23, 'text-anchor': 'end' }, STATUS_LABEL[st] || st));
      const cut = title.length > 23 ? Math.max(title.lastIndexOf(' ', 23), 12) : title.length;
      g.append(svgEl('text', { class: 'title', x: 14, y: 45 }, trunc(title.slice(0, cut), 23)));
      g.append(svgEl('text', { class: 'title', x: 14, y: 62 }, trunc(title.slice(cut).trim(), 23)));
      g.append(svgEl('text', { class: 'sub', x: 14, y: 79 }, trunc([a.profile, a.agentLabel || a.agentId].filter(Boolean).join(' · '), 30)));
      g.append(svgEl('title', {}, `${kindLabel}: ${title} [${STATUS_LABEL[st] || st}]\n${task}`));
      const go = () => { graph.selectedId = a.id; renderGraph(); };
      g.addEventListener('click', go);
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); document.querySelectorAll('.gnode').forEach((node) => { if (node.dataset.nodeId === a.id) node.focus(); }); } });
      root.append(g);
    }
    svg.append(root);
    if ((!graph.fitted || (geometryChanged && !graph.manual)) && nodes.length) fitGraph();
    applyView();
  }
  function applyView() {
    const r = document.getElementById('graph-root');
    if (r) r.setAttribute('transform', `translate(${graph.x} ${graph.y}) scale(${graph.k})`);
  }
  function fitGraph() {
    const r = $('graph').getBoundingClientRect();
    if (!r.width || !graph.w) return;
    graph.k = Math.max(0.15, Math.min(1, (r.width - 24) / graph.w, (r.height - 24) / graph.h));
    graph.x = (r.width - graph.w * graph.k) / 2;
    graph.y = 16;
    graph.fitted = true; graph.manual = false; applyView();
  }
  function zoomAt(f, cx, cy) {
    const k = Math.max(0.15, Math.min(2.5, graph.k * f)), r = k / graph.k;
    graph.x = cx - (cx - graph.x) * r; graph.y = cy - (cy - graph.y) * r; graph.k = k;
    graph.fitted = true; graph.manual = true; applyView();
  }
  function initGraphInput() {
    const svg = $('graph');
    let drag = null;
    svg.addEventListener('pointerdown', (e) => { if (e.button === 0) drag = { x: e.clientX, y: e.clientY, gx: graph.x, gy: graph.y, moved: false, id: e.pointerId }; });
    svg.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) { drag.moved = true; svg.setPointerCapture(drag.id); svg.classList.add('panning'); }
      graph.x = drag.gx + dx; graph.y = drag.gy + dy; graph.fitted = true; graph.manual = true; applyView();
    });
    const end = () => { drag = null; svg.classList.remove('panning'); };
    svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    const center = (f) => { const r = svg.getBoundingClientRect(); zoomAt(f, r.width / 2, r.height / 2); };
    $('btn-zoom-in').addEventListener('click', () => center(1.25));
    $('btn-zoom-out').addEventListener('click', () => center(1 / 1.25));
    $('btn-fit').addEventListener('click', fitGraph);
    new ResizeObserver(() => { if (!graph.manual && !$('view-graph').hidden) fitGraph(); }).observe($('graph-wrap'));
  }
  function renderLegend() {
    const lg = $('legend');
    lg.append(el('span', null, el('i', { class: 'shape chat' }), 'чат'), el('span', null, el('i', { class: 'shape task' }), 'задача'));
    lg.append(el('i', { class: 'sep' }));
    for (const k of ['running', 'waiting', 'done', 'error', 'failover', 'stopped']) lg.append(el('span', null, el('i', { class: 'dot st st-' + k }), STATUS_LABEL[k]));
    lg.append(el('i', { class: 'sep' }));
    for (const [k, t] of [['spawn', 'запуск'], ['result', 'результат'], ['failover', 'перенос при сбое']]) {
      const s = svgEl('svg', { viewBox: '0 0 26 8', 'aria-hidden': 'true' }); s.append(svgEl('line', { x1: 0, y1: 4, x2: 26, y2: 4, class: 'edge ' + k }));
      lg.append(el('span', null, s, t));
    }
  }

  // ===== settings =====
  const GROUPS = [
    { title: 'Подключение', hint: 'Браузер DeepSeek или OpenAI-совместимый API. Для API укажите адрес и ключ; модель можно выбрать прямо в чате.', keys: ['PROVIDER', 'API_BASE_URL', 'API_MODEL', 'API_KEY'] },
    { title: 'Браузер', hint: 'Окно DeepSeek, прокси и ожидание ответа.', keys: ['HEADLESS', 'PROXY', 'RESPONSE_TIMEOUT', 'STABLE_DELAY', 'SEND_DELAY', 'BUSY_MAX_RETRIES', 'BUSY_RETRY_DELAY'] },
    { title: 'Агент', hint: 'Лимиты шагов и контекста, свои инструкции.', keys: ['MAX_ITERATIONS', 'CONTEXT_LIMIT', 'CONTEXT_ROLLOVER', 'MAX_OUTPUT_LENGTH', 'EXTRA_INSTRUCTIONS'] },
    { title: 'Субагенты и отказоустойчивость', hint: 'Задачи автоматически распределяются по отдельным профилям; каждый профиль использует свою сессию, прокси и лимитер. Если профилей не хватает, оставшиеся задачи открываются во вкладках главного аккаунта.', keys: ['SUBAGENTS_ENABLED', 'MAX_SUBAGENTS', 'SUBAGENT_RATE', 'SUBAGENT_RETRIES', 'SUBAGENT_RETRY_DELAY'] },
    { title: 'MCP', hint: 'Внешние MCP-серверы с дополнительными инструментами.', keys: ['mcpServers', 'MCP_START_TIMEOUT', 'MCP_CALL_TIMEOUT'] },
  ];
  const RELAUNCH = new Set(['HEADLESS', 'PROXY', 'PROVIDER']);
  const API_BASE_URLS = ['https://api.quotum.org/v1', 'https://api.openai.com/v1', 'https://openrouter.ai/api/v1', 'https://api.deepseek.com', 'https://api.groq.com/openai/v1', 'http://localhost:11434/v1'];
  const form = { fields: [], dirty: false, profile: null };

  const normalize = (type, v) => (type === 'boolean' ? !!v : type === 'number' || type === 'json' ? (v === undefined ? null : v) : v == null ? '' : String(v));

  function buildField(s, v) {
    const id = 'set-' + s.key;
    const f = { key: s.key, type: s.type, orig: normalize(s.type, v), err: '', value: null };
    let input;
    if (s.type === 'boolean') { input = el('input', { type: 'checkbox', id, name: s.key }); input.checked = f.orig; }
    else if (s.key === 'PROVIDER') { input = el('select', { id, name: s.key }, el('option', { value: 'browser', text: 'Браузер DeepSeek' }), el('option', { value: 'api', text: 'OpenAI-совместимый API' })); input.value = f.orig; }
    else if (s.key === 'SUBAGENT_RATE') input = el('input', { type: 'number', id, name: s.key, min: 1, step: 1, value: f.orig.perMin, autocomplete: 'off' });
    else if (s.type === 'number') input = el('input', { type: 'number', id, name: s.key, step: 'any', value: f.orig == null ? '' : f.orig });
    else if (s.type === 'json') { input = el('textarea', { id, name: s.key, rows: 5, spellcheck: 'false', class: 'mono', autocomplete: 'off' }); input.value = f.orig == null ? '' : JSON.stringify(f.orig, null, 2); }
    else if (s.key === 'EXTRA_INSTRUCTIONS') { input = el('textarea', { id, name: s.key, rows: 4, autocomplete: 'off' }); input.value = f.orig; }
    else input = el('input', { type: ['PROXY', 'API_KEY'].includes(s.key) ? 'password' : s.key === 'API_BASE_URL' ? 'url' : 'text', id, name: s.key, value: f.orig, autocomplete: 'off', spellcheck: 'false' });
    f.input = input;
    f.errNode = el('div', { class: 'e', role: 'alert' });
    const desc = [(s.description || '').trim().replace(/([^.!?])$/, '$1.'), RELAUNCH.has(s.key) ? 'Применение перезапускает браузер (только когда агент свободен).' : ''].filter((x) => x && x !== '.').join(' ');
    const head = el('div', { class: 'field-head' }, el('label', { class: 'title', for: id, text: s.label || s.key }), el('span', { class: 'key', text: s.key }));
    const descNode = desc.trim() ? el('div', { class: 'desc', text: desc.trim() }) : null;
    f.node = s.type === 'boolean'
      ? el('div', { class: 'field bool' }, head, descNode, el('label', { class: 'tog' }, input, el('span', { class: 'switch', 'aria-hidden': 'true' })))
      : el('div', { class: 'field' }, head, descNode, input, f.errNode);
    if (s.key === 'API_BASE_URL') {
      input.setAttribute('list', 'api-base-urls');
      f.node.append(el('datalist', { id: 'api-base-urls' }, ...API_BASE_URLS.map((url) => el('option', { value: url }))));
    }
    const update = () => { readField(f); markField(f); refreshBar(); };
    input.addEventListener('input', update); input.addEventListener('change', update);
    return f;
  }
  function markField(f) {
    f.node.classList.toggle('invalid', !!f.err);
    f.node.classList.toggle('dirty', !f.err && !same(f.value, f.orig));
    f.input.setAttribute('aria-invalid', String(!!f.err));
    f.errNode.textContent = f.err;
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
  function renderSettings() {
    const root = $('settings-form'); root.textContent = '';
    form.fields = [];
    form.profile = S.profiles?.active || S.status.profile || null;
    const page = el('div', { class: 'page' }, el('h2', { text: 'Настройки' }), el('p', { class: 'lead', text: 'Сохраняются в активный профиль: ' + (S.status.profile || '—') + '.' }));
    root.append(page);
    if (!S.settings || !S.settings.schema) { page.append(el('p', { class: 'muted', text: 'Загрузка…' })); return; }
    const { values, schema } = S.settings;
    const byKey = new Map(schema.map((s) => [s.key, s]));
    const placed = new Set(GROUPS.flatMap((g) => g.keys));
    const groups = GROUPS.concat({ title: 'Дополнительно', hint: '', keys: schema.map((s) => s.key).filter((k) => !placed.has(k)) });
    for (const g of groups) {
      const specs = g.keys.map((k) => byKey.get(k)).filter(Boolean);
      if (!specs.length) continue;
      const card = el('section', { class: 'card' }, el('h3', { text: g.title }), g.hint ? el('p', { class: 'group-hint', text: g.hint }) : null);
      for (const s of specs) { const f = buildField(s, values[s.key]); form.fields.push(f); card.append(f.node); }
      page.append(card);
    }
    root.append(el('div', { class: 'savebar', id: 'savebar' }, el('div', null,
      el('span', { class: 'state', id: 'save-state', role: 'status' }),
      el('button', { type: 'button', id: 'btn-reset', class: 'ghost', text: 'Сбросить', onclick: renderSettings }),
      el('button', { type: 'submit', id: 'btn-save', class: 'primary', text: 'Сохранить' }))));
    form.fields.forEach(readField);
    refreshBar();
    if (form.saving) form.fields.forEach(f => { f.input.disabled = true; });
  }
  function refreshBar() {
    const changed = form.fields.filter((f) => !f.err && !same(f.value, f.orig)).length;
    const bad = form.fields.filter((f) => f.err).length;
    form.dirty = changed > 0 || bad > 0;
    $('nav-settings-dot').hidden = !form.dirty;
    const st = $('save-state'); if (!st) return;
    $('savebar').classList.toggle('dirty', form.dirty);
    st.classList.toggle('bad', bad > 0);
    st.textContent = form.saving ? 'Сохранение…' : bad ? 'Исправьте ошибки в полях: ' + bad : changed ? 'Несохранённых изменений: ' + changed : 'Все изменения сохранены';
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
      form.fields.forEach(f => { f.input.disabled = false; });
      refreshBar();
    }
  }

  // ===== profiles =====
  async function reloadProfiles() {
    const p = await act('GET', '/api/profiles');
    if (p) { S.profiles = p; renderProfiles(); renderProjectTasks(); }
  }
  function proxyToggle(input, button) {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(show));
    button.querySelector('span').textContent = show ? 'Скрыть' : 'Показать';
  }
  function validProxy(value) {
    if (!value) return true;
    try { const u = new URL(value); return ['http:', 'https:', 'socks5:'].includes(u.protocol) && !!u.hostname; }
    catch { return false; }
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
  function renderProfiles() {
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
    if (next) renderProfiles.pauseTimer = setTimeout(() => { renderProfiles(); renderStatus(); }, Math.min(next - Date.now() + 100, 2_147_483_647));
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

  // ===== durable project tasks =====
  const ROLE_LABEL = { architect: 'Архитектор', implementer: 'Разработчик', reviewer: 'Ревьюер', tester: 'Тестировщик', researcher: 'Исследователь' };
  const PROJECT_TASK_STATUS = {
    pending: 'К запуску', blocked: 'Заблокирована', running: 'В работе', stopping: 'Останавливается', completed: 'Готово', failed: 'Ошибка',
    stopped: 'Остановлена', interrupted: 'Прервана',
  };
  const roleOptions = (selected) => Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, text: label, selected: value === selected }));
  const profileOptions = (selected) => [el('option', { value: '', text: 'Автовыбор отдельного профиля', selected: !selected }),
    ...(S.profiles?.profiles || []).map((p) => el('option', { value: p.name, text: p.name, selected: p.name === selected }))];

  function dependencyReady(task) {
    return (task.dependencies || []).every((id) => S.projectTasks.get(id)?.status === 'completed');
  }
  function renderTaskDependencies() {
    const wrap = $('pt-dependencies'); if (!wrap) return;
    wrap.textContent = '';
    const tasks = [...S.projectTasks.values()];
    if (!tasks.length) { wrap.append(el('span', { class: 'muted', text: 'Нет других задач' })); return; }
    for (const task of tasks) {
      const id = 'dep-' + task.id;
      wrap.append(el('label', { for: id }, el('input', { id, type: 'checkbox', name: 'dependency', value: task.id }),
        el('span', { text: `${task.title} · ${PROJECT_TASK_STATUS[task.status] || task.status}` })));
    }
  }
  async function saveProjectTask(task, role, profile, button) {
    button.disabled = true;
    const result = await act('PATCH', '/api/project-tasks/' + encodeURIComponent(task.id), {
      role: role.value, profile: profile.value || null, expectedRevision: task.revision,
    }, 'Задача обновлена');
    button.disabled = false;
    if (result?.task) { upsertProjectTask(result.task); renderProjectTasks(); }
  }
  async function runProjectTask(task, button) {
    button.disabled = true;
    const result = await act('POST', '/api/project-tasks/' + encodeURIComponent(task.id) + '/run', undefined, 'Задача назначена агенту');
    if (result?.task) upsertProjectTask(result.task);
    renderProjectTasks();
  }
  async function stopProjectTask(task, button) {
    button.disabled = true;
    const result = await act('POST', '/api/project-tasks/' + encodeURIComponent(task.id) + '/stop', undefined, 'Задача остановлена');
    if (result?.task) upsertProjectTask(result.task);
    renderProjectTasks();
  }
  function projectTaskCard(task) {
    const role = el('select', { name: task.id + '-role', 'aria-label': 'Роль для задачи ' + task.title }, ...roleOptions(task.role));
    const profile = el('select', { name: task.id + '-profile', 'aria-label': 'Профиль для задачи ' + task.title }, ...profileOptions(task.profile));
    const save = el('button', { type: 'button', class: 'ghost', text: 'Сохранить назначение' });
    const ready = dependencyReady(task), running = task.status === 'running', stopping = task.status === 'stopping', active = running || stopping;
    role.disabled = active; profile.disabled = active; save.disabled = active;
    save.addEventListener('click', () => saveProjectTask(task, role, profile, save));
    const run = el('button', { type: 'button', class: active ? 'danger' : 'primary', text: stopping ? 'Останавливается…' : running ? 'Остановить' : 'Запустить', disabled: stopping || (!running && !ready),
      title: !ready && !active ? 'Сначала завершите зависимости' : running ? 'Остановить этого проектного агента' : 'Назначить выбранную роль указанному или автоматически выбранному профилю' });
    run.addEventListener('click', () => running ? stopProjectTask(task, run) : runProjectTask(task, run));
    const deps = (task.dependencies || []).map((id) => S.projectTasks.get(id)?.title || id);
    const actions = el('div', { class: 'task-actions' }, save, run);
    if (task.chatId) actions.prepend(el('button', { type: 'button', class: 'ghost', text: 'Открыть чат', onclick: () => selectChat(task.chatId).then(() => show('chat')) }));
    const article = el('article', { class: 'task-card st-' + task.status },
      el('div', { class: 'task-card-head' },
        el('div', null, el('h3', { text: task.title }), el('span', { class: 'task-id', text: task.id })),
        el('span', { class: 'task-status', text: PROJECT_TASK_STATUS[task.status] || task.status })),
      task.brief ? el('p', { class: 'task-brief', text: task.brief }) : null,
      deps.length ? el('div', { class: 'task-deps' }, el('strong', { text: 'Зависит от: ' }), deps.join(', ')) : null,
      !ready ? el('div', { class: 'task-warning', text: 'Ожидает завершения зависимостей' }) : null,
      el('div', { class: 'task-assign' }, el('label', null, el('span', { text: 'Роль' }), role), el('label', null, el('span', { text: 'Профиль' }), profile)),
      task.error ? el('div', { class: 'task-error', role: 'alert', text: task.error }) : null,
      task.result ? el('details', { class: 'task-result' }, el('summary', { text: 'Результат агента' }), el('pre', { text: task.result })) : null,
      actions);
    return article;
  }
  function renderProjectTasks() {
    if (!$('project-task-list')) return;
    const tasks = [...S.projectTasks.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const visibleTasks = tasks.filter((task) => !S.taskFilter || task.status === S.taskFilter || (S.taskFilter === 'failed' && ['failed', 'stopped', 'interrupted', 'blocked'].includes(task.status)));
    $('project-task-project').textContent = S.project ? `${S.project.name} · ${shortPath(S.project.path, 72)}` : 'Текущий проект';
    const active = tasks.filter((task) => ['pending', 'blocked', 'running', 'stopping', 'interrupted'].includes(task.status)).length;
    $('project-task-summary').textContent = tasks.length ? `${active} активных · ${tasks.length} всего` : 'Задач пока нет';
    $('nav-task-count').textContent = active ? String(active) : '';
    $('pt-profile').replaceChildren(...profileOptions($('pt-profile').value));
    renderTaskDependencies();
    const list = $('project-task-list'); list.textContent = '';
    if (!visibleTasks.length) {
      list.append(el('div', { class: 'task-empty', role: 'status' }, el('h3', { text: tasks.length ? 'Нет задач в этом фильтре' : 'План проекта пуст' }),
        el('p', { text: tasks.length ? 'Выберите другой статус.' : 'Добавьте задачу выше или попросите агента составить план проекта.' })));
      return;
    }
    for (const task of visibleTasks) list.append(projectTaskCard(task));
  }
  async function createProjectTask(e) {
    e.preventDefault();
    const formNode = e.currentTarget;
    if (!formNode.reportValidity()) return;
    const data = new FormData(formNode);
    const result = await act('POST', '/api/project-tasks', {
      title: String(data.get('title') || '').trim(), brief: String(data.get('brief') || '').trim(),
      role: String(data.get('role') || 'implementer'), profile: data.get('profile') || null,
      dependencies: data.getAll('dependency').map(String),
    }, 'Задача добавлена в проект');
    if (!result?.task) return;
    upsertProjectTask(result.task);
    formNode.reset(); renderProjectTasks(); $('pt-title').focus();
  }

  // ===== dialogs =====
  function confirmDialog(title, text, okLabel) {
    const d = $('confirm-dialog');
    $('confirm-title').textContent = title; $('confirm-text').textContent = text; $('confirm-ok').textContent = okLabel;
    d.returnValue = '';
    return new Promise((resolve) => {
      d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
      d.showModal();
      $('confirm-cancel').focus();
    });
  }
  const projectChatPath = (projectId, id) => `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(id)}`;
  async function changeChatArchive(projectId, chat) {
    const archived = !chat.archivedAt;
    if (!await act('PATCH', projectChatPath(projectId, chat.id), { archived }, archived ? 'Чат в архиве' : 'Чат восстановлен')) return;
    if (S.archive?.project.id === projectId && S.archive.chat.id === chat.id) showLiveChat();
  }
  async function deleteProjectChat(projectId, chat) {
    if (!await confirmDialog('Удалить чат?', `Локальная переписка «${chat.title || 'Новый чат'}» и её история задач будут удалены без возможности восстановления. Чат в DeepSeek не удаляется.`, 'Удалить')) return;
    if (!await act('DELETE', projectChatPath(projectId, chat.id), undefined, 'Локальный чат удалён')) return;
    if (S.archive?.project.id === projectId && S.archive.chat.id === chat.id) showLiveChat();
  }
  function renderChatContext() {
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
  async function selectProjectChat(projectId, id) {
    const request = ++S.selectionSeq;
    if (projectId === S.project?.id && id === S.status.chatId) { showLiveChat(); return true; }
    const bundle = await act('GET', `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(id)}`);
    if (!bundle) return false;
    if (request !== S.selectionSeq) return false;
    $('chat-status-details').open = false;
    S.archive = bundle; S.selectedChatId = id; S.filter = ''; graph.fitted = false;
    renderAgentChips(); renderMessages(); renderTodos(); renderChatContext(); renderProjects(); renderGraph();
    return true;
  }
  const selectChat = (id) => selectProjectChat(S.project?.id, id);
  function showLiveChat() {
    $('chat-status-details').open = false;
    S.selectionSeq++; S.archive = null; S.selectedChatId = null; S.filter = ''; graph.fitted = false;
    renderAgentChips(); renderMessages(); renderTodos(); renderChatContext(); renderProjects(); renderGraph();
  }
  async function resumeSelectedChat() {
    const archive = S.archive;
    if (!archive) return;
    if (archive.project.id !== S.project?.id && !await act('POST', '/api/workdir', { path: archive.project.path })) return;
    if (await act('POST', '/api/chats/' + encodeURIComponent(archive.chat.id) + '/resume', undefined, 'Чат восстановлен')) showLiveChat();
  }
  function closeProjects() {
    $('projects-sidebar').classList.remove('open');
    $('projects-sidebar').removeAttribute('role');
    $('projects-sidebar').removeAttribute('aria-modal');
    $('projects-backdrop').hidden = true;
    $('col').inert = false; $('nav').inert = false;
    $('btn-projects').setAttribute('aria-expanded', 'false');
  }
  function openProjects() {
    if (window.innerWidth > 1160) return;
    $('projects-sidebar').classList.add('open');
    $('projects-sidebar').setAttribute('role', 'dialog');
    $('projects-sidebar').setAttribute('aria-modal', 'true');
    $('projects-backdrop').hidden = false;
    $('col').inert = true; $('nav').inert = true;
    $('btn-projects').setAttribute('aria-expanded', 'true');
    $('btn-projects-close').focus();
  }

  // ===== working folder picker =====
  const dir = { home: '', homeAsked: false, cur: null, hidden: false, seq: 0 };
  /** Shorten a path for display: ~ for home, middle ellipsis when long. */
  function shortPath(p, max = 48) {
    if (!p) return '';
    if (dir.home && (p === dir.home || p.startsWith(dir.home + '/') || p.startsWith(dir.home + '\\'))) p = '~' + p.slice(dir.home.length);
    if (p.length <= max) return p;
    const k = Math.floor((max - 1) / 2);
    return p.slice(0, k) + '…' + p.slice(p.length - (max - 1 - k));
  }
  function dirRows(ul, names, toPath, label) {
    ul.textContent = '';
    for (const n of names) {
      ul.append(el('li', null, el('button', { type: 'button', title: toPath(n), onclick: () => loadDir(toPath(n)) }, icon('folder'), el('span', { text: label ? label(n) : n }))));
    }
  }
  async function loadDir(p) {
    const my = ++dir.seq, err = $('dir-err'), list = $('dir-list');
    err.textContent = '';
    list.setAttribute('aria-busy', 'true');
    let r;
    try { r = await api('GET', '/api/dirs' + (p != null ? '?path=' + encodeURIComponent(p) : '')); }
    catch (e) { if (my === dir.seq) { err.textContent = e.message; list.removeAttribute('aria-busy'); } return; }
    if (my !== dir.seq) return;
    list.removeAttribute('aria-busy');
    dir.cur = r; dir.home = r.home || dir.home;
    const pathInput = $('dir-path');
    pathInput.value = r.path;
    pathInput.scrollLeft = pathInput.scrollWidth; // long paths: keep the current folder name visible
    $('dir-up').hidden = r.parent == null;
    $('dir-ok').disabled = !r.path; // virtual "drives" listing has no path to select
    renderDirList();
    const rec = (r.recent || []).filter((x) => x !== r.path);
    $('dir-recent-title').hidden = !rec.length;
    dirRows($('dir-recent'), rec, (x) => x, (x) => shortPath(x, 60));
    list.scrollTop = 0;
  }
  function renderDirList() {
    const r = dir.cur; if (!r) return;
    const names = [...(r.dirs || []), ...(dir.hidden ? r.hidden || [] : [])].sort((a, b) => a.localeCompare(b));
    const join = (n) => (r.path === '' ? n : r.path.endsWith(r.sep) ? r.path + n : r.path + r.sep + n);
    dirRows($('dir-list'), names, join);
    if (!names.length) $('dir-list').append(el('li', { class: 'none', text: 'Подпапок нет' }));
  }
  function openDirPicker() {
    if (S.status.busy) return;
    $('dir-note').hidden = !S.messages.some((m) => m.role === 'user');
    $('dir-list').textContent = '';
    $('dir-recent-title').hidden = true; $('dir-recent').textContent = '';
    $('dir-show-hidden').checked = dir.hidden;
    $('dir-dialog').showModal();
    loadDir(S.status.workingDir || null);
    $('dir-path').focus();
  }
  async function chooseDir() {
    const p = dir.cur && dir.cur.path; if (!p) return;
    const btn = $('dir-ok'); btn.disabled = true;
    try { await api('POST', '/api/workdir', { path: p }); }
    catch (e) { $('dir-err').textContent = e.message; btn.disabled = false; return; }
    btn.disabled = false;
    $('dir-dialog').close();
    toast('Папка: ' + shortPath(p), 'ok');
  }

  // ===== API mode: provider switch and model picker =====
  /** Save one setting from the chat. Unsaved edits in the settings form stay; an untouched field follows the new value. */
  async function saveFromChat(key, value) {
    await api('PUT', '/api/settings', { values: { [key]: value } });
    if (S.settings) S.settings.values[key] = value;
    const f = form.fields.find((item) => item.key === key);
    if (f && !f.err && same(f.value, f.orig)) { f.input.value = f.orig = f.value = value; }
    renderStatus();
  }
  async function changeProvider(e) {
    const want = e.target.value;
    if (want === 'api' && !S.settings?.values?.API_KEY) {
      renderStatus();
      show('settings');
      const field = $('set-PROVIDER');
      if (field) { field.value = 'api'; field.dispatchEvent(new Event('change')); $('set-API_KEY').focus(); }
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
      list.append(el('li', null, el('button', { type: 'button', title: id, 'aria-current': id === current ? 'true' : null, onclick: () => chooseModel(id) }, el('span', { text: id }))));
    }
    if (!shown.length) list.append(el('li', { class: 'none', text: models.list.length ? 'Ничего не найдено' : 'Платформа не вернула моделей' }));
  }
  async function openModelDialog() {
    const my = ++models.seq, list = $('model-list');
    models.list = null;
    $('model-search').value = ''; $('model-err').textContent = '';
    list.textContent = '';
    list.setAttribute('aria-busy', 'true');
    list.append(el('li', { class: 'none', text: 'Загрузка…' }));
    renderModelList();
    $('model-dialog').showModal();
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

  // ===== navigation / composer / wiring =====
  function show(view) {
    if (view !== 'chat') $('chat-status-details').open = false;
    document.querySelectorAll('#nav > button').forEach((b) => { if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    document.querySelectorAll('.view').forEach((v) => { v.hidden = v.id !== 'view-' + view; });
    if (view === 'graph') renderGraph();
    if (view === 'tasks') renderProjectTasks();
    if (view === 'settings' && !form.dirty) act('GET', '/api/settings').then((s) => { if (s && !form.dirty) { S.settings = s; renderSettings(); renderStatus(); } });
    if (view === 'profiles') reloadProfiles();
    if (view === 'chat') { renderTodos(); if (!S.selectedChatId) $('input').focus(); }
  }
  function renderAll() {
    renderStatus(); renderProjects(); renderAgentChips(); renderMessages(); renderTodos(); renderGraph(); renderProfiles(); renderProjectTasks(); renderChatContext();
    if (!form.dirty) renderSettings();
  }

  let sending = false;
  function autoGrow() {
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
  function wire() {
    $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
    $('input').addEventListener('input', autoGrow);
    $('input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229) return;
        $('composer').requestSubmit();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('projects-sidebar').classList.contains('open')) { closeProjects(); $('btn-projects').focus(); return; }
      if (e.key === 'Escape' && S.status.busy && !document.querySelector('dialog[open]')) { e.preventDefault(); act('POST', '/api/stop'); }
    });
    $('btn-stop').addEventListener('click', () => act('POST', '/api/stop'));
    $('btn-continue').addEventListener('click', () => act('POST', '/api/continue', { agentId: S.filter || undefined }));
    $('btn-new').addEventListener('click', async () => { if (await act('POST', '/api/new-chat')) showLiveChat(); });
    $('btn-live-chat').addEventListener('click', showLiveChat);
    $('btn-resume-chat').addEventListener('click', resumeSelectedChat);
    document.addEventListener('click', (event) => { if (!event.target.closest('#chat-status-details')) $('chat-status-details').open = false; });
    $('btn-projects').addEventListener('click', openProjects);
    $('btn-show-archived').addEventListener('click', () => { S.showArchived = !S.showArchived; renderProjects(); });
    $('btn-projects-close').addEventListener('click', () => { closeProjects(); $('btn-projects').focus(); });
    $('projects-backdrop').addEventListener('click', () => { closeProjects(); $('btn-projects').focus(); });
    window.addEventListener('resize', () => { if (window.innerWidth > 1160 && $('projects-sidebar').classList.contains('open')) closeProjects(); });
    $('btn-dir').addEventListener('click', openDirPicker);
    $('dir-close').addEventListener('click', () => $('dir-dialog').close());
    $('dir-cancel').addEventListener('click', () => $('dir-dialog').close());
    $('dir-ok').addEventListener('click', chooseDir);
    $('dir-up').addEventListener('click', () => dir.cur && dir.cur.parent != null && loadDir(dir.cur.parent));
    $('dir-form').addEventListener('submit', (e) => { e.preventDefault(); loadDir($('dir-path').value.trim()); });
    $('dir-show-hidden').addEventListener('change', (e) => { dir.hidden = e.target.checked; renderDirList(); });
    $('composer-provider').addEventListener('change', changeProvider);
    $('btn-model').addEventListener('click', openModelDialog);
    $('model-close').addEventListener('click', () => $('model-dialog').close());
    $('model-cancel').addEventListener('click', () => $('model-dialog').close());
    $('model-search').addEventListener('input', renderModelList);
    $('model-form').addEventListener('submit', submitModel);
    $('model-custom').addEventListener('click', () => chooseModel($('model-search').value.trim()));
    $('confirm-ok').addEventListener('click', () => $('confirm-dialog').close('ok'));
    $('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close('cancel'));
    $('btn-login').addEventListener('click', () => act('POST', '/api/login-done', { profile: S.status.loginProfile }, 'Проверяю вход…'));
    $('btn-todos').addEventListener('click', () => { S.todosOpen = $('todos').hidden; renderTodos(); });
    $('jump').addEventListener('click', scrollEnd);
    $('conn-retry').addEventListener('click', () => { conn.attempt = 0; connect(); });
    box().addEventListener('scroll', () => {
      const b = box(); chat.stick = b.scrollHeight - b.scrollTop - b.clientHeight < 60;
      if (chat.stick) chat.unseen = 0;
      updateJump();
    }, { passive: true });
    for (const toggle of [$('st-subagents'), $('composer-subagents')]) toggle.addEventListener('change', async (e) => {
      const want = e.target.checked;
      $('st-subagents').checked = $('composer-subagents').checked = want;
      if (!(await act('PUT', '/api/settings', { values: { SUBAGENTS_ENABLED: want } }))) {
        $('st-subagents').checked = $('composer-subagents').checked = !!S.status.subagents;
      }
    });
    $('composer-subagents').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
    $('settings-form').addEventListener('submit', saveSettings);
    $('profile-create').addEventListener('submit', createProfile);
    $('pc-proxy-toggle').addEventListener('click', () => proxyToggle($('pc-proxy'), $('pc-proxy-toggle')));
    $('project-task-create').addEventListener('submit', createProjectTask);
    document.querySelectorAll('[data-task-filter]').forEach((button) => button.addEventListener('click', () => {
      S.taskFilter = button.dataset.taskFilter;
      document.querySelectorAll('[data-task-filter]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
      renderProjectTasks();
    }));
    window.addEventListener('beforeunload', (e) => { if (form.dirty) e.preventDefault(); });
    document.querySelectorAll('#nav > button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));
    initGraphInput();
  }

  wire(); renderLegend(); renderStatus(); renderAgentChips(); renderTodos(); renderMessages(); renderSettings(); autoGrow();
  connect();
})();
