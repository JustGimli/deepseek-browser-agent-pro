// src/agent.js — The core agent loop that ties everything together
'use strict';

const fs                           = require('fs');
const os                           = require('os');
const path                         = require('path');
const config                       = require('./config');
const logger                       = require('./logger');
const DeepSeekBrowser              = require('./browser');
const ApiBrowser                   = require('./apiBrowser');
const profiles                     = require('./profiles');
const { contextLimit }             = require('./deepseekApi');
const workdir                      = require('./workdir');
const { emit, setStatus }          = require('./events');
const { setTimeout: sleep }        = require('node:timers/promises');
const { TOOLS, executeTool }       = require('./tools');
const web                          = require('./tools/browser');
const subagentsTool                = require('./tools/subagents');
const { stopProcesses }            = require('./tools/shell');
const { walk }                     = require('./tools/util');
const { connectMcpServers,
        closeMcp }                 = require('./mcp');
const { parseResponse,
        extractCommentary,
        looksLikeToolCall }        = require('./parser');
const { ConversationManager,
        buildHistory }             = require('./prompt');
const { SubagentPool }             = require('./subagents');
const desktop                      = require('./desktop');

const HISTORY_FILE = path.join(os.homedir(), '.deepseek-agent', 'history.json');
let chatCounter = 0;
let taskCounter = 0;
const RETRY_SAFE_TOOLS = new Set(['read_file', 'list_directory', 'find_files', 'search_in_files', 'git_status', 'git_diff', 'git_log', 'read_url', 'todo_write', 'project_task_list']);

/** Keep the start (the original task) and the newest part of a text that outgrew its budget */
const clipMiddle = (text, max) => text.length <= max ? text
  : `${text.slice(0, Math.floor(max / 4))}\n…\n${text.slice(Math.floor(max / 4) + 3 - max)}`;
const browserClass = (settings, Browser = DeepSeekBrowser) => settings.PROVIDER === 'api' ? ApiBrowser : Browser;

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; }
}

function writeHistory(list) {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  const tmp = HISTORY_FILE + '.tmp'; // write + rename: a crash never leaves a half-written history
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, HISTORY_FILE);
}

// ─────────────────────────────────────────────
//  Agent class
// ─────────────────────────────────────────────

class DeepSeekAgent {
  constructor(options = {}) {
    this.config       = options.runtimeConfig || config;
    this.profileName  = options.profileName || profiles.activeName();
    this.chatId       = options.chatId || `chat-${Date.now().toString(36)}-${++chatCounter}`;
    this.Browser      = options.Browser || DeepSeekBrowser;
    this.browser      = options.browser || new (browserClass(this.config, this.Browser))(this.config, { profileName: this.profileName, publishStatus: !options.subagentInfo });
    this._browsers    = options.subagentInfo ? null : new Map([[this.profileName, this.browser]]);
    this._openingProfiles = new Map();
    this.conversation = new ConversationManager(this.config);
    this.options      = options;
    this.id           = options.id || 'main';
    this.label        = options.label || (options.subagentInfo ? `Subagent ${options.subagentInfo.index}/${options.subagentInfo.total}` : 'Main agent');
    this.role         = options.role || options.subagentInfo?.role || (options.subagentInfo ? 'implementer' : 'orchestrator');
    this._running     = false;
    this._abort       = false;   // set by stop(): finish current wait, then end the task
    this._inbox       = [];      // messages typed while the agent is working
    this._history     = null;    // history carried into this DeepSeek chat, repeated if it has to be replaced
    this._projectRuns = new Map();
    this.ready        = true;    // false while the browser is (re)starting or after it failed to start
    this.starting    = false;   // true during init() / restartBrowser()
    this._watchBrowser(this.browser);
  }

  _watchBrowser(browser) {
    browser.onStateChange = running => {
      if (browser === this.browser && !running) this.ready = false;
      if (!this.options.subagentInfo) this.publishStatus();
    };
    browser.onMainPageClosed = () => {
      if (browser !== this.browser || this.starting || this._closingAfterMainExit) return;
      this._closingAfterMainExit = true;
      this.ready = false;
      this.stop();
      if (this.options.subagentInfo) return;
      for (const run of this._projectRuns.values()) run.controller.abort();
      for (const opening of this._openingProfiles.values()) opening.controller.abort();
      Promise.all([...this._browsers.values()].map(item => item.close())).catch(error => logger.error(`Closing profiles: ${error.message}`));
      this.publishStatus();
    };
  }

  browserStates() {
    return Object.fromEntries([...this._browsers].map(([name, browser]) => [name, !!browser.context]));
  }

  hasProfileBrowser(name) { return this._browsers.has(name) || this._openingProfiles.has(name); }

  refreshRuntimeSettings() {
    Object.assign(this.browser.config, profiles.runtime(this.profileName));
    this._subagentPool?._syncLimits();
  }

