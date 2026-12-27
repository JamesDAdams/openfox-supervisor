import { describe, expect, it, vi } from 'vitest'
import { callLlmTurn, extractJsonBlock, parseTurnOutput, resolveLlmConfig } from './llm.js'

const config = { providerId: 'prov1', baseUrl: 'https://llm.example/v1', model: 'triage-model', apiKey: 'sk-test-secret' }

function responseWith(content: string) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

describe('callLlmTurn', () => {
  it('parses a valid JSON output on first try', async () => {
    const fetchImpl = vi.fn(async () =>
      responseWith(
        JSON.stringify({ summary: 'one running', proposals: [{ sessionId: 's1', content: 'keep going', reason: 'idle' }] }),
      ),
    ) as unknown as typeof fetch

    const result = await callLlmTurn({ config, system: 'sys', user: 'state', fetchImpl })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.attempts).toBe(1)
      expect(result.output.summary).toBe('one running')
      expect(result.output.proposals[0]?.sessionId).toBe('s1')
    }
  })

  it('retries once on invalid output then falls back to a typed error', async () => {
    const fetchImpl = vi.fn(async () => responseWith('not json at all')) as unknown as typeof fetch
    const result = await callLlmTurn({ config, system: 'sys', user: 'state', fetchImpl })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.attempts).toBe(2)
      expect(result.error.code).toBe('LLM_OUTPUT_INVALID')
    }
    expect((fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(2)
  })

  it('does not put secrets in the outbound payload', async () => {
    const bodies: string[] = []
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      return responseWith(JSON.stringify({ summary: 'ok', proposals: [] }))
    }) as unknown as typeof fetch
    await callLlmTurn({ config, system: 'sys', user: '[redacted] state', fetchImpl })
    const body = bodies[0] ?? ''
    expect(body).not.toContain('sk-test-secret')
    expect(body).toContain('triage-model')
  })

  it('returns LLM_REQUEST_FAILED on HTTP error', async () => {
    const fetchImpl = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch
    const result = await callLlmTurn({ config, system: 'sys', user: 'state', fetchImpl })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('LLM_REQUEST_FAILED')
  })
})

describe('parseTurnOutput / extractJsonBlock', () => {
  it('extracts a fenced JSON block', () => {
    const parsed = extractJsonBlock('```json\n{"summary":"hi","proposals":[]}\n```')
    expect(parseTurnOutput(parsed)).toEqual({ summary: 'hi', proposals: [] })
  })

  it('rejects a missing summary', () => {
    expect(parseTurnOutput({ proposals: [] })).toBeNull()
  })
})

describe('resolveLlmConfig profiles', () => {
  const host = {
    defaultModelSelection: 'prov1/default-model',
    providers: [{ id: 'prov1', url: 'https://llm.example/v1', apiKey: 'k', models: [{ id: 'm1' }] }],
  }

  it('uses the triage model for triage profile', () => {
    const cfg = resolveLlmConfig(host, { triageModel: 'fast', escalationModel: 'smart', providerId: '' }, 'triage')
    expect(cfg.model).toBe('fast')
  })

  it('uses the escalation model for escalation profile and falls back to triage', () => {
    expect(resolveLlmConfig(host, { triageModel: 'fast', escalationModel: 'smart', providerId: '' }, 'escalation').model).toBe('smart')
    expect(resolveLlmConfig(host, { triageModel: 'fast', escalationModel: '', providerId: '' }, 'escalation').model).toBe('fast')
  })
})
