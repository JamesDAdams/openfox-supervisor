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

// Preserve complete records and user intent when the board exceeds the model budget.
export function fitPrompt(board: CompactBoard, message: string, guidance: string, max: number): string {
  const wrap = (json: string, user: string) =>
    `<board>${json}</board>\n<user_message>${user}</user_message>\n${guidance}`
  const budget = Math.floor(max) - wrap('', '').length
  if (budget < 2) throw new RangeError('Supervisor prompt budget too small')
  const rows = board.projects.flatMap(p => p.agents.map(a => ({p, a})))
  const omitted = { agents: rows.length, findings: board.findings.length, escalations: board.escalations.length }
  const out: CompactBoard & { omitted: typeof omitted } = {
    generatedAt: board.generatedAt, counts: board.counts, projects: [], findings: [], escalations: [], omitted,
  }
  const min = JSON.stringify({omitted})
  const base = JSON.stringify(out)
  const reserve = base.length <= budget / 2 ? base : min
  if (reserve.length > budget) throw new RangeError('Supervisor prompt budget too small')
  const user = clip(message, budget - reserve.length).replace(/[\uD800-\uDBFF]…$/u, '…')
  const room = budget - user.length
  if (base.length > room) return wrap(min, user)
  const weight = {danger: 3, warning: 2, info: 1} as Record<string, number>
  const findings = [...board.findings].sort((a,b) => (weight[b.severity] ?? 0) - (weight[a.severity] ?? 0))
  const affected = new Set([...board.escalations.map(e => e.sessionId), ...findings.flatMap(f => f.sessionIds)])
  const score = ({a}: (typeof rows)[number]) =>
    (affected.has(a.sessionId) ? 4 : 0) + (a.waiting ? 2 : 0) + (a.running ? 1 : 0)
  const fits = () => JSON.stringify(out).length <= room
  for (let i = 0; i < Math.max(board.escalations.length, findings.length); i++) {
    const e = board.escalations[i], f = findings[i]
    if (e) {
      out.escalations.push(e)
      if (fits()) omitted.escalations--
      else out.escalations.pop()
    }
    if (f) {
      out.findings.push(f)
      if (fits()) omitted.findings--
      else out.findings.pop()
    }
  }
  for (const {p,a} of rows.sort((a,b) => score(b) - score(a) || a.a.idleMinutes - b.a.idleMinutes)) {
    let group = out.projects.find(g => g.projectId === p.projectId)
    if (!group) {
      group = {...p, agents: []}
      out.projects.push(group)
    }
    group.agents.push(a)
    if (fits()) omitted.agents--
    else {
      group.agents.pop()
      if (!group.agents.length) out.projects.pop()
    }
  }
  return wrap(JSON.stringify(out), user)
}