  startProfile(name) {
    if (name === this.profileName) return Promise.resolve(this.browser);
    if (this._subagentPool?._reservedProfiles.has(name)) throw new Error(`profile is already assigned to another running task: ${name}`);
    const opening = this._openingProfiles.get(name);
    if (opening) return opening.promise;
    const existing = this._browsers.get(name);
    if (existing?.context) return Promise.resolve(existing);
    const settings = profiles.runtime(name);
    const browser = new (browserClass(settings, this.Browser))(settings, { profileName: name, publishStatus: false });
    browser.rateLimiter = this._subagentPool?._limiterFor(name, browser.config);
    this._browsers.set(name, browser);
    this._watchBrowser(browser);
    const controller = new AbortController();
    const promise = (async () => {
      try {
        await browser.launch({ signal: controller.signal });
        await browser.newChat();
        return browser;
      } catch (error) {
        await browser.close().catch(() => {});
        this._browsers.delete(name);
        if (controller.signal.aborted) return null;
        throw error;
      } finally {
        this._openingProfiles.delete(name);
        this.publishStatus();
      }
    })();
    this._openingProfiles.set(name, { promise, controller });
    this.publishStatus();
    return promise;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /** Boot the browser, load DeepSeek and connect MCP servers (before the first prompt lists the tools) */
  async init({ mcp = true } = {}) {
    this.ready = false;
    this.starting = true;
    if (!this.options.subagentInfo) this.publishStatus();
    // Bound before launching: if the launch fails (login, locked profile), restartBrowser() can recover later.
    if (!this.options.subagentInfo && (this.browser instanceof DeepSeekBrowser || this.browser instanceof ApiBrowser)) this.browser.config = profiles.runtime(this.profileName);
    web.bind(this.browser);
    this._subagentPool = new SubagentPool(this.browser);
    this._subagentPool.config = this.config;
    this._subagentPool.openBrowser = name => this._openingProfiles.get(name)?.promise || (this._browsers.get(name)?.context ? this._browsers.get(name) : null);
    subagentsTool.bind(this._subagentPool); // lets DeepSeek call spawn_subagents itself
    try {
      await Promise.all([this.browser.launch(), mcp && connectMcpServers()]);
      await this.browser.newChat();
      this.ready = true;
    } finally {
      this.starting = false;
      this.publishStatus();
    }
  }

  /** Close and reopen the browser with the current config (headless, proxy, profile session) and start a fresh chat */
  async restartBrowser() {
    this._closingAfterMainExit = false;
    this.ready = false;
    this.starting = true;
    if (!this.options.subagentInfo) this.publishStatus();
    try {
      await web.closeWeb();
      const name = profiles.activeName();
      const sameProfile = name === this.profileName;
      const settings = profiles.runtime(name);
      const Browser = browserClass(settings, this.Browser);
      if (name !== this.profileName) {
        let next = this._browsers.get(name);
        if (next && !(next instanceof Browser)) {
          await next.close();
          this._browsers.delete(name);
          next = null;
        }
        if (!next) {
          next = new Browser(settings, { profileName: name });
          this._browsers.set(name, next);
          this._watchBrowser(next);
        }
        this.browser = next;
        this.profileName = name;
        next.config.WORKING_DIR = this.config.WORKING_DIR;
        web.bind(next);
        this._subagentPool.mainBrowser = next;
        this._subagentPool._syncLimits();
        if (this._openingProfiles.has(name)) await this._openingProfiles.get(name).promise;
        else if (!next.context) await next.launch();
        await next.page?.bringToFront?.().catch(() => {});
      } else {
        if ((Browser === ApiBrowser) !== (this.browser instanceof ApiBrowser)) {
          await this.browser.close();
          this.browser = new Browser(settings, { profileName: name });
          this._browsers.set(name, this.browser);
          this._watchBrowser(this.browser);
          if (this._subagentPool) {
            this._subagentPool.mainBrowser = this.browser;
            this._subagentPool._syncLimits();
          }
          await this.browser.launch();
        } else {
          this.browser.config = settings;
          await this.browser.relaunch();
        }
        this.browser.abort = false;
      }
      web.bind(this.browser);
      if (sameProfile && this.browser.chatUrl) await this.browser._restoreChat();
      else await this.newChat();
      this.ready = true;
    } finally {
      this.starting = false;
      this.publishStatus();
    }
  }

  /** Shut down cleanly */
  async shutdown() {
    for (const run of this._projectRuns.values()) run.controller.abort();
    for (const opening of this._openingProfiles.values()) opening.controller.abort();
    stopProcesses();
    closeMcp();
    await web.closeWeb();
    await Promise.all([...this._browsers.values()].map(browser => browser.close()));
  }

  async closeProfile(name) {
    if (name === this.profileName) throw new Error('Cannot close the active profile.');
    if (this._subagentPool?._reservedProfiles.has(name)) throw new Error(`profile is already assigned to another running task: ${name}`);
    const browser = this._browsers.get(name);
    if (!browser) return;
    const opening = this._openingProfiles.get(name);
    if (opening) { opening.controller.abort(); await opening.promise.catch(() => {}); }
    await browser.close();
    this._browsers.delete(name);
    this.publishStatus();
  }

  /** Run one durable project task as a role-bound subagent, even when it is the only worker. */
  async runProjectTask(task) {
    if (!this._subagentPool) throw new Error('Subagent pool is not ready.');
    if (!task?.id || typeof task.title !== 'string') throw new Error('Invalid project task.');
    if (this._projectRuns.has(task.id)) throw new Error('Project task is already running.');
    const reservedProfiles = [...this._projectRuns.values()].map(run => run.profile);
    const [spec] = this._subagentPool.assignTasks([{
      task: task.brief || task.title, profile: task.profile || undefined,
      role: task.role || 'implementer', projectTaskId: task.id,
    }], { reservedProfiles });
    const ctrl = new AbortController();
    this._projectRuns.set(task.id, { controller: ctrl, profile: spec.profile });
    try {
      return await this._subagentPool.spawn(spec.task, 0, 1, ctrl.signal, spec.profile, null, spec.role, task.id, true);
    } finally { this._projectRuns.delete(task.id); }
  }

  stopProjectTask(id) {
    const run = this._projectRuns.get(id);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  /**
   * Run a task to completion.
   * Returns the final response string.
   */
  async run(task) {
    if (this._running) throw new Error('The agent is already running a task.');
    if (!this.ready) throw new Error('The browser is not ready — see the log, then fix Settings/Profiles (that restarts it).');
    this._running   = true;
    this._abort     = false;
    this._ctrl      = new AbortController(); // stop() aborts the running tool (e.g. a long command)
    this.browser.abort = false;
    this._unsafeToolAttempted = false;
    this._hitIterationLimit = false;
    this._taskId = this.options.taskId || `task-${Date.now().toString(36)}-${++taskCounter}`;
    emit('chat', { id: this.chatId, agentId: this.id, title: (this._chatTask || task).slice(0, 120), profile: this.profileName, status: 'running' });
    emit('task', { id: this._taskId, chatId: this.chatId, agentId: this.id, agentLabel: this.label, profile: this.profileName, role: this.role, projectTaskId: this.options.projectTaskId || null, title: task.slice(0, 200), status: 'running' });
    if (this.options.parentTaskId) emit('link', { from: this.options.parentTaskId, to: this._taskId, kind: this.options.taskLinkKind || 'spawn' });
    this._setState('running', task);
    this._pub({ busy: true });
    emit('todo', { agentId: this.id, chatId: this.chatId, taskId: this._taskId, items: [] });
    emit('message', { agentId: this.id, chatId: this.chatId, taskId: this._taskId, role: 'user', text: task });
    const logContext = {
      agentId: this.id,
      chatId: () => this.chatId,
      taskId: () => this._taskId,
      projectDir: () => this.config.WORKING_DIR,
      role: this.role,
      projectTaskId: this.options.projectTaskId,
    };
    try {
      let result = await logger.withContext(logContext, () => this._runLoop(task));
      // Messages typed during the last step have nothing left to ride along with: answer them now.
      while (this._inbox.length && !this._abort && !this._hitIterationLimit) {
        result = await logger.withContext(logContext, () => this._runLoop(this._inbox.splice(0).join('\n')));
      }
      this._setState(this._abort || this._hitIterationLimit ? 'stopped' : 'done');
      return result;
    } catch (err) {
      if (!this._abort) {
        this._setState('error');
        throw err;
      }
      await this.browser._clickStop?.();
      this._setState('stopped');
      return this._stopped();
    } finally {
      this._running = false; // also on throw, so stop() behaves after a failed task
      // The first message never got a reply (error or stop): send system prompt and history again next time.
      // Read from this.conversation: a recovery may have replaced it.
      if (this._unanswered) this.conversation.primed = false;
      this._unanswered = false;
      this._pub({ busy: false, step: null });
    }
  }

  /** Continue the previous task after a stop or the step limit */
  continue() {
    return this.run('Continue the previous task from exactly where you stopped. Do not redo finished steps.');
  }

  continueSubagentFromHistory(bundle, reservedProfiles = []) {
    if (!this._subagentPool) throw new Error('Subagent pool is not ready.');
    const task = bundle.tasks.at(-1);
    const history = buildHistory({ messages: bundle.messages }, this._historyBudget());
    if (!task || !history) throw new Error('The previous subagent has no task or messages to transfer.');
    const parentTaskId = bundle.links.find(link => link.to === task.id && ['spawn', 'failover'].includes(link.kind))?.from || null;
    const handoff = [
      'ORIGINAL TASK: ' + task.title,
      'LOCAL HISTORY OF THE PREVIOUS SUBAGENT CHAT (failed calls are left out):',
      history,
      'Continue from the last unfinished action. Do not redo completed steps; check the current state before changing files.',
    ].join('\n\n');
    const [spec] = this._subagentPool.assignTasks([{ task: handoff, role: task.role || 'implementer' }], {
      reservedProfiles: [...reservedProfiles, bundle.chat?.profile].filter(Boolean),
    });
    return { profile: spec.profile, completion: this._subagentPool.spawn(spec.task, 0, 1, null, spec.profile, parentTaskId, spec.role, task.projectTaskId, true, false) };
  }

  get mainBusy() { return this._running; }
  get busy() { return this._running || this._projectRuns.size > 0; }

  /** Message typed while the agent works: goes out with the next step */
  queue(text) {
    this._inbox.push(text.trim());
    emit('message', { agentId: this.id, chatId: this.chatId, taskId: this._taskId, role: 'user', text });
    logger.info('Queued — goes out with the next step.');
  }

  /** Fresh DeepSeek chat; the old one stays in history */
  async newChat() {
    await this.browser.newChat();
    this.conversation = new ConversationManager(this.config);
    this._resumeContext = null;
    this._history = null;
    this._pendingCleanupChatId = null;
    this.chatId = `chat-${Date.now().toString(36)}-${++chatCounter}`;
    this._taskId = null;
    this._chatTask = null;
    this._inbox.length = 0;
    this._setState('idle');
    this._pub({ chatId: this.chatId });
    this._showContext();
  }

  /** Choose the folder the tools operate in; a chat that already started keeps its folder, so a fresh one is opened */
  async setWorkingDir(dir) {
    if (this.busy) throw new Error('The agent is busy — stop it first.');
    const resolved = workdir.resolveDir(dir); // throws if not a directory
    if (resolved === this.config.WORKING_DIR) return resolved;
    if (this.conversation.primed || this._chatTask) await this.newChat();
    this.config.WORKING_DIR = resolved;
    workdir.remember(resolved);
    this.publishStatus();
    logger.success(`Working folder: ${resolved}`);
    return resolved;
  }

  /** Saved chats, newest first */
  getHistory() {
    return loadHistory();
  }

  /** Reopen the chat by stable id (or legacy numeric index). True if local history goes into a new chat. */
  async resume(ref, bundle) {
    const history = loadHistory();
    const h = ref && typeof ref === 'object' ? ref : typeof ref === 'string' ? history.find(item => item.id === ref) : history[ref];
    if (!h) throw new Error('No such chat.');
    // A saved URL opens only in the account that owns it
    const ours = !h.profile || h.profile === this.profileName;
    let url = this.browser instanceof ApiBrowser || !ours ? null : h.url;
    let dead = !ours; // the saved URL must not be opened again
    let carried = url ? '' : buildHistory(bundle, this._historyBudget());
    if (!url && !carried) {
      throw new Error(!ours && h.url
        ? `This chat belongs to profile "${h.profile}" and has no local history: activate that profile to reopen it.`
        : 'This chat has no saved URL or local conversation to continue.');
    }
    if (url) {
      await this.browser._navigate(h.url);
      if (this.browser.page.url() !== h.url) {
        carried = buildHistory(bundle, this._historyBudget());
        if (!carried) throw new Error('Could not reopen the saved DeepSeek chat.');
        logger.warn('Could not reopen the saved DeepSeek chat: continuing in a new one with the local history.');
        url = null;
        dead = true;
      }
    }
    if (!url) await this.browser.newChat();
    this.conversation = new ConversationManager(this.config);
    this._resumeContext = this._history = carried || null;
    this.chatId = h.id || `chat-${Date.now().toString(36)}-${++chatCounter}`;
    this._taskId = null;
    this.conversation.primed    = !!url;
    this.conversation.baseChars = url ? h.chars || 0 : 0;
    this._chatTask = h.title;
    this._inbox.length = 0;
    if (h.dir && fs.existsSync(h.dir) && fs.statSync(h.dir).isDirectory()) {
      this.config.WORKING_DIR = h.dir;
      workdir.remember(h.dir);
    } else if (h.dir) {
      logger.warn(`Working folder of this chat no longer exists (${h.dir}) — keeping ${this.config.WORKING_DIR}`);
    }
    this.publishStatus();
    if (dead && h.url) {
      // Another account's chat or a gone one: forget the URL, so that no later resume opens it
      const list = loadHistory();
      const kept = list.filter(item => item.id !== this.chatId && item.url !== h.url);
      if (kept.length !== list.length) writeHistory(kept);
      emit('chat', { id: this.chatId, agentId: this.id, title: h.title, profile: this.profileName, url: null });
    }
    this._setState('idle');
    logger.success(`Resumed: ${h.title}`);
    this._showContext();
    return !!carried;
  }

  /** Push the slow-changing status fields (profile, headless, subagents, dir) to the panel */
  publishStatus() {
    if (this.profileName === profiles.activeName()) this._subagentPool?._syncLimits();
    this._pub({ profile: this.profileName, headless: this.config.HEADLESS, subagents: this.config.SUBAGENTS_ENABLED, workingDir: this.config.WORKING_DIR, recentDirs: workdir.recent(), browserRunning: !!this.browser.context, browserReady: this.ready && !!this.browser.context, browserStarting: this.starting, profileBrowsers: this._browsers && this.browserStates(), profileStarting: [...this._openingProfiles.keys()] });
  }

  /** Status bar belongs to the main agent only */
  _pub(patch) {
    if (!this.options.subagentInfo) setStatus(patch);
  }

  _setState(status, task) {
    emit('agent', {
      id: this.id, parentId: this.options.parentId || null, status,
      label: this.label,
      profile: this.profileName, chatId: this.chatId, taskId: this._taskId,
      ...(task && { task: task.slice(0, 200) }),
    });
    if (this._taskId) emit('task', { id: this._taskId, agentId: this.id, agentLabel: this.label, profile: this.profileName, role: this.role, projectTaskId: this.options.projectTaskId || null, chatId: this.chatId, status });
    if (this._taskId || this._chatTask) {
      const chatStatus = status === 'idle' ? 'idle' : ['done', 'error', 'stopped'].includes(status) ? status : 'running';
      emit('chat', { id: this.chatId, agentId: this.id, profile: this.profileName, status: chatStatus });
    }
    this._pub({ chatId: this.chatId });
  }

  async _runLoop(task) {
    const maxIter   = this.config.MAX_ITERATIONS;
    let formatRetries = 0; // "looks like a tool call" re-asks in a row — capped so a final answer can't loop
    let incompleteRetries = 0; // mid-stream re-reads in a row — capped so a truly broken read can't loop
    let expectNew = true;      // false after an incomplete read: re-read the same message, don't wait for a new one
    let limitRetries = 0;      // transient failovers in a row

    // ── 1. Build and send first message (or follow-up in an existing chat) ─
    logger.header(`Task: ${task.slice(0, 80)}${task.length > 80 ? '…' : ''}`);

    const initialTask = this._resumeContext ? [
      'LOCAL HISTORY OF THIS CHAT:',
      'This is the local record of this chat; failed calls are left out. Do not redo finished steps, and check the current state before changing files.',
      '',
      this._resumeContext,
      '',
      'NEW USER MESSAGE:',
      task,
    ].join('\n') : task;
    const wasPrimed = this.conversation.primed;
    const firstMsg = wasPrimed
      ? this.conversation.buildFollowUpMessage(task)
      : this.conversation.buildFirstMessage(initialTask, this._getWorkingDirListing(), this.options.subagentInfo);
    this._chatTask = this._chatTask || task; // first task of this chat: history title + rollover context

    if (this.config.DEBUG) {
      logger.dim('--- First message (truncated) ---');
      logger.dim(firstMsg.slice(0, 600) + '...');
    }

    logger.info('Sending task to DeepSeek...');
    this._unanswered = !wasPrimed; // until a reply arrives, the chat may not hold the system prompt
    await this._send(firstMsg);

    // ── 2. Agent loop ──────────────────────────────────────────────────────
    for (let iter = 1; iter <= maxIter; iter++) {
      if (this._abort) return this._stopped();
      this._pub({ step: `${iter}/${maxIter}` });
      this._showContext(`${iter}/${maxIter}`);

      // Wait for response from DeepSeek
      let rawResponse;
      try {
        rawResponse = await this.browser.waitForResponse(expectNew, { signal: this._ctrl.signal });
      } catch (err) {
        // Subagents are failed over by the pool; the main agent moves to a fresh chat itself.
        // A web-chat rate limit stops the task.
        if (err.webLimit || !['RATE_LIMIT', 'RESPONSE_TIMEOUT', 'SERVICE_UNAVAILABLE', 'MESSAGE_TOO_LONG'].includes(err.code) || this.options.subagentInfo || this._unsafeToolAttempted || ++limitRetries > this.config.SUBAGENT_RETRIES) throw err;
        await this._recoverFromLimit(err, limitRetries, task);
        expectNew = true;
        iter--; // a failed wait did not complete an agent step
        continue;
      }
      limitRetries = 0;
      expectNew = true;
      this._unanswered = false;
      this._resumeContext = null;
      this._saveHistory();
      if (this._abort) return this._stopped();

      if (!rawResponse || rawResponse.trim().length === 0) {
        logger.warn('Empty response received — retrying...');
        await this._send('Please continue. If you are waiting for input, proceed with your best judgement.');
        continue;
      }

      if (this.config.DEBUG) {
        logger.dim(`--- Raw response (${rawResponse.length} chars) ---`);
        logger.dim(rawResponse.slice(0, 400));
      }

      // Record the AI response in conversation history
      this.conversation.addAssistantMessage(rawResponse);
      this.conversation.noteUsage(this.browser.usage?.total_tokens);
      logger.rawResponse(rawResponse);
      if (this._pendingCleanupChatId) {
        emit('chat_cleanup', { id: this._pendingCleanupChatId, to: this.chatId, projectDir: this.config.WORKING_DIR });
        this._pendingCleanupChatId = null;
      }

      // Parse the response
      // Native calls come ready-made; the text protocol stays as the fallback.
      let parsed = this.browser.toolCalls?.length ? { type: 'tool_call', calls: this.browser.toolCalls } : parseResponse(rawResponse);

      // ── Case 1: Tool call ──────────────────────────────────────────────
      if (parsed.type === 'tool_call') {
        formatRetries = 0;
        incompleteRetries = 0;
        const note = extractCommentary(rawResponse);
        if (note) logger.thought(note);
        const results = await this._runCalls(parsed.calls);
        if (!results) return this._stopped();
        await this._send(this.conversation.addToolResults(results), results);
        continue;
      }

      // ── Case 1b: Read mid-stream — re-read the finished message ─────────
      //  The page was scraped before DeepSeek finished; the model's output is
      //  fine. Drop the partial message and re-read instead of scolding it.
      if (parsed.type === 'incomplete') {
        if (++incompleteRetries <= 3) {
          logger.warn('Response read mid-stream — re-reading...');
          this.conversation.popLastMessage();
          expectNew = false;
          continue;
        }
        // Give up re-reading: treat as a real parse error below.
        parsed = { type: 'error', message: 'tool_call appeared truncated after repeated re-reads', raw: parsed.raw };
      }

      // ── Case 2: Parse error ────────────────────────────────────────────
      if (parsed.type === 'error') {
        logger.warn(`Parse error: ${parsed.message}`);
        const recovery = this.conversation.addToolResult(
          'SYSTEM',
          `Parse error: ${parsed.message}\n\nPlease try again with valid JSON in your tool call.`,
          true
        );
        await this._send(recovery);
        continue;
      }

      // ── Case 3: Final response ─────────────────────────────────────────
      if (parsed.type === 'final') {
        // Safety net: if the "final" response text contains a tool_call block
        // that our parser missed (e.g. garbled by DOM), send a correction prompt.
        if (looksLikeToolCall(parsed.content) && formatRetries++ < 2 && iter <= maxIter - 2) {
          logger.warn('Response looks like a tool call but was not parsed — asking AI to retry format...');
          const retry = this.conversation.addToolResult(
            'SYSTEM',
            'Your response appeared to contain a tool call but it could not be parsed. ' +
            'Please respond with ONLY ```tool_call code blocks and nothing else — no prose around them.',
            true
          );
          await this._send(retry);
          continue;
        }

        logger.finalOutput(parsed.content);

        // Optionally save conversation log
        if (this.options.saveLog) {
          await this._saveConversationLog(task, parsed.content);
        }

        return parsed.content;
      }
    }

    // ── Hit max iterations ─────────────────────────────────────────────────
    const warn = `Reached maximum iterations (${maxIter}). Press Continue to keep going.`;
    this._hitIterationLimit = true;
    logger.warn(warn);
    return warn;
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  /** Run the calls of one reply in order → their results, or null if the user stopped. */
  async _runCalls(calls) {
    // chars: a quarter of the context, and well within one message
    const budget = Math.min(contextLimit(this.config) * 0.75, this._messageLimit() * 0.4);
    const results = [];
    let failed = false, size = 0;
    for (const { name, args } of calls) {
      if (this._abort) return null;
      logger.toolCall(name, args);
      if (!Object.keys(args || {}).length) logger.dim(`Empty args for ${name}`);

      const retrySafe = RETRY_SAFE_TOOLS.has(name) || TOOLS[name]?.retrySafe === true;
      let result;
      let isError = false;
      try {
        if (size > budget) throw new Error('Not run: the results above already fill this message. Send this call again.');
        if (failed && !retrySafe) throw new Error('Not run: an earlier call in this response failed.');
        // A mutating tool may change state before throwing. Mark the attempt up
        // front so automatic failover never blindly repeats a possible side effect.
        if (!retrySafe) this._unsafeToolAttempted = true;
        this._ctrl.signal.throwIfAborted();
        result = await executeTool(name, args, {
          signal: this._ctrl.signal,
          isSubagent: !!this.options.subagentInfo,
          agentId: this.id,
          chatId: this.chatId,
          taskId: this._taskId,
          role: this.role,
          projectTaskId: this.options.projectTaskId,
          askUser: (question, options) => desktop.askUser(this.id, question, options, this._ctrl.signal),
        });
        logger.toolResult(result);
      } catch (err) {
        result  = err.message.startsWith('Not run:') ? err.message : `Error: ${err.message}`;
        isError = failed = true;
        logger.toolResult(result, true);
      }
      results.push({ name, result, isError });
      size += String(result).length;
    }
    return this._abort ? null : results;
  }

  /** Ask the running task to stop (also aborts the in-page wait + generation). */
  stop() {
    if (!this._running || this._abort) return;
    this._abort = true;
    this.browser.abort = true;
    this._ctrl?.abort();
    logger.warn('Stopping…');
  }

  _stopped() {
    logger.warn('Stopped by user. Send a new message, or press Continue to resume.');
    return 'Stopped by user.';
  }

  /** Send a message; if the chat is >= CONTEXT_ROLLOVER of the limit, hand off to a fresh chat first. */
  async _send(msg, results) {
    this._ctrl.signal.throwIfAborted();
    let note = ''; // native tool results travel apart from the text, so the user's words need their own copy
    if (this._inbox.length) {
      const notes = this._inbox.splice(0).join('\n');
      note = 'MESSAGE FROM THE USER (sent while you were working — take it into account now):\n' + notes;
      msg += '\n\n' + note;
      this.conversation.baseChars += notes.length;
      logger.info('Your message was delivered.');
    }
    const projected = this.conversation.estimatedTokens; // msg is already in the history
    if (projected / contextLimit(this.config) >= this.config.CONTEXT_ROLLOVER) {
      return this._rollover(msg, results);
    }
    this._ctrl.signal.throwIfAborted();
    return this.browser.sendMessage(msg, { signal: this._ctrl.signal, results, note });
  }

  /** Ask DeepSeek for a handoff summary, then continue in a new chat with system prompt + summary. */
  async _rollover(pendingMsg, results) {
    this._ctrl.signal.throwIfAborted();
    logger.warn(`Context ≥ ${Math.round(this.config.CONTEXT_ROLLOVER * 100)}% — summarizing and moving to a new chat...`);
    let summary;
    try {
      const ask = 'CONTEXT HANDOFF. Do NOT call any tools. Write a compact plain-text summary of this whole conversation ' +
        'so a fresh chat can continue seamlessly: 1) the user\'s goal, 2) what is done (files created/changed, ' +
        'commands run, results), 3) current state and known problems/errors, 4) exact remaining steps, ' +
        '5) important paths, names and decisions.';
      // Open native calls need an answer, but the real results would not fit the nearly full context.
      const standIns = results?.map(r => ({ result: r.isError
        ? 'Failed. The error is delivered to the next chat.' : 'Finished. The result is delivered to the next chat.' }));
      await this.browser.sendMessage(ask, { signal: this._ctrl.signal, results: standIns, note: ask });
      summary = await this.browser.waitForResponse(true, { signal: this._ctrl.signal });
      this._ctrl.signal.throwIfAborted();
      if (!summary || summary.trim().length < 50) throw new Error('empty summary');
      logger.rawResponse(summary);
    } catch (err) {
      this._ctrl.signal.throwIfAborted();
      if (err.webLimit || !['RATE_LIMIT', 'RESPONSE_TIMEOUT', 'MESSAGE_TOO_LONG'].includes(err.code) && err.message !== 'empty summary') throw err;
      logger.warn(`DeepSeek summary unavailable (${err.message}) — using local progress in a fresh chat.`);
      summary = this.localSummary((this._chatTask || '').replace(/^↪ /, ''));
    }

    return this._newChatWith('SUMMARY OF THE PREVIOUS CHAT (it ran out of context — continue from here, do not redo finished work):\n' + summary, pendingMsg, 'continuation');
  }

  /** Deterministic progress summary of this chat (no browser needed) */
  localSummary(original) {
    const summary = this.conversation.buildLocalSummary(original);
    return this._history ? clipMiddle(`${this._history}\n\n${summary}`, this._historyBudget()) : summary;
  }

  /** Longest message the browser accepts; unlimited for the API */
  _messageLimit() { return this.browser?.messageLimit ?? Infinity; }

  /** Length of a first message without its task: system prompt, extra instructions, directory listing */
  _overhead() {
    return new ConversationManager(this.config).buildFirstMessage('', this._getWorkingDirListing(), this.options.subagentInfo).length;
  }

  /** Chars of history a new chat may start with: half of the context (~3 chars/token), within one message */
  _historyBudget() {
    const budget = contextLimit(this.config) * 1.5;
    const limit = this._messageLimit();
    if (limit === Infinity) return budget;
    return Math.max(2000, Math.min(budget, limit - this._overhead() - 4000));
  }

  /** The chat failed (API rate limit, timeout, …): back off, then continue in a fresh chat with a local progress summary */
  async _recoverFromLimit(err, attempt, currentTask) {
    const wait = this.config.SUBAGENT_RETRY_DELAY * 2 ** (attempt - 1);
    logger.warn(`${err.message} — retrying in a new chat in ${Math.round(wait / 1000)}s (attempt ${attempt}/${this.config.SUBAGENT_RETRIES})`);
    this._setState('failover');
    await sleep(wait, undefined, { signal: this._ctrl.signal });
    const original = (this._chatTask || '').replace(/^↪ /, '');
    const progress = `PROGRESS SO FAR (previous attempt failed: ${err.message}):\n` + this.localSummary(original);
    await this._newChatWith(progress, currentTask === original ? null : currentTask, 'failover');
  }

  /** Open a new chat and send system prompt + original task + `progress` (+ the pending message, if any) */
  async _newChatWith(progress, pendingMsg, linkKind = 'continuation') {
    this._ctrl.signal.throwIfAborted();
    await this.browser.newChat();
    this._ctrl.signal.throwIfAborted();
    const previousChatId = this.chatId;
    const previousTaskId = this._taskId;
    const original    = (this._chatTask || '').replace(/^↪ /, '');
    const limit = this._messageLimit();
    const fitted = limit === Infinity ? progress
      : clipMiddle(progress, Math.max(2000, limit - this._overhead() - original.length - (pendingMsg?.length || 0) - 200)); // 200: labels
    const task = [
      'ORIGINAL TASK: ' + (original || '(see summary)'),
      '',
      fitted,
      '',
      pendingMsg ? 'LATEST MESSAGE TO RESPOND TO:\n' + pendingMsg : 'Continue from here, do not redo finished steps.',
    ].join('\n');
    const nextConversation = new ConversationManager(this.config);
    const first = nextConversation.buildFirstMessage(task, this._getWorkingDirListing(), this.options.subagentInfo);
    const sent = await this.browser.sendMessage(first, { signal: this._ctrl.signal });
    if (previousTaskId) emit('task', { id: previousTaskId, agentId: this.id, chatId: previousChatId, status: 'done' });
    emit('chat', { id: previousChatId, agentId: this.id, profile: this.profileName, status: 'done' });
    this.chatId = `chat-${Date.now().toString(36)}-${++chatCounter}`;
    this._taskId = `task-${Date.now().toString(36)}-${++taskCounter}`;
    this.conversation = nextConversation;
    this._history = clipMiddle(progress, this._historyBudget());
    this._unanswered = true;
    this._resumeContext = clipMiddle(task, this._historyBudget()); // repeated if this chat never answers
    this._chatTask = '↪ ' + original; // history marks the continuation chat
    emit('chat', { id: this.chatId, agentId: this.id, title: this._chatTask, profile: this.profileName, status: 'running' });
    emit('task', { id: this._taskId, chatId: this.chatId, agentId: this.id, agentLabel: this.label, profile: this.profileName, role: this.role, projectTaskId: this.options.projectTaskId || null, title: this._chatTask, status: 'running' });
    if (previousTaskId) emit('link', { from: previousTaskId, to: this._taskId, kind: linkKind });
    this._setState('running');
    logger.success('New chat started with summary.');
    if (linkKind === 'continuation') this._pendingCleanupChatId = previousChatId;
    return sent;
  }

  _showContext(step) {
    const used  = this.conversation.estimatedTokens;
    const limit = contextLimit(this.config);
    const pct   = Math.round(used / limit * 100);
    this._pub({ ctx: `${pct}% (${Math.round(used / 1000)}k/${Math.round(limit / 1000)}k)` });
    if (this._taskId || this._chatTask) emit('chat', { id: this.chatId, agentId: this.id, profile: this.profileName, ctx: `${pct}%`, ...(step && { step }), headless: this.config.HEADLESS, subagents: this.config.SUBAGENTS_ENABLED });
    if (pct >= 80) logger.warn(`Context ≈ ${pct}% of the limit — consider a new chat`);
  }

  /** Upsert this chat (keyed by DeepSeek chat URL) into history.json */
  _saveHistory() {
    if (this.options.subagentInfo) return; // throwaway subagent chats would push real ones out of /history
    try {
      const url = this.browser.page.url();
      if (!/\/a\/chat\/s\//.test(url)) return; // chat not created yet
      const list  = loadHistory();
      const entry = list.find(h => h.url === url) || { url, title: (this._chatTask || '').slice(0, 60) };
      entry.id      = this.chatId;
      entry.profile = this.profileName;
      entry.dir   ||= this.config.WORKING_DIR;
      entry.chars   = this.conversation.chars;
      entry.updated = new Date().toISOString();
      // by id too: a chat moved to another account must not keep its old URL
      writeHistory([entry, ...list.filter(h => h !== entry && h.id !== entry.id)].slice(0, 50));
      emit('chat', { id: this.chatId, agentId: this.id, title: entry.title, profile: this.profileName, status: 'running', url, dir: entry.dir, chars: entry.chars, updated: entry.updated });
    } catch {}
  }

  _getWorkingDirListing() {
    const root = this.config.WORKING_DIR;
    const list = walk(root, { hidden: true, maxDepth: 3, limit: 80 })
      .map(p => './' + path.relative(root, p) + (p.endsWith(path.sep) ? '/' : ''));
    return list.join('\n') || '(empty directory)';
  }

  async _saveConversationLog(task, finalResponse) {
    try {
      const logsDir = path.join(os.homedir(), '.deepseek-agent', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      const ts       = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const logFile  = path.join(logsDir, `session-${ts}.txt`);
      const content  = [
        `DeepSeek Agent — Session Log`,
        `Date: ${new Date().toISOString()}`,
        `Task: ${task}`,
        `Working Dir: ${this.config.WORKING_DIR}`,
        '═'.repeat(60),
        this.conversation.exportLog(),
        '',
        '═'.repeat(60),
        'FINAL RESPONSE:',
        finalResponse,
      ].join('\n');

      fs.writeFileSync(logFile, content, { encoding: 'utf8', mode: 0o600 });
      logger.dim(`Conversation saved: ${logFile}`);
    } catch (err) {
      logger.warn(`Could not save log: ${err.message}`);
    }
  }
}

module.exports = DeepSeekAgent;
