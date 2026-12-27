import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SupervisorAudit } from './audit.js'
import { SupervisorService } from './supervisor.js'
import type { PluginContext, PluginSettingValue } from './openfox.js'

const NOW = Date.parse('2026-01-01T12:00:00.000Z')

interface Recorded {
  notified: Array<{ level?: string; title: unknown }>
  published: Array<{ panelId: string | undefined; key: string; value: unknown }>
  answerQuestion: ReturnType<typeof vi.fn>
  confirmPath: ReturnType<typeof vi.fn>
}

function makeContext(configDirectory: string, settings: Record<string, PluginSettingValue> = {}): { context: PluginContext; recorded: Recorded } {
  const recorded: Recorded = {
    notified: [],
    published: [],
    answerQuestion: vi.fn(() => true),
    confirmPath: vi.fn(() => true),
  }
  const context: PluginContext = {
    id: 'openfox-supervisor',
    version: '0.1.0',
    runtime: { mode: 'development', configDirectory },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: { get: () => undefined, set: vi.fn() },
    interactions: {
      answerQuestion: recorded.answerQuestion,
      confirmPath: recorded.confirmPath,
      resumeWorkflow: vi.fn(() => true),
      getSessionSummary: () => null,
    },
    settings: () => settings,
    notify: (request) => {
      recorded.notified.push({ ...(request.level ? { level: request.level } : {}), title: request.title })
    },
    publish: (panelId, key, value) => {
      recorded.published.push({ panelId, key, value })
    },
  }
  return { context, recorded }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

interface HarnessOptions {
  sessions?: Array<Record<string, unknown>>
  settings?: Record<string, PluginSettingValue>
  llmContent?: string
  hostUrl?: string
}

function makeService(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-test-'))
  const { context, recorded } = makeContext(dir, options.settings ?? {})
  const audit = new SupervisorAudit(dir, 'audit.db')
  const bodies: Array<{ url: string; body: unknown }> = []
  const sent: Array<{ sessionId: string; content: string }> = []
  const sessions = options.sessions ?? [
    {
      id: 's1',
      projectId: 'p1',
      workdir: '/repo/a',
      title: 'Alpha',
      mode: 'builder',
      phase: 'build',
      isRunning: true,
      updatedAt: new Date(NOW - 60_000).toISOString(),
    },
  ]
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
    bodies.push({ url, body })
    if (url.endsWith('/api/projects')) {
      return jsonResponse({ projects: [{ id: 'p1', name: 'Project One', workdir: '/repo/a' }] })
    }
    if (url.endsWith('/api/sessions')) return jsonResponse({ sessions })
    if (url.endsWith('/api/config')) {
      return jsonResponse({
        activeProviderId: 'prov1',
        defaultModelSelection: 'prov1/default-model',
        providers: [{ id: 'prov1', name: 'Test', url: 'https://llm.example/v1', apiKey: 'sk-secret', models: [{ id: 'default-model' }] }],
      })
    }
    if (url.includes('/message')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { content?: string }
      const sessionId = url.split('/api/sessions/')[1]?.split('/')[0] ?? ''
      sent.push({ sessionId, content: parsed.content ?? '' })
      return jsonResponse({ success: true })
    }
    if (url.endsWith('/chat/completions')) {
      return jsonResponse({
        choices: [{ message: { content: options.llmContent ?? JSON.stringify({ summary: 'ok', proposals: [] }) } }],
      })
    }
    return jsonResponse({}, 404)
  }) as unknown as typeof fetch

  const service = new SupervisorService({
    context,
    audit,
    now: () => NOW,
    fetchImpl,
    discover: async () => ({ url: options.hostUrl ?? 'http://host', token: null }),
  })
  return { service, audit, recorded, bodies, sent, dir }
}

const cleanups: Array<() => void> = []

