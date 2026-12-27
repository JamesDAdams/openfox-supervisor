import type { BoardState, EscalationItem, SupervisorFinding } from './types.js'

export interface CompactBoard {
  generatedAt: string
  counts: BoardState['counts']
  projects: Array<{
    projectId: string
    name: string
    agents: Array<{
      sessionId: string
      title: string
      state: string | null
      phase: string
      running: boolean
      waiting: boolean
      workflowStep: string | null
      idleMinutes: number
      pendingQuestions: Array<{ callId: string; question: string }>
      subAgent: string | null
      editedFiles: string[]
    }>
  }>
  findings: Array<{ kind: string; severity: string; sessionIds: string[]; summary: string }>
  escalations: Array<{ id: string; kind: string; sessionId: string; callId: string; prompt: string }>
}

const MAX_QUESTION_CHARS = 280
const MAX_FILES_PER_AGENT = 20

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function compactEscalation(e: EscalationItem) {
  return {
    id: e.id,
    kind: e.kind,
    sessionId: e.sessionId,
    callId: e.callId,
    prompt: clip(e.prompt, MAX_QUESTION_CHARS),
  }
}

function compactFinding(f: SupervisorFinding) {
  return { kind: f.kind, severity: f.severity, sessionIds: f.sessionIds, summary: clip(f.summary, MAX_QUESTION_CHARS) }
}

export function buildCompactBoard(board: BoardState): CompactBoard {
  return {
    generatedAt: board.generatedAt,
    counts: board.counts,
    projects: board.projects.map((project) => ({
      projectId: project.projectId,
      name: project.name,
      agents: project.agents.map((agent) => ({
        sessionId: agent.sessionId,
        title: agent.title,
        state: agent.state,
        phase: agent.phase,
        running: agent.isRunning,
        waiting: agent.waitingForUser,
        workflowStep: agent.workflowStep,
        idleMinutes: Math.round(agent.idleMs / 60_000),
        pendingQuestions: agent.pendingQuestions.map((q) => ({
          callId: q.callId,
          question: clip(q.question, MAX_QUESTION_CHARS),
        })),
        subAgent: agent.activeSubAgent?.subAgentType ?? null,
        editedFiles: agent.editedFiles.slice(0, MAX_FILES_PER_AGENT),
      })),
    })),
    findings: board.findings.map(compactFinding),
    escalations: board.escalations.map(compactEscalation),
  }
}

/**
 * Hard-cap a prompt string so a huge board can never be sent uncapped.
 */
export function capPrompt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 40))}\n…[truncated to fit the supervisor budget]`
}
