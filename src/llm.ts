import { z } from 'zod'
import type { SupervisorApiError } from './types.js'

export class SupervisorError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'SupervisorError'
  }
}

export interface HostProviderLite {
  id: string
  name?: string
  url: string
  apiKey?: string
  transportAdapter?: string
  models?: Array<{ id: string }>
}

export interface HostConfigLite {
  activeProviderId?: string
  defaultModelSelection?: string
  providers?: HostProviderLite[]
}

export interface ResolvedLlmConfig {
  providerId: string
  baseUrl: string
  model: string
  apiKey?: string
}

export interface LlmProfileSettings {
  triageModel: string
  escalationModel: string
  providerId: string
}

export type LlmProfile = 'triage' | 'escalation'

function parseSelection(selection: string | undefined): { providerId?: string; model?: string } {
  if (!selection) return {}
  const slash = selection.indexOf('/')
  if (slash === -1) return { providerId: selection }
  return {
    providerId: selection.slice(0, slash),
    model: selection.slice(slash + 1),
  }
}

export function resolveLlmConfig(
  hostConfig: HostConfigLite,
  settings: LlmProfileSettings,
  profile: LlmProfile,
): ResolvedLlmConfig {
  const providers = hostConfig.providers ?? []
  const selection = parseSelection(hostConfig.defaultModelSelection)
  const providerId = settings.providerId || selection.providerId || hostConfig.activeProviderId || ''
  const provider = providers.find((p) => p.id === providerId) ?? providers.find((p) => p.id === hostConfig.activeProviderId) ?? providers[0]
  if (!provider) {
    throw new SupervisorError('No LLM provider configured in OpenFox', 'LLM_NOT_CONFIGURED')
  }
  const model =
    profile === 'escalation'
      ? settings.escalationModel || settings.triageModel || selection.model || provider.models?.[0]?.id || ''
      : settings.triageModel || selection.model || provider.models?.[0]?.id || ''
  if (!model) {
    throw new SupervisorError('No supervisor model configured', 'LLM_MODEL_MISSING')
  }
  const baseUrl = provider.url.replace(/\/+$/, '')
  if (!baseUrl) {
    throw new SupervisorError(`Provider "${provider.name ?? provider.id}" has no URL`, 'LLM_URL_MISSING')
  }
  return {
    providerId: provider.id,
    baseUrl,
    model,
    ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
  }
}

export const supervisorTurnOutputSchema = z.object({
  summary: z.string().min(1),
  proposals: z
    .array(
      z.object({
        sessionId: z.string().min(1),
        content: z.string().min(1),
        reason: z.string().optional(),
      }),
    )
    .default([]),
})

export type ParsedTurnOutput = {
  summary: string
  proposals: Array<{ sessionId: string; content: string; reason: string }>
}

export function parseTurnOutput(raw: unknown): ParsedTurnOutput | null {
  const parsed = supervisorTurnOutputSchema.safeParse(raw)
  if (!parsed.success) return null
  return {
    summary: parsed.data.summary,
    proposals: parsed.data.proposals.map((p) => ({
      sessionId: p.sessionId,
      content: p.content,
      reason: p.reason ?? '',
    })),
  }
}

export function extractJsonBlock(content: string): unknown {
  const trimmed = content.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as unknown
  } catch {
    return null
  }
}

export interface CallLlmTurnOptions {
  config: ResolvedLlmConfig
  system: string
  user: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  /** Total attempts = 1 + maxRetries (default 1 retry). */
  maxRetries?: number
}

export type CallLlmTurnResult =
  | { ok: true; output: ParsedTurnOutput; raw: string; attempts: number }
  | { ok: false; error: SupervisorApiError; attempts: number }

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function readResponseContent(body: unknown): string | null {
  if (!isObject(body)) return null
  const choices = body['choices']
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0]
    if (isObject(first)) {
      const message = first['message']
      if (isObject(message) && typeof message['content'] === 'string') return message['content']
    }
  }
  if (typeof body['output_text'] === 'string') return body['output_text']
  if (typeof body['content'] === 'string') return body['content']
  return null
}

export async function callLlmTurn(options: CallLlmTurnOptions): Promise<CallLlmTurnResult> {
  const { config, system, user } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const maxRetries = options.maxRetries ?? 1
  const attempts = 1 + maxRetries
  let lastError: SupervisorApiError = { code: 'LLM_REQUEST_FAILED', message: 'LLM call failed' }
  let lastRaw = ''

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (config.apiKey) headers['authorization'] = `Bearer ${config.apiKey}`
      const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          temperature: 0,
          stream: false,
        }),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!res.ok) {
        lastError = { code: 'LLM_REQUEST_FAILED', message: `LLM HTTP ${res.status}` }
        return { ok: false, error: lastError, attempts: attempt }
      }
      const body = (await res.json().catch(() => null)) as unknown
      const content = readResponseContent(body)
      if (content === null) {
        lastError = { code: 'LLM_EMPTY_RESPONSE', message: 'LLM response had no text content' }
        continue
      }
      lastRaw = content
      const parsed = parseTurnOutput(extractJsonBlock(content))
      if (parsed) return { ok: true, output: parsed, raw: content, attempts: attempt }
      lastError = { code: 'LLM_OUTPUT_INVALID', message: 'LLM output did not match the supervisor schema' }
    } catch (error) {
      lastError = {
        code: 'LLM_REQUEST_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
      return { ok: false, error: lastError, attempts: attempt }
    }
  }
  return { ok: false, error: { ...lastError, message: lastRaw ? `${lastError.message}` : lastError.message }, attempts }
}

export const SUPERVISOR_SYSTEM_PROMPT = [
  'You are the Supervisor of a multi-project coding workspace.',
  'You receive a compact deterministic board of every session, agent and sub-agent, plus detected findings.',
  'Never invent session ids or runtime facts beyond the board.',
  'Answer in the language of the user message. Be concise.',
  'Return ONLY a JSON object with this exact shape:',
  '{"summary":"short answer or synthesis","proposals":[{"sessionId":"<id from the board>","content":"message to send to that session","reason":"why"}]}',
  'Proposals are optional. When nothing should be sent to an agent, return an empty proposals array.',
  'Only propose a message for a session id that exists in the board.',
].join('\n')

export const CHAT_GUIDANCE =
  'The user is discussing with you. Answer their question about the board. Propose agent messages only when useful.'
