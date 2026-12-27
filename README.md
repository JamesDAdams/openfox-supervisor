# openfox-supervisor

OpenFox plugin that adds a **cross-project Supervisor agent**: one board over every session, agent and sub-agent, deterministic detection of contradictions / blockers / timeouts / file conflicts, a single escalation queue for user questions and confirmations, and a supervisor chat that proposes messages to agents.

## Behavior

- **Deterministic first** — board counts, states, conflicts and timeouts are computed in code; the LLM never computes state arithmetic.
- **Bounded LLM call** — only a redacted, hard-capped compact board is sent. Output is validated with Zod; one short retry, then a deterministic summary fallback with a typed warning.
- **Two model profiles** — `triageModel` for the board/chat, `escalationModel` for escalations (optional, falls back to triage).
- **`draft_only` by default** — chat proposals are stored as drafts; nothing reaches a session until `dispatches.approve`. `auto_dispatch` is opt-in.
- **Escalations** — created from `user.question` / `user.confirmation` hooks, resolved via `escalations.resolve` (answers through the host interaction bridge), optionally dispatching a message to the agent.
- **Audit** — plugin-local SQLite log of `tick.completed`, `escalation.created`, `escalation.resolved`, `message.dispatched`, `chat.turn` (bounded to 500 rows).

## Settings

| Key | Type | Default | Purpose |
|---|---|---|---|
| `triageModel` | text | active/default model | board summaries + chat |
| `escalationModel` | text | falls back to triage | escalation synthesis |
| `providerId` | text | active provider | provider override |
| `mode` | select | `draft_only` | `draft_only` \| `auto_dispatch` |
| `idleTimeoutMs` | number | `600000` | stall/timeout threshold |
| `tickDebounceMs` | number | `3000` | hook → refresh debounce |
| `maskWorkdirPaths` | boolean | `true` | mask project paths before the LLM |
| `maxPromptChars` | number | `12000` | hard cap on the LLM prompt |

## RPC

`POST /api/plugins/openfox-supervisor/rpc/<method>`

- `board` `{ projectId? }` → `{ ok, board, content }`
- `chat` `{ message? }` → `{ ok, summary, proposals, dispatchIds, fallback, warning? }`
- `escalations.resolve` `{ id, answer? | approved?, alwaysAllow?, message? }`
- `dispatches.approve` `{ id }`
- `initPanel` → panel content

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```
