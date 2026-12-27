import type { LocalizedString } from './openfox.js'

export type FindingKind =
  | 'contradiction'
  | 'blocker'
  | 'timeout'
  | 'file_conflict'
  | 'orphan_escalation'

export type FindingSeverity = 'info' | 'warning' | 'danger'

export interface SupervisorFinding {
  id: string
  kind: FindingKind
  severity: FindingSeverity
  sessionIds: string[]
  /** Deterministic English summary (consumed by the LLM and logs). */
  summary: string
}

export interface AgentNodeState {
  sessionId: string
  projectId: string
  projectName: string
  title: string
  workdir: string
  mode: string
  phase: string
  isRunning: boolean
  waitingForUser: boolean
  state: string | null
  workflowStep: string | null
  updatedAt: string
  idleMs: number
  pendingQuestionCallIds: string[]
  pendingQuestions: Array<{ callId: string; question: string }>
  pendingConfirmationCallIds: string[]
  activeSubAgent: { subAgentId: string; subAgentType: string } | null
  editedFiles: string[]
}

export interface SupervisorProjectSummary {
  projectId: string
  name: string
  workdir: string
  agents: AgentNodeState[]
  runningCount: number
  waitingCount: number
}

export type EscalationKind = 'question' | 'confirmation'

export interface EscalationItem {
  id: string
  kind: EscalationKind
  sessionId: string
  projectId?: string
  callId: string
  prompt: string
  tool?: string
  paths?: string[]
  reason?: string
  status: 'open' | 'resolved'
  createdAt: string
  resolvedAt?: string
  answer?: string
}

export interface DispatchDraft {
  id: string
  sessionId: string
  projectId?: string
  content: string
  reason: string
  status: 'draft' | 'sent' | 'discarded'
  createdAt: string
  sentAt?: string
}

export interface BoardState {
  generatedAt: string
  projects: SupervisorProjectSummary[]
  agents: AgentNodeState[]
  findings: SupervisorFinding[]
  escalations: EscalationItem[]
  dispatches: DispatchDraft[]
  counts: {
    sessions: number
    running: number
    waiting: number
    subAgents: number
    openEscalations: number
    draftDispatches: number
    findings: number
  }
}

export interface RawPendingQuestion {
  callId: string
  question: string
  type?: 'text' | 'confirm' | 'choice'
}

export interface RawPendingConfirmation {
  callId: string
  tool: string
  paths: string[]
  reason: string
}

export interface RawSessionInput {
  id: string
  projectId: string
  projectName: string
  title: string
  workdir: string
  mode: string
  phase: string
  isRunning: boolean
  updatedAt: string
  state: string | null
  workflowStep: string | null
  waitingForUser: boolean
  pendingQuestions: RawPendingQuestion[]
  pendingConfirmations: RawPendingConfirmation[]
  editedFiles: string[]
  activeSubAgent: { subAgentId: string; subAgentType: string } | null
}

export interface BoardSnapshot {
  projects: Array<{ id: string; name: string; workdir: string }>
  sessions: RawSessionInput[]
}

export interface BuildBoardOptions {
  now: number
  idleTimeoutMs: number
  escalations: EscalationItem[]
  dispatches: DispatchDraft[]
}

export interface SupervisorTurnProposal {
  sessionId: string
  content: string
  reason: string
}

export interface SupervisorTurnOutput {
  summary: string
  proposals: SupervisorTurnProposal[]
}

export interface SupervisorApiError {
  code: string
  message: string
}

export interface SupervisorErrorShape {
  ok: false
  error: SupervisorApiError
  content?: import('./openfox.js').DeclarativeNode[]
}

export interface FindingKindLabels {
  kind: FindingKind
  label: LocalizedString
}
