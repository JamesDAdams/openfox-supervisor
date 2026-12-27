import type {
  AgentNodeState,
  BoardSnapshot,
  BoardState,
  BuildBoardOptions,
  EscalationItem,
  RawSessionInput,
  SupervisorFinding,
  SupervisorProjectSummary,
} from './types.js'

export function nodeState(input: RawSessionInput): string | null {
  if (input.phase === 'waiting' || input.pendingQuestions.length > 0 || input.pendingConfirmations.length > 0) {
    return 'waiting'
  }
  if (input.phase === 'blocked') return 'blocked'
  if (input.phase === 'done' && !input.isRunning) return 'completed'
  if (input.isRunning) return 'running'
  return input.state
}

function buildAgent(input: RawSessionInput, now: number): AgentNodeState {
  const updatedMs = Date.parse(input.updatedAt)
  return {
    sessionId: input.id,
    projectId: input.projectId,
    projectName: input.projectName,
    title: input.title,
    workdir: input.workdir,
    mode: input.mode,
    phase: input.phase,
    isRunning: input.isRunning,
    waitingForUser: input.pendingQuestions.length > 0 || input.pendingConfirmations.length > 0,
    state: nodeState(input),
    workflowStep: input.workflowStep,
    updatedAt: input.updatedAt,
    idleMs: Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : 0,
    pendingQuestionCallIds: input.pendingQuestions.map((q) => q.callId),
    pendingQuestions: input.pendingQuestions.map((q) => ({ callId: q.callId, question: q.question })),
    pendingConfirmationCallIds: input.pendingConfirmations.map((c) => c.callId),
    activeSubAgent: input.activeSubAgent,
    editedFiles: input.editedFiles,
  }
}

function detectContradictions(inputs: RawSessionInput[]): SupervisorFinding[] {
  const findings: SupervisorFinding[] = []
  for (const s of inputs) {
    if (s.isRunning && (s.phase === 'waiting' || s.phase === 'blocked')) {
      findings.push({
        id: `contradiction:running-terminal:${s.id}`,
        kind: 'contradiction',
        severity: 'warning',
        sessionIds: [s.id],
        summary: `Session "${s.title}" is marked running while its phase is "${s.phase}".`,
      })
    }
    if (s.phase === 'done' && !s.isRunning && (s.pendingQuestions.length > 0 || s.pendingConfirmations.length > 0)) {
      findings.push({
        id: `contradiction:done-pending:${s.id}`,
        kind: 'contradiction',
        severity: 'warning',
        sessionIds: [s.id],
        summary: `Session "${s.title}" is done but still waits for a user answer.`,
      })
    }
  }

  const byWorkspace = new Map<string, RawSessionInput[]>()
  for (const s of inputs) {
    if (!s.isRunning) continue
    const key = s.workdir.replace(/\/+$/, '')
    const list = byWorkspace.get(key)
    if (list) list.push(s)
    else byWorkspace.set(key, [s])
  }
  for (const [workdir, list] of byWorkspace) {
    if (list.length < 2) continue
    findings.push({
      id: `contradiction:same-workspace:${workdir}`,
      kind: 'contradiction',
      severity: 'danger',
      sessionIds: list.map((s) => s.id),
      summary: `${list.length} sessions are running at once in ${workdir}.`,
    })
  }
  return findings
}

function detectBlockers(inputs: RawSessionInput[], now: number, idleTimeoutMs: number): SupervisorFinding[] {
  const findings: SupervisorFinding[] = []
  for (const s of inputs) {
    if (s.phase === 'blocked') {
      findings.push({
        id: `blocker:blocked:${s.id}`,
        kind: 'blocker',
        severity: 'danger',
        sessionIds: [s.id],
        summary: `Session "${s.title}" is blocked.`,
      })
    }
    const updatedMs = Date.parse(s.updatedAt)
    const idleMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : 0
    const waiting = s.pendingQuestions.length > 0 || s.pendingConfirmations.length > 0
    if ((s.isRunning || waiting) && idleMs > idleTimeoutMs) {
      const minutes = Math.round(idleMs / 60_000)
      findings.push({
        id: `timeout:idle:${s.id}`,
        kind: 'timeout',
        severity: 'warning',
        sessionIds: [s.id],
        summary: `Session "${s.title}" has been idle for ${minutes} min while ${waiting ? 'waiting for the user' : 'running'}.`,
      })
    }
    for (const q of s.pendingQuestions) {
      findings.push({
        id: `blocker:question:${q.callId}`,
        kind: 'blocker',
        severity: 'warning',
        sessionIds: [s.id],
        summary: `Session "${s.title}" asks: ${q.question}`,
      })
    }
    for (const c of s.pendingConfirmations) {
      findings.push({
        id: `blocker:confirmation:${c.callId}`,
        kind: 'blocker',
        severity: 'warning',
        sessionIds: [s.id],
        summary: `Session "${s.title}" awaits confirmation for ${c.tool} (${c.reason}).`,
      })
    }
  }
  return findings
}

