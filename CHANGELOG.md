# Changelog

All notable changes to this project will be documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).
This project uses [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Added
- DeepSeek API support: with `api.deepseek.com` the agent uses native tool calls and, while `CONTEXT_LIMIT` is at its default, a 1,048,576-token context; Settings suggests the address when API mode is turned on without a stored key
- "+" next to a project in the sidebar starts a new chat in it
- `MAX_MESSAGE_CHARS` (default 40000): longest message typed into the DeepSeek web chat; the middle of a longer one is saved to `~/.deepseek-agent/outbox/` for `read_file`
- Several tool calls in one reply, as ```` ```tool_call ```` blocks, a JSON array or DeepSeek's DSML: they run in order and return one combined result message; after a failure, later calls that could change something are skipped
- **Продолжить этот чат** sends the local history and continues an unfinished chat at once when it moves to a new DeepSeek chat; a finished chat only opens
- The open chat continues in another profile with the history of its successful actions, under the same chat id and timeline; on a paused active profile any message moves it, and older chats continue in the active profile
- Light and dark themes (system, light or dark in Settings) and bundled Golos Text and JetBrains Mono fonts
- Panel agent names («Главный агент», «Субагент N: task») with a filter by agent in the chat header
- A work rail that groups the agent's consecutive steps in the chat; each step keeps the prompt and full response behind it
- A graph legend popover
- Browser / API mode selector in the chat, and a model picker that lists the platform's models or accepts a typed ID; changing the model keeps the chat
- Linux desktop panel with local-file UI, in-process commands and a private Unix socket for reopening the running app; existing browser sessions and project paths remain in place
- Multi-account subagent orchestration: tasks can target named profiles or rotate automatically across available accounts, with a separate Chromium session, proxy, prompt and rate-limit history per profile
- The Graph panel now keeps chat, task and execution lineage, including profile assignment and spawn, failover and result links

### Changed
- Browser mode puts less load on DeepSeek: by default 6 messages per minute (1 per second) and 4 retries on "server busy", with a pause from 5 s that doubles up to 60 s; a Continue click counts against the message limit. Values saved in a config file or profile override these defaults; API mode keeps 2 per second and 120 per minute by default
- A web-chat rate limit stops the task: no new chat, no retry and no move to another profile. API 429 errors are still retried with backoff
- API replies are streamed, so `RESPONSE_TIMEOUT` counts time without new text; it still limits the whole reply on a platform that does not stream
- Changing the API address starts a new chat; changing the model or key keeps it
- In API mode the context size is measured from the token usage the provider reports, when it reports it
- `CONTEXT_LIMIT` defaults to 256000 instead of 128000 (an estimate, not confirmed for the DeepSeek web chat; lower it in Settings if needed)
- `read_file` returns up to 100,000 characters at once, at most a quarter of the context
- Redesigned the panel: icon rail, projects shown by default, lists first on Tasks and Profiles with creation in dialogs, Russian labels in Settings, and calmer graph nodes with links described in words
- Long chats open faster (800 messages in about 0.15-0.25 s instead of 0.4-0.55 s, headless Chromium on the development machine)
- The minimum Playwright version is 1.50.0, the first to ship Chromium 133
- Removed the HTTP panel, `--port` and `--browser`; the AppImage opens the desktop window directly
- Managed session and project directories use private permissions; MCP environment values are masked in panel settings
- Subagent retries are limited to transient failures and stop after potentially mutating tool calls, preventing accidental duplicate side effects
- Profile and proxy settings are isolated per runtime; proxy credentials are masked in panel API responses

### Fixed
- A long API reply is no longer cut off by the timeout while it is still arriving
- An empty API balance (HTTP 402) and a reply that hit the output limit are reported as such
- DeepSeek's "Content is too long" notice is recognised: the agent resends a shorter message instead of waiting for the timeout and asking an empty chat to continue; history, tool results and `read_file` chunks are sized to fit one message
- A first message that never got a reply is sent again with the system prompt and history
- A saved chat whose DeepSeek URL no longer opens continues from the local history in a new chat
- Old login prompts are no longer stored or replayed in the chat log
- Another profile can be activated while the active one waits for a login, and cancelling a profile start no longer activates that profile
- Only the last 12,000 characters of a chat's local history were carried into a new DeepSeek chat; it now gets up to half of the context
- New messages were counted twice towards the context limit
- Malformed DSML tool calls no longer lose their arguments: a tag missing `parameter name="` is read, and invalid or ambiguous `args` JSON is returned to the model as a parse error instead of being run or guessed
- Open menus, unsaved drafts and the focused graph node survive live updates
- The API model picker hides non-chat models, and HTTP errors from the API provider now include its reason
- Saving an API key without a model no longer fails with "Browser restart failed: Set the API model and key in Settings."
- The API provider cannot be enabled without a key, and a rejected key (HTTP 401/403) is reported as such
- Panel submissions are protected from double-send and IME Enter races; unsaved settings survive same-profile refreshes and cannot be written to the wrong profile
- Cancelling a profile while its browser context is opening now closes the eventual context without leaking a process

## [1.4.0] — 2026-12-20

### Added
- Working folder is chosen per chat (`GET /api/dirs`, `POST /api/workdir`); chats remember their folder, the last folder is reused at start, recent folders are published in the status (`src/workdir.js`, `~/.deepseek-agent/state.json`)
- Single instance: a second launch opens the running instance's window (and applies `--dir`) instead of failing on the locked browser session (`~/.deepseek-agent/panel.lock`, `POST /api/instance/open`)
- The panel opens in its own app-mode Chromium window (`--app`, profile in `~/.deepseek-agent/panel-window`); closing it quits the app. Falls back to the system browser if Chromium is missing; `--browser` forces the system browser
- Linux AppImage: `npm run build:appimage` -> `dist/DeepSeek_Agent-<version>-x86_64.AppImage` (bundles Node; Chromium is downloaded on first launch)
- Folder picker UI: a chip with the working folder in the composer opens a dialog with the folder tree, recent folders and a hidden-folders toggle
- History shows each chat's working folder

### Changed
- `WORKING_DIR` is no longer a profile/panel setting; old stored values are ignored
- The empty chat shows only the heading; the description and example tasks are gone

### Removed
- The working-directory item of the status bar (the folder is shown in the composer chip)

## [1.3.0] — 2026-12-20

### Added
- **Local web panel** (`src/server.js`, `src/web/`): Chat, Graph, Settings and Profiles tabs; runs on `127.0.0.1` (`PANEL_PORT`, default 7788), opened automatically on Linux, Windows and macOS. Protected by a per-start token and `Host` header checks
- Chat with agent selector, collapsible tool calls, `ask_user` cards, per-agent todo list, Stop / Continue / New chat, and History with resume
- Interaction graph of agents (main, subagents, failover chains) with live status
- Profiles (`~/.deepseek-agent/profiles.json`): each has its own browser session and settings overrides; one active at a time, switched manually
- `PROXY` setting for the browser, `EXTRA_INSTRUCTIONS` appended to the system prompt, `PANEL_PORT`
- Fault tolerance: rate-limit banner detection; a failed subagent (or the main agent after a rate limit) restarts in a fresh chat on the same account with a local progress summary and the system prompt. `SUBAGENT_RETRIES` (default 2), `SUBAGENT_RETRY_DELAY` (default 30000 ms, doubles each attempt)
- New tools: `ask_user`, `todo_write`, `multi_edit`, `move_file`, `copy_file`, `make_directory`, `git_status`, `git_diff`, `git_log`, `http_request`

### Changed
- Login now completes with the "I'm logged in" button in the panel instead of pressing Enter in the terminal
- System prompt and subagent-mode prompt reviewed: panel instead of terminal, live subagent limits, how to write subtask briefs, planning guidance with `todo_write`
- Settings are layered: defaults, global config, project config, active profile
- Subagent output is shown per agent in the panel instead of `[sub i/n]` terminal tags

### Removed
- The terminal UI (`src/ui.js`, input box, slash commands) and ANSI terminal output
- CLI flags `--interactive`, `--headless`, `--debug`, `--subagents`, `--save-log`, `--calibrate`, `-t`/`--task`; only `--dir` and `--port` remain (calibration: `npm run calibrate`)

## [1.2.0] — 2026-11-06

### Added
- **Subagents**: DeepSeek can now run independent subtasks in parallel, each in its own browser tab under the same logged-in DeepSeek account, via a new `spawn_subagents` tool it calls on its own initiative — there's no human-driven "run these tasks" command, the main agent decides when a task is actually parallelizable
- Off by default (opt-in, same posture as MCP servers). Toggle at runtime with `/subagents on` / `/subagents off`, or start enabled with `-s` / `--subagents`; current state shown in the status footer and the startup banner
- `/subagents-max <n>` caps how many subagents can run at once (`MAX_SUBAGENTS`, default 4)
- All tabs of that one account — main included — share a single send-rate budget (`SUBAGENT_RATE`, default 2/sec · 120/min) so parallel subagents can't hammer the account
- Concurrent subagent output is tagged `[sub i/n]` in the terminal so interleaved logs from several tabs stay readable
- Explicit design decision: **no multi-account pooling/distribution**. Spreading requests across several DeepSeek accounts to multiply the per-account rate limit is rate-limit evasion, not a feature — it was considered and rejected during design, not left out by oversight
- "Cannot find the DeepSeek chat input box" now reports the page URL and saves a screenshot to `~/.deepseek-agent/logs/`
- Starting a second instance on the same `SESSION_DIR` fails fast with a clear message instead of opening a window in the running browser and failing with "context closed"

### Fixed
- A delayed or missing DeepSeek reply could replay the previous tool call. Replies are now matched against the assistant-message count captured before sending; timeouts reject missing or unfinished replies instead of executing stale text
- Esc / `/stop` cancels queued rate-limit waits and prevents tool feedback, rollover or another prompt from being sent after cancellation, including in subagents
- JSON repair preserves quoted file contents and escape sequences while repairing trailing commas and unquoted keys
- Sending to a `contenteditable` chat input failed with Playwright's "Too many arguments" error
- `--dir` now selects the project before loading its configuration; non-directory paths and missing `--dir` arguments fail clearly
- Partial `SUBAGENT_RATE` settings merge with global/default values; invalid limits fail clearly instead of hanging
- Malformed MCP messages such as `null` no longer crash the agent; closing a server rejects pending requests and clears their timers
- External text is stripped of terminal control sequences (including screen clearing and OSC clipboard commands) before logger formatting
- `browser_*` tools could treat a subagent's DeepSeek chat tab as an agent tab (switch into it after an action, or close it via `browser_tab close` / `browser_close`), breaking that subagent
- Esc / `/stop` now stops running subagents too, not only the main task
- Subagent chats no longer fill `/history`

### Tests
- Regression coverage for reply freshness, cancellation, JSON repair, configuration, MCP message validation and terminal output
- Local Chromium tests for textarea/contenteditable input and immediate identical replies; browser tests skip with a clear reason if Chromium is not installed

## [1.1.2] — 2026-10-15

### Fixed
- `write_file` (and any tool call) failed with `tool_call block had invalid JSON: Unterminated string` when the content contained triple backticks (README code blocks, code that builds markdown): the ```` ```tool_call ```` block was cut at the first ```` ``` ```` inside the JSON string. The parser now finds the end of the JSON object with a string-aware scan
- Mid-stream reads cut right after a ```` ``` ```` inside a string are detected as incomplete and re-read
- The "looks like an unparsed tool call" re-ask was disabled once the whole chat (all tasks) passed `MAX_ITERATIONS - 2` replies; it now uses the current run's step
- Ctrl+U in the multi-line input put the cursor on the wrong line
- Fallback input mode (no TTY / short terminal) leaked a `close` listener per prompt (`MaxListenersExceededWarning` after 10 prompts)
- stdin was not paused again after the login "press Enter" prompt
- `npm run calibrate` saved its screenshot to `/tmp` (wrong on Windows); now uses the OS temp dir

### Changed
- Parser: one JSON scanner shared by tool-call extraction, mid-stream detection and loose JSON search; the separate ```` ```json ```` strategy is folded into the loose search
- Removed unused code: `ConversationManager.getLatestUserMessage` / `turnCount`, `buildSystemPrompt` and `toParameters` exports, logger `separator` / `jsonPreview`, `walk` `files` option, a duplicate send-button selector
- Logger strips ANSI codes with `util.stripVTControlCharacters`

---

## [1.1.1] — 2026-10-15

### Fixed
- A large tool call read while DeepSeek was still streaming was reported to the model as invalid JSON. Such reads are now detected as incomplete and re-read (up to 3 times) instead of costing a turn

---

## [1.1.0] — 2026-10-14

### Added
- Browser tools for the agent, in its own tab of the DeepSeek Chromium: `browser_open`, `browser_snapshot`, `browser_read`, `browser_click`, `browser_type`, `browser_press`, `browser_wait`, `browser_eval`, `browser_tab`, `browser_close`. Actions return a snapshot with numbered elements (`ref`) to click / type into
- `browser_connect`: attach the browser tools to an external Chromium over CDP (e.g. an AdsPower profile)
- MCP client (stdio): servers from `mcpServers` in the config are started on launch and their tools exposed as `mcp__<server>__<tool>`
- Config: `WEB_TIMEOUT`, `mcpServers`, `MCP_START_TIMEOUT`, `MCP_CALL_TIMEOUT`
- System prompt sections on web/browser usage and MCP tools
- Missing required tool parameters are reported by name
- `run_command` `background: true` for dev servers / watchers: returns pid, log file and first output; background processes are stopped when the agent exits
- MCP servers start in parallel; optional per-server `"tools": [...]` allowlist
- Tests for file/shell tools, `read_url` and the MCP client

### Changed
- `src/tools.js` split into `src/tools/` (`index.js` registry, `fs`, `shell`, `net`, `browser`)
- `read_url` uses `fetch`, prefixes the HTTP status and final URL, and suggests `browser_open` for JS-rendered pages
- The "looks like an unparsed tool call" re-ask knows every tool name and is capped at 2 in a row
- `run_command` runs asynchronously: Esc / `/stop` kills the command (with its child processes), the UI stays responsive, output includes stderr
- `replace_in_file` requires `find` to match exactly once unless `all_occurrences: true` (default was replace-all) and errors on no match
- `read_file` always numbers lines and returns long files in whole-line chunks with the next `start_line` (was: first/last half of the file, middle cut)
- `find_files`, `search_in_files`, recursive `list_directory` and the start-up directory listing are pure Node — no shell `find` / `grep`, so patterns with quotes work and Windows is closer
- `search_in_files` matches the pattern as a regex or as plain text
- Browser actions (click/type/press/wait) return a shorter snapshot to save context
- Parser: one shared JSON → tool-call path for all strategies
- DeepSeek DOM selectors all live in `SEL` in `src/browser.js`; thinking-block stripping shared with the parser

### Removed
- Tools `append_to_file` (now `write_file` with `append: true`), `create_directory`, `move_file`, `copy_file`, `get_file_info` (one-liners via `run_command`)
- Parser strategy for XML tool calls with stripped angle brackets (the DOM never produces that text)

### Fixed
- `read_url` failed with `Invalid URL` when a server redirected with a relative `Location` header
- `replace_in_file` mangled replacements containing `$&` / `` $` `` / `$'` and over-reported the count with `all_occurrences: false`
- After `/resume`, a context rollover used the previous chat's task as "ORIGINAL TASK"

---

## [1.0.0] — 2026-10-07

First public release of `deepseek-browser-agent-pro`, a fork of
[Omar-Azam/deepseek-browser-agent](https://github.com/Omar-Azam/deepseek-browser-agent) (MIT).

### Inherited from the original project
- Browser automation via Playwright targeting chat.deepseek.com, no API key
- 15 built-in tools: file read/write/append/replace/delete/move/copy, directory listing/creation, shell commands, file search, grep, URL fetching, batch file writing
- Multi-strategy response parser (fenced blocks, JSON, XML, DOM-stripped XML, bare JSON, function calls)
- Interactive REPL, single-task mode, persistent login session
- `--calibrate`, `--debug`, `--headless`, `--save-log`, `--dir`, `dsa` alias
- Global (`~/.deepseek-agent/config.json`) and per-project (`deepseek-agent.config.json`) config

### Added
- Persistent bottom input box with slash-command menu, multi-line input, input history (`src/ui.js`)
- Slash commands: `/new_chat`, `/stop`, `/continue`, `/history`, `/resume <n>`, `/context`, `/headless on|off`, `/help`, `/exit`
- Esc stops the running task; messages typed while the agent works are delivered with the next step
- Chat history with `/history` and `/resume`
- Context tracking and automatic summarize-and-continue in a new chat at 90% of the limit (`CONTEXT_LIMIT`, `CONTEXT_ROLLOVER`)
- Auto-click Continue when DeepSeek shows "server temporarily unavailable" (`BUSY_MAX_RETRIES`, `BUSY_RETRY_DELAY`)
- DeepSeek native DSML tool-call format in the parser
- Markdown rendering in the terminal (headings, tables, code blocks, inline code)
- `--version` flag
- Unit tests for the response parser (`npm test`)
- `--headless` fails fast if login is required

### Changed
- Published on npm as `deepseek-browser-agent-pro`
- `MAX_ITERATIONS` default 40 → 300
- Loose parser strategies (JSON block, bare JSON, function call) only accept known tool names, so a final answer quoting e.g. a `package.json` is no longer treated as a tool call
- `postinstall` locates Playwright through Node resolution, so it works for global installs with hoisted dependencies
- Chromium is no longer started with `--no-sandbox`
- Debug screenshot goes to the OS temp dir instead of a hard-coded `/tmp`

### Fixed
- A failed task left the agent flagged as running, so Esc / Ctrl+C misbehaved afterwards
- Stale CLI help text (`npm run setup`, `node src/index.js`)

### Removed
- Unused parser helpers (`formatToolResult`, `isAskingQuestion`)

---

## Planned
- More tests (tools, agent loop)
- Windows compatibility (working-dir listing uses `find`)
- Better selector resilience for DeepSeek UI changes
- Support for additional AI frontends
- Plugin / custom tool system (MCP covers part of it)
- Subagents: give each subagent its own `browser_*` tab (today they share the main agent's)
