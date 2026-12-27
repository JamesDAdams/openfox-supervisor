import { describe, expect, it } from 'vitest'
import { buildBoard } from './board.js'
import type { BuildBoardOptions, RawSessionInput } from './types.js'

const NOW = Date.parse('2026-01-01T12:00:00.000Z')

function session(patch: Partial<RawSessionInput> = {}): RawSessionInput {
  return {
    id: 's1',
    projectId: 'p1',
    projectName: 'Project One',
    title: 'Session 1',
    workdir: '/repo/a',
    mode: 'builder',
    phase: 'build',
    isRunning: false,
    updatedAt: '2026-01-01T11:59:00.000Z',
    state: null,
    workflowStep: null,
    waitingForUser: false,
    pendingQuestions: [],
    pendingConfirmations: [],
    editedFiles: [],
    activeSubAgent: null,
    ...patch,
  }
}

function options(patch: Partial<BuildBoardOptions> = {}): BuildBoardOptions {
  return {
    now: NOW,
    idleTimeoutMs: 10 * 60_000,
    escalations: [],
    dispatches: [],
    ...patch,
  }
}

describe('buildBoard detectors', () => {
  it('flags running sessions whose phase is waiting or blocked', () => {
    const board = buildBoard(
      { projects: [{ id: 'p1', name: 'Project One', workdir: '/repo/a' }], sessions: [session({ phase: 'waiting', isRunning: true })] },
      options(),
    )
    expect(board.findings.map((f) => f.kind)).toContain('contradiction')
  })

  it('does not flag a running session in build phase', () => {
    const board = buildBoard(
      { projects: [], sessions: [session({ phase: 'build', isRunning: true })] },
      options(),
    )
    expect(board.findings.filter((f) => f.kind === 'contradiction')).toEqual([])
  })

  it('flags a done session still waiting for the user', () => {
    const board = buildBoard(
      { projects: [], sessions: [session({ phase: 'done', isRunning: false, pendingQuestions: [{ callId: 'q1', question: 'Continue?' }] })] },
      options(),
    )
    expect(board.findings.some((f) => f.id === 'contradiction:done-pending:s1')).toBe(true)
  })

  it('flags two running sessions in the same workspace', () => {
    const board = buildBoard(
      {
        projects: [],
        sessions: [
          session({ id: 's1', isRunning: true, workdir: '/repo/a' }),
          session({ id: 's2', isRunning: true, workdir: '/repo/a/' }),
        ],
      },
      options(),
    )
    const finding = board.findings.find((f) => f.kind === 'contradiction' && f.id.includes('same-workspace'))
    expect(finding?.sessionIds.sort()).toEqual(['s1', 's2'])
  })

  it('does not flag two idle sessions in the same workspace', () => {
    const board = buildBoard(
      {
        projects: [],
        sessions: [session({ id: 's1', workdir: '/repo/a' }), session({ id: 's2', workdir: '/repo/a' })],
      },
      options(),
    )
    expect(board.findings.some((f) => f.kind === 'contradiction')).toBe(false)
  })

  it('flags blocked and idle-timeout sessions', () => {
    const stale = new Date(NOW - 30 * 60_000).toISOString()
    const board = buildBoard(
      {
        projects: [],
        sessions: [
          session({ id: 's1', phase: 'blocked' }),
          session({ id: 's2', isRunning: true, updatedAt: stale }),
        ],
      },
      options(),
    )
    expect(board.findings.some((f) => f.kind === 'blocker' && f.sessionIds.includes('s1'))).toBe(true)
    expect(board.findings.some((f) => f.kind === 'timeout' && f.sessionIds.includes('s2'))).toBe(true)
  })

  it('does not flag a running session within the timeout', () => {
    const board = buildBoard(
      { projects: [], sessions: [session({ id: 's1', isRunning: true, updatedAt: new Date(NOW - 60_000).toISOString() })] },
      options(),
    )
    expect(board.findings.some((f) => f.kind === 'timeout')).toBe(false)
  })

  it('flags a file conflict only when both sessions are running', () => {
    const conflicting = buildBoard(
      {
        projects: [],
        sessions: [
          session({ id: 's1', isRunning: true, editedFiles: ['./src/app.ts'] }),
          session({ id: 's2', isRunning: true, editedFiles: ['/src/app.ts'] }),
        ],
      },
      options(),
    )
    expect(conflicting.findings.some((f) => f.kind === 'file_conflict')).toBe(true)

    const idle = buildBoard(
      {
        projects: [],
        sessions: [
          session({ id: 's1', isRunning: true, editedFiles: ['src/app.ts'] }),
          session({ id: 's2', isRunning: false, editedFiles: ['src/app.ts'] }),
        ],
      },
      options(),
    )
    expect(idle.findings.some((f) => f.kind === 'file_conflict')).toBe(false)
  })

  it('flags an orphan open escalation without a pending prompt', () => {
    const board = buildBoard(
      { projects: [], sessions: [session()] },
      options({
        escalations: [
          {
            id: 'e1',
            kind: 'question',
            sessionId: 's1',
            callId: 'call-1',
            prompt: 'Question?',
            status: 'open',
            createdAt: '2026-01-01T11:00:00.000Z',
          },
        ],
      }),
    )
    expect(board.findings.some((f) => f.kind === 'orphan_escalation')).toBe(true)
  })

  it('aggregates counts and projects', () => {
    const board = buildBoard(
      {
        projects: [{ id: 'p1', name: 'Project One', workdir: '/repo/a' }],
        sessions: [
          session({ id: 's1', isRunning: true, activeSubAgent: { subAgentId: 'sa1', subAgentType: 'explorer' } }),
          session({ id: 's2', pendingQuestions: [{ callId: 'q1', question: 'Why?' }] }),
        ],
      },
      options(),
    )
    expect(board.counts.sessions).toBe(2)
    expect(board.counts.running).toBe(1)
    expect(board.counts.waiting).toBe(1)
    expect(board.counts.subAgents).toBe(1)
    expect(board.projects[0]?.name).toBe('Project One')
  })
})
