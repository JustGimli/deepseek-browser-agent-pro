<div align="center">

<a href="https://www.npmjs.com/package/deepseek-browser-agent-pro"><img src="https://img.shields.io/npm/v/deepseek-browser-agent-pro?style=for-the-badge&color=blue" alt="npm version"/></a>
<img src="https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen?style=for-the-badge" alt="Node.js"/>
<img src="https://img.shields.io/badge/license-MIT-green?style=for-the-badge" alt="License"/>
<img src="https://img.shields.io/badge/PRs-welcome-brightgreen?style=for-the-badge" alt="PRs Welcome"/>

# 🤖 DeepSeek Browser Agent Pro

**An autonomous AI coding agent that runs entirely for free — no API key required.**

It drives a real browser to talk to [DeepSeek](https://chat.deepseek.com), giving you a Claude Code / Cursor-style coding agent powered by DeepSeek's models at zero cost. The agent edits files, runs commands, browses the web in its own browser tab and can use any [MCP](https://modelcontextprotocol.io) server.

[Installation](#-installation) · [Desktop app](#-desktop-app-linux-appimage) · [Quick Start](#-quick-start) · [Usage](#-usage) · [Desktop panel](#-desktop-panel) · [Profiles](#-profiles) · [Fault tolerance](#-fault-tolerance) · [Configuration](#-configuration) · [Tools](#-available-tools) · [Subagents](#-subagents) · [MCP servers](#-mcp-servers) · [Contributing](#-contributing)

---

> ⚠️ **Early release.** The agent drives the DeepSeek web UI, which can change without notice. If it breaks, run `npm run calibrate` and open an issue.
>
> Based on [Omar-Azam/deepseek-browser-agent](https://github.com/Omar-Azam/deepseek-browser-agent) (MIT) — adds a local desktop panel (chat, agent graph, settings, profiles), chat history/resume, automatic context rollover, auto-retry on "server busy", browser tools, MCP servers and more. See the [changelog](./CHANGELOG.md).

</div>

---

## 🧠 How It Works

Most AI coding agents talk to a paid API. This one doesn't.

Instead, it uses **Playwright** to control a real Chromium browser, navigates to `chat.deepseek.com`, sends your task, waits for the response, and parses it to extract tool calls — all automatically. Your local files, shell, a browser tab and any MCP servers you configure are wired up as tools the AI can use, so it can read code, write files, run commands, browse JS-heavy sites and build complete projects step by step.

```
Desktop panel (local file)
     │
     ▼
 Agent Core          ← orchestrates the loop
     │
     ├──► Browser (Playwright)  ← talks to chat.deepseek.com
     │         │
     │    DeepSeek AI  ← thinks, decides what tool to use
     │         │
     └──► Tool Executor  ← files, shell, browser tab, subagents, MCP servers
              │
         Your Project / the web
```

---

## 📦 Installation

```bash
npm install -g deepseek-browser-agent-pro
```

> Chromium downloads automatically after install (~150 MB, one time only).
> If it was skipped (CI, offline): `npx playwright install chromium`.

**Requirements:** Linux, Node.js ≥ 18, a free [DeepSeek](https://chat.deepseek.com) account. The panel opens as a local Chromium desktop window. It does not start an HTTP server.

---

## 🐧 Desktop app (Linux AppImage)

Build a single-file app that bundles Node (needs `curl`, `npm`, `tar`, `xz`; downloads Node and appimagetool into `build/cache/`):

```bash
npm run build:appimage        # -> dist/DeepSeek_Agent-<version>-x86_64.AppImage
chmod +x dist/DeepSeek_Agent-*.AppImage
./dist/DeepSeek_Agent-*.AppImage [--dir <path>]
```

Chromium is not bundled: it is downloaded into `~/.cache/ms-playwright` on first launch before the desktop window opens.

To add it to the desktop menu:

```bash
mkdir -p ~/Applications ~/.local/share/applications ~/.local/share/icons/hicolor/scalable/apps
cp dist/DeepSeek_Agent-*.AppImage ~/Applications/DeepSeek_Agent.AppImage
cp packaging/deepseek-agent.svg ~/.local/share/icons/hicolor/scalable/apps/deepseek-agent.svg
cat > ~/.local/share/applications/deepseek-agent.desktop <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Agent
Exec=$HOME/Applications/DeepSeek_Agent.AppImage
Icon=deepseek-agent
Terminal=false
Categories=Development;
EOF
```

---

## 🚀 Quick Start

**1. Start the agent in your project folder:**
```bash
cd ~/my-project
dsa
```
This opens the desktop panel; the current directory becomes the start working folder.

**2. Log in (first run, once per profile):** a Chromium window opens on chat.deepseek.com. Log in to your DeepSeek account there, then click **«Я вошёл»** in the panel. The session is saved.

**3. Pick the working folder** with the folder chip above the input (optional, see [Desktop panel](#-desktop-panel)), then **give it a task** in the panel's Chat tab.

---

## 💻 Usage

```
dsa [--dir <path>]      (same as deepseek-agent)

  -d, --dir <path>     Start working folder (default: the last used folder, remembered between runs)
```

That is all the command line there is: tasks, debug, headless mode and subagents are controlled from the panel. DOM calibration remains `npm run calibrate`.

```bash
dsa --dir ~/projects/my-app
```

---

## 🖥️ Desktop panel

Everything the terminal UI used to do lives in the panel (vanilla JS, no CDN, no build step). The labels are in Russian. An icon rail switches between Чат (chat), Граф (graph), Задачи (tasks), Настройки (settings) and Профили (profiles) and shows the connection state; below 640 px it becomes a bottom bar.

- **Chat** — a column of projects and their saved chats sits next to the conversation; below 900 px it opens as a drawer from the header. Open an older chat to read its prompts, responses and tasks; **Продолжить этот чат** returns to its DeepSeek URL if the chat belongs to the active profile, and otherwise (another profile, or a saved chat that no longer opens) continues it in the active profile from the local history, at once if the chat is not finished (see [Profiles](#-profiles)); no login to the old profile is needed; if no URL was saved, **Продолжить по локальной истории** opens a fresh chat with that history. The chat menu archives, restores or deletes the local record; deleting it does not delete the DeepSeek chat. Send with Enter (Shift+Enter = new line); text sent while the agent works is delivered with its next step. **Продолжить** (Continue) appears only when the last run stopped (including at the step limit) or failed.
- **Agents** — the panel calls them «Главный агент» and «Субагент N: task». The header filter limits messages and the to-do list to one agent.
- **To-do list** — what the agent maintains with `todo_write`, per agent. It opens beside the chat on windows of 1280 px and wider and over it, from the header button, on narrower ones.
- **Status** — the header button shows the current state and step; its popover lists the profile, context usage, browser mode and subagents.
- **ask_user** — the agent's question appears in the chat as a card with option buttons or a free-text field.
- **Graph** — the chat, its tasks and their spawn, result and failover links, with status, agent and profile on each node. Selecting a node shows its details, last messages and **Открыть чат**. **Обозначения** explains shapes, colours and lines; drag to pan, scroll to zoom, **Вписать** to fit.
- **Tasks** — the project backlog with status filters; **Новая задача** opens a dialog (title, description, role, profile, dependencies).
- **Settings** — the settings below in Russian, saved into the active profile, plus the theme (system, light or dark), which is kept in the panel window and applies at once. Changing HEADLESS, PROXY or PROVIDER relaunches the browser and is refused while the agent is busy.
- **Profiles** — create (**Новый профиль** opens a dialog), edit, activate and delete profiles, see [Profiles](#-profiles).

One reply may contain several tool calls (```` ```tool_call ```` blocks, a JSON array or DeepSeek's DSML). They run in order and their results go back in one message; after a failure, later calls that could change something are skipped.

When the chat reaches 90% of the context limit (`CONTEXT_ROLLOVER`), the agent summarizes it and continues in a new chat automatically.

**App window.** The panel loads from a local file in its own Chromium app window (profile in `~/.deepseek-agent/panel-window`). Closing the window leaves the agent running; launch again to reopen it. The DeepSeek login browser has a separate persistent profile. See [Desktop app](#-desktop-app-linux-appimage) for the AppImage.

**Working folder.** The folder the file, shell and git tools operate in is chosen per chat with the chip above the input: it opens a picker with the folder tree, recent folders and a hidden-folders toggle (not in Settings or a profile; `WORKING_DIR` is no longer a setting). It cannot change while the agent is busy; switching it in a chat that already started opens a fresh chat, because the folder is announced in a chat's first message. A saved chat remembers its folder and restores it on resume. `--dir <path>` sets the start folder; otherwise the last used folder is reused (last and recent folders are remembered in `~/.deepseek-agent/state.json`). API: `GET /api/dirs?path=` lists subfolders, `POST /api/workdir {path}` switches.

**Single instance.** Launching the app again while it is running asks the running one through `~/.deepseek-agent/panel.sock` (mode 0600) to open its window and switch to `--dir` if given.

**Upgrade from the web panel.** Close the old version before starting this one. Profile sessions, cookies, project records, history and settings keep their existing paths under `~/.deepseek-agent/`; no data import is required. `--port` and `--browser` are no longer supported.

**Security.** The panel has no HTTP listener or browser URL. Its local document calls the Node process through a bridge restricted to that document. Cookies, project files and settings stay under `~/.deepseek-agent/`, outside the repository. DeepSeek and enabled network tools still make their requested network connections.

---

## 🔀 Browser or API mode

The agent works in one of two modes, switched with the `Браузер | API` selector under the chat input:

- **Browser** — automates the DeepSeek web chat in Chromium (the default).
- **API** — calls the DeepSeek API, or any other OpenAI-compatible Chat Completions platform, with your key.

To use the DeepSeek API:

1. Get a key at [platform.deepseek.com](https://platform.deepseek.com). Requests are paid by the owner of that account.
2. Switch the selector to `API`. Without a stored key this opens Settings, where the address `https://api.deepseek.com` is already suggested.
3. Paste the key and save; this also turns API mode on.
4. Pick one of the models the platform lists.

For another platform, enter its base URL (`API_BASE_URL`) and key (`API_KEY`) in Settings; the field suggests common addresses and accepts any other.

Native tool calls are used only with `api.deepseek.com`; other platforms use the same text protocol as the browser mode. Replies are requested as a stream (a platform that answers with plain JSON works too).

In API mode the `Модель: …` button next to the selector lists the models the platform returns from `GET /models`. You can also type a model ID that is not listed. A new model applies from the next request and keeps the chat context; changing the base URL, or switching between browser and API, starts a new chat. The key, base URL and model are stored per profile, so use profiles to keep several keys.

---

## 👤 Profiles

A profile is its own browser session (a separate DeepSeek login) plus its own settings overrides. Profiles live in `~/.deepseek-agent/profiles.json`; a `default` profile is created on first run, other sessions are stored in `~/.deepseek-agent/profiles/<name>/session`.

Effective settings = built-in defaults, then global `config.json`, then project config, then the profile's settings. Exactly one profile is the main profile and can be switched manually while the agent is idle. In Profiles, **Start** opens an additional profile browser without switching the main agent; **Close** closes it. Switching the main profile keeps other profile browsers open; closing the main agent tab closes all open profile browsers. When subagents are enabled, they use a separate tab in an already open profile browser or launch their own isolated browser, and send their results back to the main agent. Log in once per profile before assigning it. Deleting a profile keeps its session folder on disk; the active and `default` profiles cannot be deleted.

`PROXY` (for example `http://user:pass@host:port` or `socks5://host:port`) can be overridden per profile. Each concurrently running profile launches Chromium with its own proxy. Proxy credentials and MCP environment values are stored in the mode-0600 profile file and masked in the desktop panel. The proxy applies only to the DeepSeek browser; `read_url`, `http_request` and `run_command` connect directly and ignore it.

**Chats across profiles.** A DeepSeek chat opens only in the account that owns it. When you switch the main profile, or reopen an older chat while another profile is active, the chat continues in the active profile: a new DeepSeek chat receives the local history of what was said and of the tool calls that succeeded, under the same chat id and timeline. **Продолжить этот чат** sends it right away for an unfinished chat; for a finished one it goes with your next message. The history takes up to half of the context; when it is longer, old results are shortened and then the oldest entries dropped, keeping the first message. While the active profile is paused, any message to the main agent moves the open chat to an available profile. A chat that has only a saved URL and no local messages still reopens in its own profile.

---

## 🛡️ Fault tolerance

- **Rate-limit detection** — banners such as "too many requests", "rate limit", "reached the daily/usage limit", "try again later" are detected while waiting for a reply and raise a rate-limit error instead of a vague timeout. In browser mode this stops the task: no new chat, no retry and no move to another profile. Wait before you continue. An API 429 is retried with backoff as below.
- **Server busy** (browser mode) — before each Continue click or resend the agent pauses `BUSY_RETRY_DELAY`, doubling up to 60 s; after `BUSY_MAX_RETRIES` it stops.
- **Failover on the assigned profile** — on a transient failure (API rate limit, timeout, browser/page crash — not a user stop), the worker waits `SUBAGENT_RETRY_DELAY` (doubled each attempt), then restarts the same assigned profile in a fresh chat with a local summary. To prevent duplicate side effects, automatic retry is disabled as soon as the attempt has called a mutating or unknown tool. Up to `SUBAGENT_RETRIES` safe attempts; the graph shows the failover link.
- **Main agent** — on an API rate limit or response timeout it uses the same guarded backoff and continues in a new chat with a local progress summary and the system prompt, up to `SUBAGENT_RETRIES` safe attempts. A stopped response first gets one typed continuation in the same chat.

Failover stays on the task's assigned profile so a retry never silently changes identity, login or proxy.

---

## ⚙️ Configuration

### Global config — applies everywhere

Create `~/.deepseek-agent/config.json`:

```json
{
  "HEADLESS": true,
  "MAX_ITERATIONS": 50,
  "STABLE_DELAY": 3000,
  "DEBUG": false
}
```

### Per-project config — overrides global

Drop `deepseek-agent.config.json` in your project root:

```json
{
  "MAX_ITERATIONS": 60,
  "MAX_OUTPUT_LENGTH": 12000
}
```

`--dir <path>` selects that project's configuration before the agent starts. Without
`--dir`, the configuration is read from the current directory. The active profile's
settings override project settings, which override global settings and then built-in defaults.
Relative session paths are resolved from the selected project directory.

`SUBAGENT_RATE` merges `perSec` and `perMin` separately across defaults, global and
project settings. For example, `"SUBAGENT_RATE": { "perSec": 2 }` keeps the default
6-per-minute cap unless the global config sets another value. In API mode, while both
values are at their defaults (1/sec, 6/min), 2/sec and 120/min apply. Values saved in
a config file or profile override the defaults. Both limits must
be positive integers. Waiting for a send slot can be cancelled with Stop in the panel.
In the desktop panel, activate a profile and set **Промптов в минуту** in Settings
to change its `perMin` cap; `perSec` retains its configured value.

### All settings

| Setting | Default | Description |
|---|---|---|
| `DEEPSEEK_URL` | `https://chat.deepseek.com` | Chat page to automate |
| `PROVIDER` | `browser` | `browser` (DeepSeek web chat) or `api` (OpenAI-compatible Chat Completions; needs `API_KEY`) |
| `API_BASE_URL` | `https://api.openai.com/v1` | API root of the platform. The built-in default is OpenAI: if you configure API mode in `config.json`, set `https://api.deepseek.com` for DeepSeek. Changing it in API mode starts a new chat |
| `API_MODEL` | `""` | Model ID; can be picked in the chat |
| `API_KEY` | `""` | Bearer key, masked in the panel |
| `HEADLESS` | `false` | Hide the browser window |
| `MAX_ITERATIONS` | `300` | Max agent steps per task before stopping |
| `RESPONSE_TIMEOUT` | `180000` | Max ms without new response text (3 min); a stopped response gets one continuation. In API mode, a platform that does not stream gets this long for the whole reply |
| `STABLE_DELAY` | `2500` | Ms of silence that means DeepSeek is done |
| `SEND_DELAY` | `400` | Ms between typing and pressing Enter |
| `BUSY_MAX_RETRIES` | `4` | Continue clicks or resends on "server unavailable" before failing. A saved value overrides the default |
| `BUSY_RETRY_DELAY` | `5000` | Ms to wait before the first busy retry; doubles each retry, at most 60 s. A saved value overrides the default |
| `CONTEXT_LIMIT` | `256000` | Model context size (tokens, estimated). The default is not confirmed for the DeepSeek web chat; lower it in Settings if needed. With the DeepSeek API the default `256000` is treated as 1,048,576; any other value is used as is |
| `CONTEXT_ROLLOVER` | `0.9` | Fraction of the limit at which the chat is summarized and restarted |
| `MAX_MESSAGE_CHARS` | `40000` | Longest message typed into the DeepSeek web chat (minimum 25000; the real cap is unknown). The middle of a longer one is saved to `~/.deepseek-agent/outbox/` for `read_file`; on a "Content is too long" notice the agent resends a shorter one. Not used in API mode |
| `PROXY` | `""` | DeepSeek browser proxy (not used by `read_url` / `http_request` / `run_command`), `http://user:pass@host:port` or `socks5://…`; empty = direct |
| `EXTRA_INSTRUCTIONS` | `""` | Text appended to the system prompt of every new chat |
| `MAX_OUTPUT_LENGTH` | `8000` | Truncate long command outputs sent to AI; `read_file` allows at least twice this |
| `DEBUG` | `false` | Verbose log lines in the panel |
| `SESSION_DIR` | `~/.deepseek-agent/session` | Where browser cookies are saved |
| `WEB_TIMEOUT` | `30000` | Default timeout (ms) for `browser_*` actions |
| `mcpServers` | `{}` | MCP servers to start, see [MCP servers](#-mcp-servers) |
| `MCP_START_TIMEOUT` | `60000` | Max ms for an MCP server to start and list its tools |
| `MCP_CALL_TIMEOUT` | `120000` | Max ms for one MCP tool call |
| `SUBAGENTS_ENABLED` | `false` | Whether DeepSeek may call `spawn_subagents` (toggle in the panel) |
| `MAX_SUBAGENTS` | `4` | Max subagents at once |
| `SUBAGENT_RATE` | `{ perSec: 1, perMin: 6 }` | Send-rate budget per profile context; tabs of the active account share one budget. API mode uses `{ perSec: 2, perMin: 120 }` while this is at its default. A saved value overrides the default |
| `SUBAGENT_RETRIES` | `2` | Failover attempts per subagent (and for the main agent) after an API limit / timeout; a web-chat rate limit stops the task |
| `SUBAGENT_RETRY_DELAY` | `30000` | Ms before the first failover attempt; doubles each attempt |

---

## 🛠️ Available Tools

The agent can use these tools autonomously to complete your task:

| Tool | Description |
|---|---|
| `read_file` | Read a file with line numbers; returns up to 100,000 characters at once (at most a quarter of the context, more if `MAX_OUTPUT_LENGTH` requires; in browser mode at most half of `MAX_MESSAGE_CHARS`), longer files in whole-line chunks (`start_line`) |
| `write_file` | Create, overwrite or `append` to a file (auto-creates directories) |
| `write_files` | Write multiple files at once (batch scaffold) |
| `replace_in_file` | Edit a file: `find` must match exactly once (or `all_occurrences`), regex optional |
| `multi_edit` | Several `old_text` → `new_text` edits to one file, atomic (all must match exactly once, one write) |
| `move_file` / `copy_file` | Move or copy a file or directory (`overwrite?`) |
| `make_directory` | Create a directory (with parents) |
| `delete_file` | Permanently delete a file |
| `list_directory` | List directory contents, optionally recursive |
| `run_command` | Run a shell command (stdout+stderr); `background: true` for servers / watchers; Stop kills it |
| `find_files` | Find files by name glob (e.g. `*.ts`, `src/*.js`) |
| `search_in_files` | Search text inside files (like `grep -rn`, regex or plain text) |
| `read_url` | Fast plain-HTTP fetch of a URL (no JavaScript) |
| `http_request` | HTTP request with method, headers and body (JSON for objects); returns status, headers and truncated body |
| `git_status` / `git_diff` / `git_log` | Read-only git inspection in the working directory (`git_diff`: `path?`, `staged?`; `git_log`: `limit?`, `path?`) |
| `ask_user` | Ask the user a question (optional answer options) in the panel and wait for the answer |
| `todo_write` | Maintain the task todo list shown in the panel |
| `spawn_subagents` | Run 2+ independent subtasks across named profiles; accepts strings or `{task, profile}` objects and rotates automatically when profile is omitted (off by default) |

`stat` and anything else goes through `run_command`. File search is pure Node — no `find` / `grep` needed.

### 🌐 Browser tools

The agent launches a separate Chromium with a copy of the active DeepSeek profile login. Call `browser_launch` first: it starts the browser and returns the full list of browser commands and parameters. Tabs and login persist until `browser_close`. Every page action returns a **snapshot**: page text plus numbered interactive elements, so the model clicks and types by `ref` number instead of guessing CSS selectors.

| Tool | Description |
|---|---|
| `browser_launch` | Start the agent browser and list all browser commands and parameters |
| `browser_open` | Open a URL (or `back` / `forward`) and return the snapshot |
| `browser_snapshot` | Snapshot of the current page |
| `browser_read` | Full page / element text in chunks (`offset`) — for long docs |
| `browser_click` | Click by `ref`, CSS `selector` or visible `text` |
| `browser_type` | Type into an input (`submit` presses Enter, `clear: false` appends) |
| `browser_press` | Press a key (Enter, Escape, Tab, PageDown…) |
| `browser_wait` | Wait for a selector / text, or pause |
| `browser_eval` | Run JavaScript in the page, return JSON |
| `browser_tab` | `list` / `switch` / `new` / `close` agent tabs |
| `browser_connect` | Attach to an external Chromium over CDP (`ws://…` or `http://host:port`), e.g. an AdsPower profile |
| `browser_close` | Close the agent browser; detach from the external browser (it keeps running) |

---

## 🧩 Subagents

DeepSeek can split a task into independent pieces and run them in parallel. The main profile receives the orchestrator prompt; each worker receives a focused subagent prompt plus the settings and extra instructions of its assigned profile. The main agent may explicitly pass `{ "task": "...", "profile": "worker-a" }`, or pass a task string and let the pool rotate over inactive profiles.

Off by default. Turn it on with the subagents toggle in the panel (or `SUBAGENTS_ENABLED`); `MAX_SUBAGENTS` caps how many run at once. Transient failures are restarted automatically only when doing so cannot repeat a mutating tool, see [Fault tolerance](#-fault-tolerance).

Every inactive profile runs in its own persistent Chromium context with its own login, proxy and `SUBAGENT_RATE` limiter. A persistent profile is assigned at most once in one parallel batch. If there are more tasks than inactive profiles, the remaining tasks use extra tabs of the active profile and share its limiter, preserving the previous single-profile behavior.

The Graph tab keeps the lineage `chat -> task -> agent/profile`, plus spawn, result and failover connections.

---

## 🔌 MCP servers

Any stdio [MCP](https://modelcontextprotocol.io) server can be plugged in. Its tools show up for DeepSeek as `mcp__<server>__<tool>` (non-alphanumerics become `_`). Use the same `mcpServers` block as Claude Desktop / Cursor — in `deepseek-agent.config.json` or `~/.deepseek-agent/config.json` (both are merged per server):

```json
{
  "mcpServers": {
    "adspower-local-api": {
      "command": "npx",
      "args": ["-y", "local-api-mcp-typescript"],
      "env": { "PORT": "50325", "API_KEY": "your_api_key" }
    }
  }
}
```

Servers start in parallel before the first message, so their tools are listed in the system prompt. A server that fails to start only prints a warning. Only stdio servers (`command`) are supported. Add `"tools": ["name", …]` to a server entry to expose only those tools (keeps the prompt short).

Typical combo: start an AdsPower profile through its MCP tool, then `browser_connect` to the returned ws endpoint and drive that profile with the `browser_*` tools.

---

## 📂 Where Data is Stored

Everything lives in `~/.deepseek-agent/` in your home directory:

```
~/.deepseek-agent/
├── session/        ← Browser cookies of the default profile (kept across launches; site sessions may expire)
├── profiles/       ← Sessions of other profiles (<name>/session)
├── profiles.json   ← Profiles and the active one (mode 0600)
├── panel-window/   ← Chromium profile of the panel's app window
├── panel.sock      ← Running desktop instance (mode 0600)
├── state.json      ← Last and recent working folders
├── logs/           ← Session logs, background command output (bg-*.log), screenshots
├── history.json    ← Legacy DeepSeek chat URLs for resume
└── config.json     ← Your global settings (optional)
```

---

## 🔧 Troubleshooting

### Agent responds but creates no files
The browser DOM rendered the AI's response in a way the parser didn't catch. Turn on `DEBUG` in the Settings tab to see exactly what's being received.

### Agent stops responding / loops
DeepSeek's UI may have changed. Run the calibration tool — it inspects the live DOM and prints updated selectors:
```bash
npm run calibrate
```

### Login session expired
The panel shows the login banner: log in in the Chromium window and click «Я вошёл».

### Headless says login is required
Headless needs a saved login. Turn `HEADLESS` off in Settings, log in once, then switch it back on.

### "Another deepseek-agent / Chromium is already using …/session"
Another copy of the agent (or a Chromium using that profile) is running. Close it, or switch to another profile in the Profiles tab. Since 1.4.0 a second `dsa` / AppImage launch does not fail on this: it opens the running instance's window (and applies `--dir`). The message can still appear if a stray Chromium holds the session folder; end that process.

### Chromium didn't download automatically
```bash
npx playwright install chromium
```

### Response times out on long tasks
Increase the timeout in your config:
```json
{ "RESPONSE_TIMEOUT": 300000, "STABLE_DELAY": 4000 }
```

### `read_url` returns an almost empty page
The site renders with JavaScript. The agent is told to switch to `browser_open`; you can also ask it to use the browser directly.

### An MCP server does not start
The warning in the panel log shows the server's last stderr lines. Check that the `command` runs in a shell (e.g. `npx -y local-api-mcp-typescript`) and that the app it talks to (e.g. AdsPower) is running. The first `npx -y` run downloads the package — raise `MCP_START_TIMEOUT` on a slow connection.

---

## 🗂️ Project Structure

```
deepseek-browser-agent-pro/
├── src/
│   ├── index.js          ← Entry point (`--dir`): single-instance check, starts the panel and the agent
│   ├── agent.js          ← Core agent loop (send → wait → parse → execute)
│   ├── browser.js        ← Playwright controller for chat.deepseek.com
│   ├── tools/            ← Tool registry (index.js) + fs, shell, net, git, interact, browser, subagents tools, util
│   ├── subagents.js      ← SubagentPool: rotates tasks across isolated profile contexts (or active-account tabs)
│   ├── rateLimiter.js    ← Shared send-rate throttle across the main tab + subagent tabs
│   ├── mcp.js            ← MCP client: starts servers, registers their tools
│   ├── parser.js         ← Extracts tool calls from AI responses (several fallback formats)
│   ├── prompt.js         ← System prompt and conversation history manager
│   ├── config.js         ← Configuration loader (global + per-project)
│   ├── logger.js         ← Logging; every line becomes a panel event
│   ├── events.js         ← Event bus between agent and panel
│   ├── desktop.js        ← In-process panel commands, events and project persistence
│   ├── instance.js       ← Single-instance Unix socket
│   ├── window.js         ← Local Chromium app window and restricted bridge
│   ├── profiles.js       ← Profiles and the settings schema
│   ├── workdir.js        ← Folder picker listing, last/recent folders (state.json)
│   ├── desktop-ui/       ← Panel frontend: index.html, main.js, core/, ui/, views/, styles/, fonts/
│   ├── calibrate.js      ← DOM selector inspector
│   └── postinstall.js    ← Auto-downloads Chromium after npm install
├── scripts/
│   └── build-appimage.sh ← Builds dist/DeepSeek_Agent-<version>-x86_64.AppImage
├── packaging/            ← AppImage files: AppRun, deepseek-agent.desktop, deepseek-agent.svg
├── test/                 ← node:test unit tests (npm test)
├── CHANGELOG.md
├── LICENSE
├── README.md
└── package.json
```

---

## 🤝 Contributing

Contributions are very welcome — there's plenty of room to grow.

### Setting up locally

```bash
git clone https://github.com/JustGimli/deepseek-browser-agent-pro
cd deepseek-browser-agent-pro
npm install          # also downloads Chromium
npm test
node src/index.js
```

### Areas that need work

- 🧪 **Tests** — 151 tests cover the parser, tools, real Chromium panel flows, profiles, failover, working folders and agent control; live DeepSeek integration coverage is welcome
- 🎨 **UI selector resilience** — DeepSeek updates their UI occasionally; better selector strategies are welcome
- 🔌 **More tools** — image generation, database tools, MCP over HTTP, etc.
- 🌐 **Other AI frontends** — adapting the browser layer to work with other free AI chats
- 📦 **Windows / macOS support** — the desktop launcher currently targets Linux; other platforms need a single-instance transport and packaging work
- 📝 **Better error messages** — making failures easier to diagnose

### How to contribute

1. Fork the repo
2. Create a branch: `git checkout -b feature/my-improvement`
3. Make your changes
4. Open a Pull Request with a clear description

Please keep PRs focused — one feature or fix per PR makes review much faster.

### Reporting bugs

Open an issue on GitHub with:
- What you ran
- What you expected
- What actually happened
- The panel log with `DEBUG` enabled, if relevant

---

## ⚠️ Disclaimer

This project automates a web browser to interact with chat.deepseek.com. Automating web UIs may violate the terms of service of the website being automated. Use this tool for **personal and development purposes only**. The agent can run arbitrary shell commands and modify files in your working directory — run it in projects you can restore (e.g. under git). The authors take no responsibility for account suspensions, data loss or other consequences of use. Not affiliated with DeepSeek.

---

## 📄 License

MIT — see [LICENSE](./LICENSE). Original work © Omar Azam; modifications © JustGimli.

The panel bundles the Golos Text and JetBrains Mono fonts under the SIL Open Font License 1.1; the licence files are in [src/desktop-ui/fonts](./src/desktop-ui/fonts).

---

<div align="center">

**Built with Playwright · Powered by DeepSeek**

If this project helped you, consider giving it a ⭐ on GitHub!

</div>
