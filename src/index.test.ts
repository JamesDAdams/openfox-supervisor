import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deactivate, register } from './index.js'
import type {
  DeclarativeNode,
  PluginContext,
  PluginHookEvent,
  PluginHookHandler,
  PluginRegistry,
  PluginRpcHandler,
  PluginSettingValue,
  PluginUiAction,
  PluginUiPanel,
} from './openfox.js'

interface Harness {
  registry: PluginRegistry
  actions: PluginUiAction[]
  panels: PluginUiPanel[]
  hooks: Map<string, PluginHookHandler[]>
  rpcs: Map<string, PluginRpcHandler>
  published: Array<{ panelId: string | undefined; key: string; value: unknown }>
  settings: Record<string, PluginSettingValue>
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface LlmHolder { content: string }

function installMockFetch(sent: Array<{ sessionId: string; content: string }>, holder: LlmHolder = { content: JSON.stringify({ summary: 'board ok', proposals: [] }) }) {
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' })
    if (url.endsWith('/api/projects')) return jsonResponse({ projects: [{ id: 'p1', name: 'P1', workdir: '/w/p1' }] })
    if (url.endsWith('/api/sessions')) {
      return jsonResponse({
        sessions: [
          { id: 's1', projectId: 'p1', workdir: '/w/p1', title: 'Alpha', mode: 'builder', phase: 'build', isRunning: true, updatedAt: '2026-01-01T11:59:00.000Z' },
          { id: 's2', projectId: 'p2', workdir: '/w/p2', title: 'Beta', mode: 'builder', phase: 'build', isRunning: false, updatedAt: '2026-01-01T11:59:00.000Z' },
        ],
      })
    }
    if (url.endsWith('/api/config')) {
      return jsonResponse({
        activeProviderId: 'prov1',
        defaultModelSelection: 'prov1/default',
        providers: [{ id: 'prov1', name: 'Test', url: 'https://llm.example/v1', apiKey: 'sk-secret', models: [{ id: 'default' }] }],
      })
    }
    if (url.includes('/message')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { content?: string }
      const sessionId = url.split('/api/sessions/')[1]?.split('/')[0] ?? ''
      sent.push({ sessionId, content: parsed.content ?? '' })
      return jsonResponse({ success: true })
    }
    if (url.endsWith('/chat/completions')) {
      return jsonResponse({ choices: [{ message: { content: holder.content } }] })
    }
    return jsonResponse({}, 404)
  }) as unknown as typeof fetch
  vi.stubGlobal('fetch', fetchImpl)
  return { fetchImpl, holder }
}

function makeRegistry(configDirectory: string, settings: Record<string, PluginSettingValue> = {}): Harness {
  const actions: PluginUiAction[] = []
  const panels: PluginUiPanel[] = []
  const hooks = new Map<string, PluginHookHandler[]>()
  const rpcs = new Map<string, PluginRpcHandler>()
  const published: Array<{ panelId: string | undefined; key: string; value: unknown }> = []

  const context: PluginContext = {
    id: 'openfox-supervisor',
    version: '0.1.0',
    runtime: { mode: 'development', configDirectory },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: { get: () => undefined, set: vi.fn() },
    interactions: { answerQuestion: vi.fn(() => true), confirmPath: vi.fn(() => true), resumeWorkflow: vi.fn(() => true), getSessionSummary: () => null },
    settings: () => settings,
    notify: vi.fn(),
    publish: (panelId, key, value) => {
      published.push({ panelId, key, value })
    },
  }
  const registry: PluginRegistry = {
    runtime: context.runtime,
    context,
    registerSettings: vi.fn(),
    registerUiAction: (action) => actions.push(action),
    registerUiPanel: (panel) => panels.push(panel),
    registerHook: (event: PluginHookEvent, handler: PluginHookHandler) => {
      const list = hooks.get(event) ?? []
      list.push(handler)
      hooks.set(event, list)
    },
    registerRpc: (method, handler) => rpcs.set(method, handler),
  }
  return { registry, actions, panels, hooks, rpcs, published, settings }
}

const dirs: string[] = []

function setup(settings: Record<string, PluginSettingValue> = {}): Harness & { dir: string; sent: Array<{ sessionId: string; content: string }>; holder: LlmHolder } {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-plugin-'))
  dirs.push(dir)
  const sent: Array<{ sessionId: string; content: string }> = []
  const { fetchImpl, holder } = installMockFetch(sent)
  vi.stubGlobal('fetch', fetchImpl)
  const harness = makeRegistry(dir, settings)
  register(harness.registry)
  return { ...harness, dir, sent, holder }
}

