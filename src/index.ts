import { join } from 'node:path'
import { SupervisorAudit } from './audit.js'
import { SETTINGS } from './settings.js'
import { SupervisorService } from './supervisor.js'
import {
  buildPanelContent,
  SUPERVISOR_MENU_ACTION_ID,
  SUPERVISOR_PANEL_ID,
  type SupervisorDraftState,
} from './ui.js'
import type {
  DeclarativeNode,
  LocalizedString,
  PluginHookPayload,
  PluginRegistry,
} from './openfox.js'
import type { BoardState, SupervisorApiError } from './types.js'

export * from './types.js'
export * from './settings.js'
export * from './board.js'
export * from './redactor.js'
export * from './llm.js'
export * from './ui.js'
export * from './host.js'
export * from './audit.js'
export * from './supervisor.js'

const HOOK_EVENTS = [
  'workflow.execution.changed',
  'turn.completed',
  'message.created',
  'tool.completed',
  'user.question',
  'user.question.resolved',
  'user.confirmation',
  'user.confirmation.resolved',
] as const

const SUPERVISOR_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6l-8-4Z"/><path d="m9 12 2 2 4-4"/></svg>'

const LABELS = {
  title: { en: 'Supervisor', fr: 'Superviseur' } as LocalizedString,
  open: { en: 'Open Supervisor', fr: 'Ouvrir le superviseur' } as LocalizedString,
}

let activeService: SupervisorService | null = null
let activeAudit: SupervisorAudit | null = null

export function deactivate(): void {
  activeService?.dispose()
  activeService = null
  activeAudit?.close()
  activeAudit = null
}

