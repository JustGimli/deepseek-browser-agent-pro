# Spec: multi-account orchestration

## Objective

Allow the main DeepSeek profile to plan work in its own chat and dispatch independent subtasks to other named profiles. Every assigned profile runs in its own persistent browser context and therefore uses its own login, session directory, proxy and rate limiter. The panel must make the chain `chat -> task -> agent/profile` observable without exposing proxy credentials.

## Tech stack and commands

- Node.js >= 18, CommonJS, Playwright, vanilla HTML/CSS/JavaScript.
- Test: `npm test`
- Targeted tests: `node --test test/profiles.test.js test/failover.test.js test/server.test.js`
- Run panel: `npm start`
- No build or lint command exists in this package.

## Project structure

- `src/profiles.js`: stored profiles and immutable effective runtime settings.
- `src/browser.js`: one persistent Chromium context per runtime profile.
- `src/subagents.js`, `src/tools/subagents.js`: profile assignment and worker lifecycle.
- `src/agent.js`, `src/prompt.js`: per-agent runtime config and leader/worker prompts.
- `src/events.js`, `src/desktop.js`: chat/task event model and desktop snapshot.
- `src/desktop-ui/`: panel rendering and interactions.
- `test/`: Node test-runner unit and integration coverage.

## Compatibility and boundaries

- Existing string tasks passed to `spawn_subagents` remain valid.
- With only one profile, subagents continue to use separate tabs of the active account.
- Explicit profile assignments are unique within one parallel batch; automatic assignments rotate over inactive profiles and fall back to the active profile only when needed.
- Profile settings are copied into each worker runtime; no concurrent worker mutates global config.
- Browser/profile resources are closed on success, cancellation and launch failure.
- Rate history follows the account across active/inactive profile switches; automatic failover stops after any potentially mutating tool attempt.
- Stored proxy credentials remain on disk with mode `0600`; panel responses expose masked values only and accept an unchanged mask when saving.
- The main chat keeps its chat id and timeline when it moves to another profile (profile switch, reopening an older chat, or a message while the active profile is paused). The new DeepSeek chat receives the local history without failed calls, within half of the context; the other account's chat URL is dropped.
- No dependency or storage-format migration is introduced.

## UI direction

- Use the palette and typography from `src/desktop-ui/styles/tokens.css` (light and dark themes).
- Encode chat, task and agent/profile provenance with labels and node metadata rather than decorative effects.
- Preserve keyboard operation, visible focus, reduced-motion behavior and mobile layouts.

## Success criteria

1. A subagent task may be `{ "task": "...", "profile": "name" }`; a plain string still works.
2. Named inactive profiles launch with their own `SESSION_DIR`, `PROXY` and prompt settings.
3. Automatic tasks rotate across available inactive profiles without assigning one persistent profile twice concurrently.
4. Desktop snapshots and live events contain chats and tasks; graph nodes show task and profile identity.
   Every rollover/failover gets new chat/task IDs, and subagent links use immutable task IDs rather than the reusable `main` agent ID.
5. Double submit cannot duplicate a request or erase text typed while a request is pending.
6. Switching profiles cannot save stale Settings form values into the newly active profile.
7. New regression tests and the full suite pass; the panel is inspected in a real browser at desktop and mobile widths.