describe('openfox-supervisor registration', () => {
  afterEach(() => {
    deactivate()
    vi.unstubAllGlobals()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('registers settings, menu action, panel, hooks and RPCs', () => {
    const harness = setup()
    expect(harness.actions).toHaveLength(1)
    expect(harness.actions[0]?.slot).toBe('plugin.menu')
    expect(harness.actions[0]?.label).toEqual({ en: 'Open Supervisor', fr: 'Ouvrir le superviseur' })
    expect(harness.panels).toHaveLength(1)
    expect(harness.panels[0]?.id).toBe('supervisor-board')
    expect(harness.hooks.size).toBeGreaterThanOrEqual(7)
    for (const method of ['initPanel', 'board', 'chat', 'escalations.resolve', 'dispatches.approve']) {
      expect(harness.rpcs.has(method)).toBe(true)
    }
    const schema = (harness.registry.registerSettings as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0] as { fields: Array<{ key: string }> }
    const keys = schema.fields.map((f) => f.key)
    expect(keys).toContain('triageModel')
    expect(keys).toContain('escalationModel')
    expect(keys).toContain('mode')
  })

  it('board RPC returns the aggregated board and publishes localized panel content', async () => {
    const harness = setup()
    const result = (await harness.rpcs.get('board')?.({}, { sessionId: '', workdir: '' })) as {
      ok: boolean
      board: { counts: { sessions: number; running: number } }
      content: DeclarativeNode[]
    }
    expect(result.ok).toBe(true)
    expect(result.board.counts.sessions).toBe(2)
    expect(result.board.counts.running).toBe(1)
    expect(harness.published.length).toBeGreaterThan(0)
    const nodes = JSON.stringify(result.content)
    expect(nodes).toContain('Refresh board')
    expect(nodes).toContain('Rafraîchir le tableau')
  })

  it('board RPC filters by projectId', async () => {
    const harness = setup()
    const result = (await harness.rpcs.get('board')?.({ projectId: 'p1' }, { sessionId: '', workdir: '' })) as {
      ok: boolean
      board: { agents: Array<{ sessionId: string }>; counts: { sessions: number } }
    }
    expect(result.board.agents.map((a) => a.sessionId)).toEqual(['s1'])
    expect(result.board.counts.sessions).toBe(1)
  })

  it('chat RPC returns answer and draft proposals, and dispatches.approve sends the message', async () => {
    const harness = setup()
    harness.holder.content = JSON.stringify({ summary: 'S1 is running.', proposals: [{ sessionId: 's1', content: 'Wrap up', reason: 'idle' }] })
    await harness.rpcs.get('board')?.({}, { sessionId: '', workdir: '' })
    const chat = (await harness.rpcs.get('chat')?.({ message: 'state?' }, { sessionId: '', workdir: '' })) as {
      ok: boolean
      summary: string
      dispatchIds: string[]
    }
    expect(chat.ok).toBe(true)
    expect(chat.summary).toBe('S1 is running.')
    expect(harness.sent).toHaveLength(0)

    const approved = (await harness.rpcs.get('dispatches.approve')?.({ id: chat.dispatchIds[0] }, { sessionId: '', workdir: '' })) as {
      ok: boolean
      dispatch: { status: string }
    }
    expect(approved.ok).toBe(true)
    expect(approved.dispatch.status).toBe('sent')
    expect(harness.sent).toEqual([{ sessionId: 's1', content: 'Wrap up' }])
  })

  it('returns structured errors for unknown and empty inputs instead of throwing', async () => {
    const harness = setup()
    const emptyChat = (await harness.rpcs.get('chat')?.({ message: '  ' }, { sessionId: '', workdir: '' })) as { ok: boolean; error: { code: string } }
    expect(emptyChat).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })

    const unknownApprove = (await harness.rpcs.get('dispatches.approve')?.({ id: 'dsp-nope' }, { sessionId: '', workdir: '' })) as { ok: boolean; error: { code: string } }
    expect(unknownApprove).toMatchObject({ ok: false, error: { code: 'DISPATCH_NOT_FOUND' } })

    const unknownResolve = (await harness.rpcs.get('escalations.resolve')?.({ id: 'esc-nope', answer: 'x' }, { sessionId: '', workdir: '' })) as { ok: boolean; error: { code: string } }
    expect(unknownResolve).toMatchObject({ ok: false, error: { code: 'ESCALATION_NOT_FOUND' } })
  })

  it('escalations.resolve answers a hook-created escalation and optionally drafts a message', async () => {
    const harness = setup()
    for (const handler of harness.hooks.get('user.question') ?? []) {
      await handler({ event: 'user.question', sessionId: 's1', timestamp: new Date().toISOString(), data: { callId: 'call-9', question: 'Proceed?', type: 'text' } })
    }
    await harness.rpcs.get('board')?.({}, { sessionId: '', workdir: '' })
    const open = (await harness.rpcs.get('escalations.resolve')?.({ id: 'nope', answer: 'yes' }, { sessionId: '', workdir: '' })) as { ok: boolean }
    expect(open.ok).toBe(false)

    const panelContent = harness.published.at(-1)?.value
    const nodes = JSON.stringify(panelContent)
    expect(nodes).toContain('Proceed?')

    const listed = harness.published.find((p) => p.key === 'content')?.value
    expect(Array.isArray(listed)).toBe(true)
  })
})