describe('SupervisorService', () => {
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
  })

  it('refreshes a deterministic board from host endpoints', async () => {
    const { service, dir } = makeService()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const board = await service.refresh()
    expect(board.counts.sessions).toBe(1)
    expect(board.counts.running).toBe(1)
    expect(board.projects[0]?.name).toBe('Project One')
  })

  it('creates an escalation from a user.question hook and notifies', async () => {
    const { service, recorded, dir } = makeService()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    await service.onHook({
      event: 'user.question',
      sessionId: 's1',
      timestamp: new Date(NOW).toISOString(),
      data: { callId: 'call-1', question: 'Which branch?', type: 'text' },
    })
    const items = service.getEscalations()
    expect(items).toHaveLength(1)
    expect(items[0]?.kind).toBe('question')
    expect(recorded.notified).toHaveLength(1)
  })

  it('resolves an escalation once and rejects unknown or double ids as structured errors', async () => {
    const { service, recorded, dir } = makeService()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    await service.onHook({
      event: 'user.question',
      sessionId: 's1',
      timestamp: new Date(NOW).toISOString(),
      data: { callId: 'call-1', question: 'Which branch?', type: 'text' },
    })
    const id = service.getEscalations()[0]?.id ?? ''
    const resolved = await service.resolveEscalation(id, { answer: 'develop' })
    expect(resolved.ok).toBe(true)
    expect(recorded.answerQuestion).toHaveBeenCalledWith('call-1', 'develop', false)

    const again = await service.resolveEscalation(id, { answer: 'main' })
    expect(again).toMatchObject({ ok: false, error: { code: 'ESCALATION_ALREADY_RESOLVED' } })

    const unknown = await service.resolveEscalation('esc-unknown', { answer: 'x' })
    expect(unknown).toMatchObject({ ok: false, error: { code: 'ESCALATION_NOT_FOUND' } })
  })

  it('resolves a confirmation escalation through confirmPath', async () => {
    const { service, recorded, dir } = makeService()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    await service.onHook({
      event: 'user.confirmation',
      sessionId: 's1',
      timestamp: new Date(NOW).toISOString(),
      data: { callId: 'call-2', tool: 'run_command', paths: ['/repo/a'], reason: 'dangerous_command' },
    })
    const id = service.getEscalations()[0]?.id ?? ''
    const resolved = await service.resolveEscalation(id, { approved: true, alwaysAllow: true })
    expect(resolved.ok).toBe(true)
    expect(recorded.confirmPath).toHaveBeenCalledWith('call-2', true, true)
  })

  it('keeps chat proposals as drafts in draft_only mode without sending anything', async () => {
    const llmContent = JSON.stringify({
      summary: 'Agent s1 is running fine.',
      proposals: [{ sessionId: 's1', content: 'Please wrap up', reason: 'idle' }],
    })
    const { service, sent, dir } = makeService({ llmContent, settings: { mode: 'draft_only' } })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const result = await service.chat('What is the state?')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.fallback).toBe(false)
      expect(result.dispatchIds).toHaveLength(1)
    }
    expect(sent).toHaveLength(0)
    expect(service.getDispatches()[0]?.status).toBe('draft')

    const approved = await service.approveDispatch(result.ok ? (result.dispatchIds[0] ?? '') : '')
    expect(approved.ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.content).toBe('Please wrap up')
  })

  it('sends proposals immediately in auto_dispatch mode', async () => {
    const llmContent = JSON.stringify({
      summary: 'sent',
      proposals: [{ sessionId: 's1', content: 'Go ahead', reason: 'auto' }],
    })
    const { service, sent, dir } = makeService({ llmContent, settings: { mode: 'auto_dispatch' } })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const result = await service.chat('status?')
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.content).toBe('Go ahead')
  })

  it('falls back to a deterministic summary when the LLM output is invalid', async () => {
    const { service, sent, dir } = makeService({ llmContent: 'this is not json' })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const result = await service.chat('status?')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.fallback).toBe(true)
      expect(result.warning?.code).toBe('LLM_OUTPUT_INVALID')
      expect(result.summary).toContain('1 session(s)')
    }
    expect(sent).toHaveLength(0)
  })

  it('never leaks secrets in the LLM prompt and caps its size', async () => {
    const { service, bodies, dir } = makeService({
      sessions: [
        {
          id: 's1',
          projectId: 'p1',
          workdir: '/repo/a',
          title: 'Usage sk-supersecretkey123456 and Bearer abcdefghijklmnop',
          mode: 'builder',
          phase: 'build',
          isRunning: false,
          updatedAt: new Date(NOW - 60_000).toISOString(),
        },
      ],
      settings: { maxPromptChars: 600 },
    })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    await service.refresh()
    await service.chat('check sk-supersecretkey123456')
    const llmBody = bodies.find((b) => b.url.endsWith('/chat/completions'))
    const serialized = JSON.stringify(llmBody?.body ?? {})
    expect(serialized).not.toContain('sk-supersecretkey123456')
    expect(serialized).not.toContain('Bearer abcdefghijklmnop')
    expect(serialized).not.toContain('/repo/a')
    const userMessage = (llmBody?.body as { messages?: Array<{ content: string }> } | undefined)?.messages?.[1]?.content ?? ''
    expect(userMessage.length).toBeLessThan(900)
  })

  it('rejects an empty chat message with a structured error', async () => {
    const { service, dir } = makeService()
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const result = await service.chat('   ')
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('only proposes dispatch to session ids present in the board', async () => {
    const llmContent = JSON.stringify({
      summary: 's',
      proposals: [
        { sessionId: 's1', content: 'valid', reason: 'r' },
        { sessionId: 'ghost-session', content: 'nope', reason: 'r' },
      ],
    })
    const { service, dir } = makeService({ llmContent })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const result = await service.chat('status')
    if (result.ok) {
      expect(result.proposals.map((p) => p.sessionId)).toEqual(['s1'])
    }
  })
})

describe('SupervisorAudit', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'supervisor-audit-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  })

  it('stores typed audit rows and enforces bounded retention', () => {
    const audit = new SupervisorAudit(dir, 'bound.db')
    for (let i = 0; i < 520; i++) {
      audit.record('tick.completed', { i })
    }
    audit.record('chat.turn', { x: 1 })
    const all = audit.list(undefined, 1000)
    expect(all.length).toBeLessThanOrEqual(501)
    expect(audit.list('chat.turn', 10)).toHaveLength(1)
    audit.close()
  })
})
