# AGENTS.md — openfox-supervisor

Paths relative to `openfox-plugins/openfox-supervisor/`.

## Purpose

OpenFox plugin (`apiVersion: 2`) implementing a **cross-project Supervisor agent**: aggregates every session, agent and sub-agent into one board, detects contradictions / blockers / timeouts / file conflicts / orphaned escalations deterministically, centralizes user questions and confirmations into an escalation queue, and lets the user chat with the supervisor. Messages to agents stay drafts until approved (`draft_only` default); `auto_dispatch` is opt-in.

## Stack

- TypeScript strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), ESM, tsup
- Node 24+ (`node:sqlite` `DatabaseSync` for the audit log and the read-only EventStore scan), Zod for LLM output validation
- peerDep: host plugin contract (`openfox/plugin`, mirrored locally in `src/openfox.ts`)

## Commands

```bash
npm install
npm run build      # tsup → dist/index.js
npm run typecheck  # tsc --noEmit
npm test           # vitest run
```

## Project Map

```
src/
├── index.ts        # Plugin entry (register/deactivate): settings, hook subscriptions, UI, RPCs
├── supervisor.ts   # SupervisorService: board refresh, chat, escalations, dispatches (draft_only default)
├── board.ts        # Deterministic aggregator + detectors (contradictions, blockers, timeouts, file conflicts, orphans)
├── types.ts        # Board/finding/escalation/dispatch types (SupervisorProjectSummary, AgentNodeState, EscalationItem, SupervisorTurnOutput)
├── compact.ts      # Compact board payload + hard prompt cap sent to the LLM
├── redactor.ts     # Secret/token/JSON-field/workdir path redaction before any LLM call
├── llm.ts          # Provider/model resolution (triage vs escalation), bounded chat-completions call, Zod parse, 1 retry
├── host.ts         # OpenFox host discovery, minted session token, REST reads, read-only EventStore SQLite scan
├── audit.ts        # Plugin-local SQLite audit log (tick.completed, escalation.created/resolved, message.dispatched, chat.turn), 500-row cap
├── ui.ts           # Declarative panel content (board table, escalations, drafts, chat) with en/fr labels
└── openfox.ts      # Minimal local mirror of the `openfox/plugin` contract
```

## Where to Look What

- **Change a detector** → `src/board.ts` (+ `src/board.test.ts`)
- **Change the LLM contract / retries / model profiles** → `src/llm.ts`
- **Change redaction rules** → `src/redactor.ts` (+ `src/redactor.test.ts`)
- **Change dispatch/escalation behavior** → `src/supervisor.ts` (+ `src/supervisor.test.ts`)
- **Change the panel / labels** → `src/ui.ts`
- **Change RPC methods or hook wiring** → `src/index.ts` (+ `src/index.test.ts`)
- **Add a setting** → `src/settings.ts` (`SETTINGS_KEYS`, `SETTINGS`, `parseSettings`)

## Conventions

- `apiVersion: 2`, capabilities: `settings`, `ui`, `rpc`, `hooks`, `notifications`
- RPC methods: `board`, `chat`, `escalations.resolve`, `dispatches.approve`, `initPanel`, `setChatDraft`, `setResolveDraft`
- Every RPC returns `{ ok: false, error: { code, message } }` on failure — never throws to the host
- All UI strings are `LocalizedString` `{ en, fr }`; no hardcoded literals in declarative nodes
- State panel content is refreshed through `context.publish('supervisor-board', 'content', nodes)` (existing `plugin.ui_state` WS broadcast)
- `draft_only` is the default mode: nothing is sent to a session until `dispatches.approve`
- The LLM only ever receives a redacted, hard-capped compact board — never raw transcripts

## Known Gotchas

- `dist/index.js` is the entry point loaded by OpenFox, not `src/`.
- `removeNodeProtocol: false` in `tsup.config.ts` keeps `node:sqlite` prefixed (esbuild strips `node:` otherwise and the bundle fails to load).
- The supervisor reaches OpenFox over HTTP (`/api/config`, `/api/projects`, `/api/sessions`, `/api/sessions/:id/message`) using a session token minted from `{configDir}/auth.json` + `auth.key`; it never imports host internals.
- Pending questions/confirmations, edited files and active sub-agents are read read-only from the host EventStore SQLite (`events` table) — schema drift degrades to empty activity, never throws.
- Providers that only expose `credentialRef` (transport-adapter auth) have no `apiKey` in `/api/config`; the LLM call then fails and the chat falls back to the deterministic summary with a typed `warning`.

## Do Not Read / Do Not Touch

- `node_modules/`, `dist/`, `.git/`
- Host `config.json` / `auth.json` credentials (read `config.json` only through `/api/config`)

## Further Reading

- [README.md](README.md) — overview