function detectFileConflicts(inputs: RawSessionInput[]): SupervisorFinding[] {
  const byFile = new Map<string, RawSessionInput[]>()
  for (const s of inputs) {
    if (!s.isRunning) continue
    for (const file of s.editedFiles) {
      const key = file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase()
      if (!key) continue
      const list = byFile.get(key)
      if (list) list.push(s)
      else byFile.set(key, [s])
    }
  }
  const findings: SupervisorFinding[] = []
  for (const [file, list] of byFile) {
    const unique = [...new Map(list.map((s) => [s.id, s])).values()]
    if (unique.length < 2) continue
    findings.push({
      id: `file_conflict:${file}`,
      kind: 'file_conflict',
      severity: 'danger',
      sessionIds: unique.map((s) => s.id),
      summary: `${unique.length} running sessions edit the same file: ${file}.`,
    })
  }
  return findings
}

function detectOrphanEscalations(
  inputs: RawSessionInput[],
  escalations: EscalationItem[],
): SupervisorFinding[] {
  const findings: SupervisorFinding[] = []
  const liveCallIds = new Set<string>()
  for (const s of inputs) {
    for (const q of s.pendingQuestions) liveCallIds.add(q.callId)
    for (const c of s.pendingConfirmations) liveCallIds.add(c.callId)
  }
  for (const e of escalations) {
    if (e.status !== 'open') continue
    if (liveCallIds.has(e.callId)) continue
    findings.push({
      id: `orphan_escalation:${e.id}`,
      kind: 'orphan_escalation',
      severity: 'warning',
      sessionIds: [e.sessionId],
      summary: `Escalation ${e.id} is open but no pending prompt backs it anymore.`,
    })
  }
  return findings
}

export function buildBoard(snapshot: BoardSnapshot, options: BuildBoardOptions): BoardState {
  const { now, idleTimeoutMs, escalations, dispatches } = options

  const projectNames = new Map(snapshot.projects.map((p) => [p.id, p.name]))
  const inputs = snapshot.sessions.map((session) => ({
    ...session,
    projectName: session.projectName || projectNames.get(session.projectId) || session.projectId,
  }))
  const agents = inputs.map((s) => buildAgent(s, now))

  const projects: SupervisorProjectSummary[] = []
  const byProject = new Map<string, RawSessionInput[]>()
  for (const s of inputs) {
    const list = byProject.get(s.projectId)
    if (list) list.push(s)
    else byProject.set(s.projectId, [s])
  }
  for (const [projectId, list] of byProject) {
    const projectAgents = list.map((s) => buildAgent(s, now))
    const first = list[0]
    projects.push({
      projectId,
      name: first?.projectName ?? projectId,
      workdir: first?.workdir ?? '',
      agents: projectAgents,
      runningCount: projectAgents.filter((a) => a.isRunning).length,
      waitingCount: projectAgents.filter((a) => a.waitingForUser).length,
    })
  }

  const findings = [
    ...detectContradictions(inputs),
    ...detectBlockers(inputs, now, idleTimeoutMs),
    ...detectFileConflicts(inputs),
    ...detectOrphanEscalations(inputs, escalations),
  ]

  const openEscalations = escalations.filter((e) => e.status === 'open')
  const draftDispatches = dispatches.filter((d) => d.status === 'draft')

  return {
    generatedAt: new Date(now).toISOString(),
    projects,
    agents,
    findings,
    escalations: openEscalations,
    dispatches: draftDispatches,
    counts: {
      sessions: agents.length,
      running: agents.filter((a) => a.isRunning).length,
      waiting: agents.filter((a) => a.waitingForUser).length,
      subAgents: agents.filter((a) => a.activeSubAgent !== null).length,
      openEscalations: openEscalations.length,
      draftDispatches: draftDispatches.length,
      findings: findings.length,
    },
  }
}
