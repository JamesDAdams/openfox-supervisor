import { randomUUID } from 'node:crypto'
import { buildBoard } from './board.js'
import { buildCompactBoard, capPrompt } from './compact.js'
import { redact } from './redactor.js'
import { parseSettings, type SupervisorSettings } from './settings.js'
import {
  CHAT_GUIDANCE,
  callLlmTurn,
  extractJsonBlock,
  resolveLlmConfig,
  SUPERVISOR_SYSTEM_PROMPT,
  SupervisorError,
} from './llm.js'
import {
  buildSessionInputs,
  defaultDbPath,
  discoverServer,
  HostClient,
  readSessionActivity,
  type ServerHandleInfo,
} from './host.js'
import type { SupervisorAudit } from './audit.js'
import type { PluginContext, PluginHookPayload, PluginSettingValue } from './openfox.js'
import type {
  BoardState,
  DispatchDraft,
  EscalationItem,
  SupervisorApiError,
  SupervisorTurnProposal,
} from './types.js'

export interface ChatResult {
  ok: true
  summary: string
  proposals: SupervisorTurnProposal[]
  dispatchIds: string[]
  fallback: boolean
  warning?: SupervisorApiError
}

export interface ChatFailure {
  ok: false
  error: SupervisorApiError
}

export interface ResolveInput {
  answer?: string
  approved?: boolean
  alwaysAllow?: boolean
  message?: string
}

export interface ApproveResult {
  ok: true
  dispatch: DispatchDraft
}

