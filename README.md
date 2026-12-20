<div align="center">

<a href="https://www.npmjs.com/package/deepseek-browser-agent-pro"><img src="https://img.shields.io/npm/v/deepseek-browser-agent-pro?style=for-the-badge&color=blue" alt="npm version"/></a>
<img src="https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen?style=for-the-badge" alt="Node.js"/>
<img src="https://img.shields.io/badge/license-MIT-green?style=for-the-badge" alt="License"/>
<img src="https://img.shields.io/badge/PRs-welcome-brightgreen?style=for-the-badge" alt="PRs Welcome"/>

# 🤖 DeepSeek Browser Agent Pro

**An autonomous AI coding agent that runs entirely for free — no API key required.**

It drives a real browser to talk to [DeepSeek](https://chat.deepseek.com), giving you a Claude Code / Cursor-style coding agent powered by DeepSeek's models at zero cost. The agent edits files, runs commands, browses the web in its own browser tab and can use any [MCP](https://modelcontextprotocol.io) server.

[Installation](#-installation) · [Desktop app](#-desktop-app-linux-appimage) · [Quick Start](#-quick-start) · [Usage](#-usage) · [Web panel](#-web-panel) · [Profiles](#-profiles) · [Fault tolerance](#-fault-tolerance) · [Configuration](#-configuration) · [Tools](#-available-tools) · [Subagents](#-subagents) · [MCP servers](#-mcp-servers) · [Contributing](#-contributing)

---

> ⚠️ **Early release.** The agent drives the DeepSeek web UI, which can change without notice. If it breaks, run `npm run calibrate` and open an issue.
>
> Based on [Omar-Azam/deepseek-browser-agent](https://github.com/Omar-Azam/deepseek-browser-agent) (MIT) — adds a local web panel (chat, agent graph, settings, profiles), chat history/resume, automatic context rollover, auto-retry on "server busy", browser tools, MCP servers and more. See the [changelog](./CHANGELOG.md).

</div>

---

## 🧠 How It Works

Most AI coding agents talk to a paid API. This one doesn't.

Instead, it uses **Playwright** to control a real Chromium browser, navigates to `chat.deepseek.com`, sends your task, waits for the response, and parses it to extract tool calls — all automatically. Your local files, shell, a browser tab and any MCP servers you configure are wired up as tools the AI can use, so it can read code, write files, run commands, browse JS-heavy sites and build complete projects step by step.

```
Web panel (127.0.0.1)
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

**Requirements:** Node.js ≥ 18, a free [DeepSeek](https://chat.deepseek.com) account. Works on Linux, Windows and macOS. The panel opens in its own Chromium app window; with `--browser` (or before Chromium is downloaded) the system browser is used (`xdg-open`, `start` or `open`).

---

## 🐧 Desktop app (Linux AppImage)

Build a single-file app that bundles Node (needs `curl`, `npm`, `tar`, `xz`; downloads Node and appimagetool into `build/cache/`):

```bash
npm run build:appimage        # -> dist/DeepSeek_Agent-<version>-x86_64.AppImage
chmod +x dist/DeepSeek_Agent-*.AppImage
./dist/DeepSeek_Agent-*.AppImage [--dir <path>]
```

Chromium is not bundled: it is downloaded into `~/.cache/ms-playwright` on first launch (the panel opens in the system browser until then).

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
This starts the web panel on `127.0.0.1` and opens it in its own app window; the current directory becomes the start working folder. The terminal only prints the panel URL — everything else happens in the panel.

**2. Log in (first run, once per profile):** a Chromium window opens on chat.deepseek.com. Log in to your DeepSeek account there, then click **"Я залогинился / I'm logged in"** in the panel. The session is saved.

**3. Pick the working folder** with the folder chip above the input (optional, see [Web panel](#-web-panel)), then **give it a task** in the panel's Chat tab.

---

## 💻 Usage

```
dsa [--dir <path>] [--port <n>] [--browser]      (same as deepseek-agent)

  -d, --dir <path>     Start working folder (default: the last used folder, remembered between runs)
  --port <n>           Panel port (default: PANEL_PORT, 7788; the next 10 are tried if busy)
  --browser            Open the panel in the system browser instead of the app window
```

That is all the command line there is: tasks, debug, headless mode and subagents are controlled from the panel. DOM calibration remains `npm run calibrate`.

```bash
dsa --dir ~/projects/my-app --port 8080
dsa --browser                        # system browser instead of the app window
```

---

## 🖥️ Web panel

Everything the terminal UI used to do lives in the panel (vanilla JS, no CDN, no build step). Tabs:

- **Chat** — an empty chat shows only a heading; the working-folder chip sits above the input. Pick All / `main` / `sub-n`, watch thoughts, tool calls (collapsible, with results) and final answers. Send a task with Enter (Shift+Enter = new line); text sent while the agent works is delivered with its next step. Buttons: **Stop**, **Continue** (after the step limit), **New chat**, **History** (reopen a saved chat — resume; each entry shows its folder).
- **Graph** — chats, tasks and agents as linked nodes, including the assigned profile, status and failover/result edges; click a node to filter the corresponding agent chat.
- **Settings** — a form for the settings below (HEADLESS, MAX_ITERATIONS, subagents, PROXY, EXTRA_INSTRUCTIONS, mcpServers, ...). Saved into the active profile. Changing HEADLESS or PROXY relaunches the browser and is refused while the agent is busy.
- **Profiles** — create, edit, activate and delete profiles, see [Profiles](#-profiles).
- **ask_user** — when the agent calls `ask_user`, a card with the question (and option buttons or a free-text field) appears inline in the chat.
- **Todo** — the todo list the agent maintains with `todo_write` is shown beside the chat, per agent.

The status bar shows the profile, step, context usage, headless and subagent state. When the chat reaches 90% of the context limit (`CONTEXT_ROLLOVER`), the agent summarizes it and continues in a new chat automatically.

**App window.** By default the panel opens in its own app-mode Chromium window (profile in `~/.deepseek-agent/panel-window`); closing the window quits the agent. Use `--browser` to open the system browser instead (the agent keeps running). If Chromium is missing, the system browser is used. See [Desktop app](#-desktop-app-linux-appimage) for the AppImage.

**Working folder.** The folder the file, shell and git tools operate in is chosen per chat with the chip above the input: it opens a picker with the folder tree, recent folders and a hidden-folders toggle (not in Settings or a profile; `WORKING_DIR` is no longer a setting). It cannot change while the agent is busy; switching it in a chat that already started opens a fresh chat, because the folder is announced in a chat's first message. A saved chat remembers its folder and restores it on resume. `--dir <path>` sets the start folder; otherwise the last used folder is reused (last and recent folders are remembered in `~/.deepseek-agent/state.json`). API: `GET /api/dirs?path=` lists subfolders, `POST /api/workdir {path}` switches.

**Single instance.** Launching the app again while it is running does not start a second copy: it asks the running one (via `~/.deepseek-agent/panel.lock`, mode 0600) to open its window — and to switch to `--dir` if given — then exits.

**Security.** The server listens on `127.0.0.1` only. Each start generates a random token; every API call must carry it. The token never appears on the command line or in the printed URL: the panel is opened with `#code=<one-time code>`, which the page swaps for the token via `POST /api/bootstrap` (single use, valid 120 s; a fresh code is generated each time the window is reopened) and then removes from the address bar. Requests with an unexpected `Host` header are rejected (DNS-rebinding protection). Do not forward the port or share the URL.

---

## 👤 Profiles

A profile is its own browser session (a separate DeepSeek login) plus its own settings overrides. Profiles live in `~/.deepseek-agent/profiles.json`; a `default` profile is created on first run, other sessions are stored in `~/.deepseek-agent/profiles/<name>/session`.

Effective settings = built-in defaults, then global `config.json`, then project config, then the profile's settings. Exactly one profile is the main profile and can be switched manually while the agent is idle. When subagents are enabled, inactive profiles can run concurrently in isolated browser contexts without changing the main profile. Log in once per profile before assigning it. Deleting a profile keeps its session folder on disk; the active and `default` profiles cannot be deleted.

`PROXY` (for example `http://user:pass@host:port` or `socks5://host:port`) can be overridden per profile. Each concurrently running profile launches Chromium with its own proxy. Proxy credentials are stored in the mode-0600 profile file and are masked in panel API responses. The proxy applies only to the DeepSeek browser; `read_url`, `http_request` and `run_command` connect directly and ignore it.

---

## 🛡️ Fault tolerance

- **Rate-limit detection** — banners such as "too many requests", "rate limit", "reached the daily/usage limit", "try again later" are detected while waiting for a reply and raise a rate-limit error instead of a vague timeout.
- **Failover on the assigned profile** — on a transient failure (rate limit, timeout, browser/page crash — not a user stop), the worker waits `SUBAGENT_RETRY_DELAY` (doubled each attempt), then restarts the same assigned profile in a fresh chat with a local summary. To prevent duplicate side effects, automatic retry is disabled as soon as the attempt has called a mutating or unknown tool. Up to `SUBAGENT_RETRIES` safe attempts; the graph shows the failover link.
- **Main agent** — on a rate limit it uses the same guarded backoff and continues in a new chat with a local progress summary and the system prompt, up to `SUBAGENT_RETRIES` safe attempts.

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
project settings. For example, `"SUBAGENT_RATE": { "perSec": 1 }` keeps the default
120-per-minute cap unless the global config sets another value. Both limits must
be positive integers. Waiting for a send slot can be cancelled with Stop in the panel.

### All settings

| Setting | Default | Description |
|---|---|---|
| `DEEPSEEK_URL` | `https://chat.deepseek.com` | Chat page to automate |
| `HEADLESS` | `false` | Hide the browser window |
| `MAX_ITERATIONS` | `300` | Max agent steps per task before stopping |
| `RESPONSE_TIMEOUT` | `180000` | Max ms to wait for a response (3 min) |
| `STABLE_DELAY` | `2500` | Ms of silence that means DeepSeek is done |
| `SEND_DELAY` | `400` | Ms between typing and pressing Enter |
| `BUSY_MAX_RETRIES` | `20` | Auto-clicks of Continue on "server unavailable" before failing |
| `BUSY_RETRY_DELAY` | `3000` | Ms to wait after each Continue click |
| `CONTEXT_LIMIT` | `128000` | Model context size (tokens, estimated) |
| `CONTEXT_ROLLOVER` | `0.9` | Fraction of the limit at which the chat is summarized and restarted |
| `PANEL_PORT` | `7788` | Port of the web panel (`--port` overrides) |
| `PROXY` | `""` | DeepSeek browser proxy (not used by `read_url` / `http_request` / `run_command`), `http://user:pass@host:port` or `socks5://…`; empty = direct |
| `EXTRA_INSTRUCTIONS` | `""` | Text appended to the system prompt of every new chat |
| `MAX_OUTPUT_LENGTH` | `8000` | Truncate long command outputs sent to AI |
| `DEBUG` | `false` | Verbose log lines in the panel |
| `SESSION_DIR` | `~/.deepseek-agent/session` | Where browser cookies are saved |
| `WEB_TIMEOUT` | `30000` | Default timeout (ms) for `browser_*` actions |
| `mcpServers` | `{}` | MCP servers to start, see [MCP servers](#-mcp-servers) |
| `MCP_START_TIMEOUT` | `60000` | Max ms for an MCP server to start and list its tools |
| `MCP_CALL_TIMEOUT` | `120000` | Max ms for one MCP tool call |
| `SUBAGENTS_ENABLED` | `false` | Whether DeepSeek may call `spawn_subagents` (toggle in the panel) |
| `MAX_SUBAGENTS` | `4` | Max subagents at once |
| `SUBAGENT_RATE` | `{ perSec: 2, perMin: 120 }` | Send-rate budget per profile context; tabs of the active account share one budget |
| `SUBAGENT_RETRIES` | `2` | Failover attempts per subagent (and for the main agent) after a limit / timeout |
| `SUBAGENT_RETRY_DELAY` | `30000` | Ms before the first failover attempt; doubles each attempt |

---

## 🛠️ Available Tools

The agent can use these tools autonomously to complete your task:

| Tool | Description |
|---|---|
| `read_file` | Read a file with line numbers; long files come in whole-line chunks (`start_line`) |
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

The agent gets its own tab in the same Chromium that talks to DeepSeek (cookies and logins persist). Every action returns a **snapshot**: page text plus numbered interactive elements, so the model clicks and types by `ref` number instead of guessing CSS selectors. The DeepSeek tab is brought back to the front after each action.

| Tool | Description |
|---|---|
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
| `browser_close` | Close the agent tab; detach from the external browser (it keeps running) |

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
├── session/        ← Browser cookies of the default profile (login once, runs forever)
├── profiles/       ← Sessions of other profiles (<name>/session)
├── profiles.json   ← Profiles and the active one (mode 0600)
├── panel-window/   ← Chromium profile of the panel's app window
├── panel.lock      ← Running instance: pid, port, secret (mode 0600)
├── state.json      ← Last and recent working folders
├── logs/           ← Session logs, background command output (bg-*.log), screenshots
├── history.json    ← Chats for History / resume in the panel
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
The panel shows the login banner: log in in the Chromium window and click "Я залогинился".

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
│   ├── index.js          ← Entry point (`--dir`, `--port`, `--browser`): single-instance check, starts the panel and the agent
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
│   ├── server.js         ← Local HTTP + SSE server for the panel, app window launcher
│   ├── profiles.js       ← Profiles and the settings schema
│   ├── workdir.js        ← Folder picker listing, last/recent folders (state.json)
│   ├── web/              ← Panel frontend (index.html, app.js, style.css)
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
- 📦 **Windows / macOS testing** — the code avoids POSIX-only APIs, but it is mostly tested on Linux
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

---

<div align="center">

**Built with Playwright · Powered by DeepSeek**

If this project helped you, consider giving it a ⭐ on GitHub!

</div>