export function register(registry: PluginRegistry): void {
  const { context } = registry
  const audit = new SupervisorAudit(context.runtime.configDirectory, 'supervisor-audit.db')
  const service = new SupervisorService({ context, audit })
  activeService = service
  activeAudit = audit

  registry.registerSettings(SETTINGS)

  const drafts: SupervisorDraftState = { chatInput: '', resolveInputs: {} }
  let lastAnswer: string | undefined
  let lastError: string | undefined

  const publish = (board: BoardState): void => {
    context.publish(SUPERVISOR_PANEL_ID, 'content', buildPanelContent(board, drafts, lastAnswer, lastError))
  }
  service.setOnBoardUpdated(publish)

  const errorContent = (message: string): DeclarativeNode[] => {
    const board = service.getBoard()
    lastError = message
    return board ? buildPanelContent(board, drafts, lastAnswer, lastError) : []
  }

  const failure = (code: string, message: string): { ok: false; error: SupervisorApiError } => ({
    ok: false,
    error: { code, message },
  })

  registry.registerHook('turn.completed', async () => {
    service.scheduleTick()
  })
  for (const event of HOOK_EVENTS) {
    if (event === 'turn.completed') continue
    registry.registerHook(event, async (payload: PluginHookPayload) => {
      await service.onHook(payload)
    })
  }

  registry.registerUiAction({
    id: SUPERVISOR_MENU_ACTION_ID,
    slot: 'plugin.menu',
    label: LABELS.open,
    icon: SUPERVISOR_ICON_SVG,
    tooltip: LABELS.open,
    onActivate: { kind: 'rpc', method: 'board' },
  })

  registry.registerUiPanel({
    id: SUPERVISOR_PANEL_ID,
    title: LABELS.title,
    size: 'full',
    kind: 'declarative',
    content: [],
  })

  const collectBoard = async (projectId: string | undefined): Promise<BoardState> => {
    const board = await service.refresh()
    if (!projectId) return board
    const agents = board.agents.filter((a) => a.projectId === projectId)
    const sessionIds = new Set(agents.map((a) => a.sessionId))
    return {
      ...board,
      agents,
      projects: board.projects.filter((p) => p.projectId === projectId),
      findings: board.findings.filter((f) => f.sessionIds.some((id) => sessionIds.has(id))),
      escalations: board.escalations.filter((e) => sessionIds.has(e.sessionId)),
      dispatches: board.dispatches.filter((d) => sessionIds.has(d.sessionId)),
      counts: {
        ...board.counts,
        sessions: agents.length,
        running: agents.filter((a) => a.isRunning).length,
        waiting: agents.filter((a) => a.waitingForUser).length,
        subAgents: agents.filter((a) => a.activeSubAgent !== null).length,
        openEscalations: board.escalations.filter((e) => sessionIds.has(e.sessionId)).length,
        draftDispatches: board.dispatches.filter((d) => sessionIds.has(d.sessionId)).length,
        findings: board.findings.filter((f) => f.sessionIds.some((id) => sessionIds.has(id))).length,
      },
    }
  }

  registry.registerRpc('initPanel', async (_params) => {
    try {
      const board = await collectBoard(undefined)
      lastError = undefined
      return { content: buildPanelContent(board, drafts, lastAnswer, undefined) }
    } catch (error) {
      return { content: errorContent(error instanceof Error ? error.message : String(error)) }
    }
  })

  registry.registerRpc('board', async (params) => {
    try {
      const projectId = typeof params['projectId'] === 'string' ? params['projectId'] : undefined
      const board = await collectBoard(projectId)
      lastError = undefined
      const content = buildPanelContent(board, drafts, lastAnswer, undefined)
      return { ok: true, board, content }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        error: { code: 'BOARD_FAILED', message },
        content: errorContent(message),
      }
    }
  })

  registry.registerRpc('setChatDraft', async (params) => {
    const value = typeof params['value'] === 'string' ? params['value'] : ''
    drafts.chatInput = value
    return { ok: true }
  })

  registry.registerRpc('setResolveDraft', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : ''
    const value = typeof params['value'] === 'string' ? params['value'] : ''
    if (!id) return { ok: false, error: { code: 'INVALID_INPUT', message: 'id is required' } }
    drafts.resolveInputs[id] = value
    return { ok: true }
  })

  registry.registerRpc('chat', async (params) => {
    const message = typeof params['message'] === 'string' ? params['message'] : drafts.chatInput
    try {
      const result = await service.chat(message)
      if (result.ok === false) {
        lastError = result.error.message
        return result
      }
      lastAnswer = result.summary
      lastError = undefined
      drafts.chatInput = ''
      const board = service.getBoard()
      if (board) publish(board)
      return { ...result }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return failure('CHAT_FAILED', msg)
    }
  })

  registry.registerRpc('escalations.resolve', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : ''
    if (!id) return failure('INVALID_INPUT', 'id is required')
    const answer = typeof params['answer'] === 'string' ? params['answer'] : undefined
    const approved = typeof params['approved'] === 'boolean' ? params['approved'] : undefined
    const alwaysAllow = typeof params['alwaysAllow'] === 'boolean' ? params['alwaysAllow'] : undefined
    const message =
      typeof params['message'] === 'string'
        ? params['message']
        : (drafts.resolveInputs[id] ?? undefined)
    const result = await service.resolveEscalation(id, {
      ...(answer !== undefined ? { answer } : {}),
      ...(approved !== undefined ? { approved } : {}),
      ...(alwaysAllow !== undefined ? { alwaysAllow } : {}),
      ...(message !== undefined && message.trim() ? { message } : {}),
    })
    if (result.ok === false) {
      lastError = result.error.message
      return result
    }
    delete drafts.resolveInputs[id]
    lastError = undefined
    const board = await service.refresh().catch(() => service.getBoard())
    if (board) publish(board)
    return {
      ok: true,
      escalation: result.escalation,
      ...(result.dispatchId ? { dispatchId: result.dispatchId } : {}),
      ...(result.sent === true ? { sent: true } : {}),
    }
  })

  registry.registerRpc('dispatches.approve', async (params) => {
    const id = typeof params['id'] === 'string' ? params['id'] : ''
    if (!id) return failure('INVALID_INPUT', 'id is required')
    const result = await service.approveDispatch(id)
    if (result.ok === false) {
      lastError = result.error.message
      return result
    }
    lastError = undefined
    const board = await service.refresh().catch(() => service.getBoard())
    if (board) publish(board)
    return { ok: true, dispatch: result.dispatch }
  })

  context.logger.info('Supervisor plugin registered', {
    panel: SUPERVISOR_PANEL_ID,
    auditDir: join(context.runtime.configDirectory, 'plugins', 'openfox-supervisor'),
  })
}