export interface SupervisorServiceOptions {
  context: PluginContext
  audit: SupervisorAudit
  now?: () => number
  fetchImpl?: typeof fetch
  discover?: (configDirectory: string, mode: 'production' | 'development') => Promise<ServerHandleInfo | null>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export class SupervisorService {
  private readonly context: PluginContext
  private readonly audit: SupervisorAudit
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly discover: (configDirectory: string, mode: 'production' | 'development') => Promise<ServerHandleInfo | null>

  private escalations = new Map<string, EscalationItem>()
  private dispatches = new Map<string, DispatchDraft>()
  private board: BoardState | null = null
  private lastTickAt: string | null = null
  private tickTimer: ReturnType<typeof setTimeout> | null = null
  private hostClient: HostClient | null = null
  private onBoardUpdated: ((board: BoardState) => void) | undefined

  constructor(options: SupervisorServiceOptions) {
    this.context = options.context
    this.audit = options.audit
    this.now = options.now ?? Date.now
    this.fetchImpl = options.fetchImpl ?? fetch
    this.discover = options.discover ?? discoverServer
  }

  setOnBoardUpdated(listener: ((board: BoardState) => void) | undefined): void {
    this.onBoardUpdated = listener
  }

  getBoard(): BoardState | null {
    return this.board
  }

  getLastTickAt(): string | null {
    return this.lastTickAt
  }

  getEscalations(): EscalationItem[] {
    return [...this.escalations.values()]
  }

  getDispatches(): DispatchDraft[] {
    return [...this.dispatches.values()]
  }

  settings(): SupervisorSettings {
    return parseSettings(this.context.settings() as Record<string, PluginSettingValue>)
  }

  private async host(): Promise<HostClient> {
    if (this.hostClient) return this.hostClient
    const info = await this.discover(this.context.runtime.configDirectory, this.context.runtime.mode)
    if (!info) {
      throw new SupervisorError('OpenFox host server is unreachable', 'HOST_UNREACHABLE')
    }
    this.hostClient = new HostClient(info, this.fetchImpl)
    return this.hostClient
  }

  resetHost(): void {
    this.hostClient = null
  }

  private dbPath(): string {
    const envPath = process.env['OPENFOX_DB_PATH']
    if (envPath && envPath !== './openfox.db') return envPath
    return defaultDbPath(this.context.runtime.configDirectory, this.context.runtime.mode)
  }

  async refresh(): Promise<BoardState> {
    const host = await this.host()
    const [projects, sessions] = await Promise.all([
      host.listProjects(),
      host.listSessions(),
    ])
    const activity = readSessionActivity(this.dbPath())
    const settings = this.settings()
    const snapshotSessions = buildSessionInputs(projects, sessions, activity).map((s) => ({
      ...s,
      projectName: s.projectName || projects.find((p) => p.id === s.projectId)?.name || s.projectId,
    }))
    const now = this.now()
    const board = buildBoard(
      {
        projects: projects.map((p) => ({ id: p.id, name: p.name, workdir: p.workdir })),
        sessions: snapshotSessions,
      },
      {
        now,
        idleTimeoutMs: settings.idleTimeoutMs,
        escalations: [...this.escalations.values()],
        dispatches: [...this.dispatches.values()],
      },
    )
    this.board = board
    this.lastTickAt = new Date(now).toISOString()
    this.audit.record('tick.completed', {
      sessions: board.counts.sessions,
      findings: board.counts.findings,
      openEscalations: board.counts.openEscalations,
      draftDispatches: board.counts.draftDispatches,
    })
    this.onBoardUpdated?.(board)
    return board
  }

  /** Debounced tick, triggered by EventStore-backed hooks. */
  scheduleTick(): void {
    if (this.tickTimer) return
    const delay = this.settings().tickDebounceMs
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null
      void this.refresh().catch((error) => {
        this.context.logger.debug('Supervisor tick failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }, delay)
    if (typeof this.tickTimer.unref === 'function') this.tickTimer.unref()
  }

  async onHook(payload: PluginHookPayload): Promise<void> {
    const data = payload.data
    switch (payload.event) {
      case 'user.question': {
        this.createEscalation('question', payload.sessionId, data)
        break
      }
      case 'user.question.resolved': {
        this.closeEscalationByCallId(typeof data['callId'] === 'string' ? data['callId'] : '', 'question', data)
        break
      }
      case 'user.confirmation': {
        this.createEscalation('confirmation', payload.sessionId, data)
        break
      }
      case 'user.confirmation.resolved': {
        this.closeEscalationByCallId(typeof data['callId'] === 'string' ? data['callId'] : '', 'confirmation', data)
        break
      }
      default:
        break
    }
    this.scheduleTick()
  }

  private createEscalation(
    kind: 'question' | 'confirmation',
    sessionId: string,
    data: Record<string, unknown>,
  ): void {
    const callId = str(data['callId'])
    if (!callId) return
    for (const existing of this.escalations.values()) {
      if (existing.callId === callId && existing.status === 'open') return
    }
    const prompt =
      kind === 'question'
        ? str(data['question']) ?? 'Agent is asking a question'
        : `${str(data['tool']) ?? 'tool'} requires confirmation${str(data['reason']) ? ` (${str(data['reason'])})` : ''}`
    const id = `esc-${randomUUID()}`
    const tool = str(data['tool'])
    const reason = str(data['reason'])
    const item: EscalationItem = {
      id,
      kind,
      sessionId,
      callId,
      prompt,
      status: 'open',
      createdAt: new Date(this.now()).toISOString(),
      ...(Array.isArray(data['paths'])
        ? { paths: (data['paths'] as unknown[]).filter((p): p is string => typeof p === 'string') }
        : {}),
      ...(tool !== undefined ? { tool } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
    this.escalations.set(id, item)
    this.audit.record('escalation.created', { id, kind, sessionId, callId })
    this.context.notify({
      title: kind === 'question'
        ? { en: 'Supervisor: agent question', fr: 'Superviseur : question d’un agent' }
        : { en: 'Supervisor: confirmation needed', fr: 'Superviseur : confirmation requise' },
      body: { en: prompt, fr: prompt },
      level: kind === 'question' ? 'info' : 'warning',
    })
  }

  private closeEscalationByCallId(
    callId: string,
    kind: 'question' | 'confirmation',
    data: Record<string, unknown>,
  ): void {
    if (!callId) return
    for (const item of this.escalations.values()) {
      if (item.callId !== callId || item.status !== 'open') continue
      if (item.kind !== kind) continue
      item.status = 'resolved'
      item.resolvedAt = new Date(this.now()).toISOString()
      const answer =
        typeof data['answer'] === 'string'
          ? data['answer']
          : typeof data['approved'] === 'boolean'
            ? String(data['approved'])
            : undefined
      if (answer !== undefined) item.answer = answer
      this.audit.record('escalation.resolved', { id: item.id, by: 'external', callId })
    }
  }

  private deterministicSummary(board: BoardState): string {
    const { counts } = board
    const parts = [
      `${counts.sessions} session(s) across ${board.projects.length} project(s)`,
      `${counts.running} running`,
      `${counts.waiting} waiting for the user`,
      `${counts.subAgents} sub-agent(s) active`,
      `${counts.findings} finding(s)`,
      `${counts.openEscalations} open escalation(s)`,
    ]
    return `${parts.join(', ')}.`
  }

  private buildUserPrompt(board: BoardState, settings: SupervisorSettings, message: string): string {
    const compact = buildCompactBoard(board)
    const workdirs = settings.maskWorkdirPaths ? board.projects.map((p) => p.workdir) : []
    const safeBoard = redact(JSON.stringify(compact), { workdirs })
    const safeMessage = redact(message, { workdirs })
    const raw = [
      `<board>${safeBoard}</board>`,
      `<user_message>${safeMessage}</user_message>`,
      CHAT_GUIDANCE,
    ].join('\n')
    return capPrompt(raw, settings.maxPromptChars)
  }

  async chat(rawMessage: string): Promise<ChatResult | ChatFailure> {
    const message = rawMessage.trim()
    if (!message) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'message is required' } }
    }
    const board = this.board ?? (await this.refresh())
    const settings = this.settings()
    const auditBase = { messageLength: message.length, boardSessions: board.counts.sessions }

    try {
      const host = await this.host()
      const hostConfig = await host.getConfig()
      const config = resolveLlmConfig(hostConfig, settings, 'triage')
      const result = await callLlmTurn({
        config,
        system: SUPERVISOR_SYSTEM_PROMPT,
        user: this.buildUserPrompt(board, settings, message),
        fetchImpl: this.fetchImpl,
      })

      if (!result.ok) {
        const summary = this.deterministicSummary(board)
        this.audit.record('chat.turn', { ...auditBase, fallback: true, error: result.error.code })
        return {
          ok: true,
          summary,
          proposals: [],
          dispatchIds: [],
          fallback: true,
          warning: result.error,
        }
      }

      const validSessionIds = new Set(board.agents.map((a) => a.sessionId))
      const proposals = result.output.proposals.filter((p) => validSessionIds.has(p.sessionId))
      const dispatchIds: string[] = []
      for (const proposal of proposals) {
        const dispatch = this.createDispatch(proposal.sessionId, proposal.content, proposal.reason || 'supervisor proposal')
        dispatchIds.push(dispatch.id)
        if (settings.mode === 'auto_dispatch') {
          await this.sendDispatch(dispatch.id).catch(() => undefined)
        }
      }
      this.audit.record('chat.turn', {
        ...auditBase,
        fallback: false,
        proposals: proposals.length,
        attempts: result.attempts,
      })
      return {
        ok: true,
        summary: result.output.summary,
        proposals,
        dispatchIds,
        fallback: false,
      }
    } catch (error) {
      const apiError: SupervisorApiError =
        error instanceof SupervisorError
          ? { code: error.code, message: error.message }
          : { code: 'LLM_REQUEST_FAILED', message: error instanceof Error ? error.message : String(error) }
      const summary = this.deterministicSummary(board)
      this.audit.record('chat.turn', { ...auditBase, fallback: true, error: apiError.code })
      return { ok: true, summary, proposals: [], dispatchIds: [], fallback: true, warning: apiError }
    }
  }

  private createDispatch(sessionId: string, content: string, reason: string): DispatchDraft {
    const id = `dsp-${randomUUID()}`
    const draft: DispatchDraft = {
      id,
      sessionId,
      content,
      reason,
      status: 'draft',
      createdAt: new Date(this.now()).toISOString(),
    }
    this.dispatches.set(id, draft)
    return draft
  }

  private async sendDispatch(id: string): Promise<DispatchDraft> {
    const dispatch = this.dispatches.get(id)
    if (!dispatch) throw new SupervisorError(`Dispatch ${id} not found`, 'DISPATCH_NOT_FOUND')
    if (dispatch.status === 'sent') throw new SupervisorError(`Dispatch ${id} was already sent`, 'DISPATCH_ALREADY_SENT')
    const host = await this.host()
    await host.sendMessage(dispatch.sessionId, dispatch.content)
    dispatch.status = 'sent'
    dispatch.sentAt = new Date(this.now()).toISOString()
    this.audit.record('message.dispatched', {
      id: dispatch.id,
      sessionId: dispatch.sessionId,
      chars: dispatch.content.length,
    })
    return dispatch
  }

  async approveDispatch(rawId: string): Promise<ApproveResult | ChatFailure> {
    const id = rawId.trim()
    if (!id) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'dispatch id is required' } }
    }
    const dispatch = this.dispatches.get(id)
    if (!dispatch) {
      return { ok: false, error: { code: 'DISPATCH_NOT_FOUND', message: `Dispatch ${id} not found` } }
    }
    try {
      const sent = await this.sendDispatch(id)
      return { ok: true, dispatch: sent }
    } catch (error) {
      if (error instanceof SupervisorError) {
        return { ok: false, error: { code: error.code, message: error.message } }
      }
      this.resetHost()
      return {
        ok: false,
        error: {
          code: 'DISPATCH_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  async resolveEscalation(rawId: string, input: ResolveInput): Promise<
    | { ok: true; escalation: EscalationItem; dispatchId?: string; sent?: boolean }
    | ChatFailure
  > {
    const id = rawId.trim()
    if (!id) return { ok: false, error: { code: 'INVALID_INPUT', message: 'escalation id is required' } }
    const escalation = this.escalations.get(id)
    if (!escalation) {
      return { ok: false, error: { code: 'ESCALATION_NOT_FOUND', message: `Escalation ${id} not found` } }
    }
    if (escalation.status !== 'open') {
      return { ok: false, error: { code: 'ESCALATION_ALREADY_RESOLVED', message: `Escalation ${id} is already resolved` } }
    }

    const interactions = this.context.interactions
    if (escalation.kind === 'question') {
      if (input.answer === undefined) {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'answer is required for a question escalation' } }
      }
      if (interactions) {
        interactions.answerQuestion(escalation.callId, input.answer, false)
      }
      escalation.answer = input.answer
    } else {
      const approved = input.approved === true
      if (input.approved === undefined) {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'approved is required for a confirmation escalation' } }
      }
      if (interactions) {
        interactions.confirmPath(escalation.callId, approved, input.alwaysAllow === true)
      }
      escalation.answer = String(approved)
    }

    escalation.status = 'resolved'
    escalation.resolvedAt = new Date(this.now()).toISOString()
    this.audit.record('escalation.resolved', { id: escalation.id, by: 'user', callId: escalation.callId })

    if (input.message && input.message.trim()) {
      const draft = this.createDispatch(escalation.sessionId, input.message.trim(), `escalation ${escalation.id}`)
      if (this.settings().mode === 'auto_dispatch') {
        const sent = await this.sendDispatch(draft.id).catch(() => undefined)
        return {
          ok: true,
          escalation,
          dispatchId: draft.id,
          ...(sent?.status === 'sent' ? { sent: true } : {}),
        }
      }
      return { ok: true, escalation, dispatchId: draft.id }
    }
    return { ok: true, escalation }
  }

  dispose(): void {
    if (this.tickTimer) {
      clearTimeout(this.tickTimer)
      this.tickTimer = null
    }
  }
}

export function isChatFailure(result: unknown): result is ChatFailure {
  return isRecord(result) && result['ok'] === false
}

export { extractJsonBlock }
