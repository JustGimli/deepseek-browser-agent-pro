# Spec: Persistent project workspace and role-based agent teams

## Objective

Turn the local panel into a persistent workspace per canonical working directory. A user must be able to reopen earlier chats with their messages and execution graph, maintain a durable project backlog, launch backlog items on named browser profiles, and let agents create/update backlog items. Multi-agent runs assign an explicit role and profile to each worker.

Legacy `history.json` entries are imported as metadata only. The application never invents messages or graph edges that were not recorded.

## Tech stack and commands

- Node.js >= 18, CommonJS, built-in `fs`, `path`, `crypto`; no new runtime dependency.
- Vanilla HTML/CSS/JavaScript panel and Playwright browser tests.
- Full verification: `npm test`
- Targeted persistence/command tests: `node --test test/projectStore.test.js test/server.test.js`
- Targeted orchestration tests: `node --test test/failover.test.js test/prompt.test.js test/tools.test.js`
- Panel flow: `node --test test/panel-ui.test.js`

## Project structure

- `src/projectStore.js`: versioned atomic storage for projects, chat timelines, graph state and project tasks.
- `src/desktop.js`: in-process command adapter and durable event recording.
- `src/agent.js`, `src/logger.js`: stable chat/task attribution and resumable history IDs.
- `src/tools/projectTasks.js`: agent-facing project backlog tools.
- `src/subagents.js`, `src/tools/subagents.js`, `src/prompt.js`: role/profile assignment.
- `src/desktop-ui/`: Tasks workspace, history/graph selection and structured profile form.
- `test/`: unit, API and real Chromium regression coverage.

## Data model and interfaces

Each canonical project directory maps deterministically to `~/.deepseek-agent/projects/<sha256>.json`:

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "project": { "id": "project-…", "path": "/abs/path", "name": "path", "createdAt": "…", "updatedAt": "…" },
  "chats": [],
  "tasks": [],
  "agents": [],
  "links": [],
  "messages": [],
  "todos": [],
  "projectTasks": []
}
```

Writes are serialized per store and use a `0600` temporary file in the same directory followed by rename. Parse/write failures preserve the previous file and surface an error. Durable data is never silently evicted.

Project tasks use stable IDs and keep execution attempts separate from chat task IDs:

```json
{
  "id": "pt-…",
  "title": "Review persistence",
  "brief": "…",
  "status": "pending",
  "role": "reviewer",
  "profile": "review-account",
  "dependencies": [],
  "chatId": null,
  "attemptTaskId": null,
  "result": null,
  "error": null,
  "revision": 1,
  "createdAt": "…",
  "updatedAt": "…"
}
```

Allowed roles are `architect`, `implementer`, `reviewer`, `tester`, and `researcher`. Reviewer and architect are read-only at the tool execution boundary; prompt text alone is not treated as a security control.

Desktop command identifiers (retained for compatibility with the panel code):

- `GET /api/projects` and `GET /api/project`
- `GET /api/chats/:id` and `POST /api/chats/:id/resume`
- `GET|POST /api/project-tasks`
- `PATCH /api/project-tasks/:id`
- `POST /api/project-tasks/:id/run`

The existing `/api/history`, `/api/resume`, `todo_write`, and string form of `spawn_subagents` remain compatible.

## UI direction

The panel has light and dark themes; colours come from `styles/tokens.css`. Add one primary `Задачи` navigation item with a compact backlog board rather than another modal. Cards show status, role, profile, dependencies and linked chat; create/edit uses ordinary labeled fields. Profile creation/editing exposes name, proxy URL and advanced settings separately—JSON is optional under an advanced disclosure, never required for proxy setup.

History selects a stable chat ID. Selecting a chat loads its timeline and makes Graph show that chat; `К текущему чату` returns to live mode. Empty, legacy, error and busy states remain explicit and keyboard accessible.

## Testing strategy

- Unit: atomic reload, corrupt-file preservation, project isolation, task validation, dependency cycles and status transitions.
- Integration: desktop controller restart restores timelines/graphs; task/profile commands validate input and mask credentials.
- Orchestration: role/profile reaches prompt and execution context; read-only roles cannot invoke mutating, shell, network or MCP tools.
- Browser: structured profile/proxy flow, task create/assign/run, history and graph restoration after reload, keyboard operation and 640 px layout without console errors.

## Boundaries

- Always: validate every command/tool input; preserve old data on failure; bind every durable message to project/chat/task IDs; keep credentials masked in panel responses.
- Ask first: adding a database/runtime dependency, deleting stored history, changing DeepSeek account credentials.
- Never: infer a legacy profile, auto-retry a task after possible side effects, claim a task completed because the iteration limit was reached, or let a read-only role mutate through shell/MCP/network escape hatches.

## Implementation plan

1. **Persistent workspace foundation**
   - Add failing store tests, then implement atomic project/chat/graph persistence and legacy metadata import.
   - Verify: `node --test test/projectStore.test.js`.
2. **Desktop controller and history vertical slice**
   - Persist attributed events, expose project/chat commands, restore state on restart and fix stale `todo_write` carry-over.
   - Verify: `node --test test/projectStore.test.js test/server.test.js`.
3. **Project backlog vertical slice**
   - Add validated CRUD/assignment/run API and agent tools with dependency checks.
   - Verify targeted store/server/tools tests.
4. **Role-based orchestration**
   - Carry role/projectTaskId through assignment, prompt and runtime; enforce read-only roles at `executeTool`.
   - Verify failover/prompt/tool tests.
5. **Panel vertical slice**
   - Add Tasks workspace, stable history selection, graph filtering and structured proxy/profile forms.
   - Verify real Chromium flow and responsive/accessibility checks.
6. **Review and ship gate**
   - Run full tests, audit, diff review, Graphify update and local AppImage smoke test.

## Success criteria

- Restarting the process restores recorded chats, messages and graphs for each project.
- Project A never shows Project B's backlog or history.
- A task can be created by the user or an agent, assigned a role/profile and launched from the Tasks tab.
- Role-based subagents run on the assigned profiles; reviewer/architect cannot call mutating tools.
- Profile proxy setup needs no JSON and secrets never reappear in DOM/API responses.
- Existing CLI, profile, chat, `todo_write` and `spawn_subagents` flows remain compatible.
