import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { buildSessionInputs, readSessionActivity } from './host.js'

function createDb(dir: string): string {
  const path = join(dir, 'sessions.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL
    )
  `)
  const insert = db.prepare(`INSERT INTO events (session_id, seq, timestamp, event_type, payload) VALUES (?, ?, ?, ?, ?)`)
  let seq = 0
  const push = (sessionId: string, type: string, payload: Record<string, unknown>) => {
    seq += 1
    insert.run(sessionId, seq, Date.now(), type, JSON.stringify(payload))
  }
  push('s1', 'chat.ask_user', { callId: 'q1', question: 'Which branch?', type: 'text' })
  push('s1', 'tool.result', { toolCallId: 'q-done', result: { success: true } })
  push('s1', 'chat.ask_user', { callId: 'q-done', question: 'already answered', type: 'text' })
  push('s1', 'path.confirmation_pending', { callId: 'c1', tool: 'run_command', paths: ['/w'], reason: 'dangerous_command' })
  push('s1', 'path.confirmation_responded', { callId: 'c1', approved: true })
  push('s2', 'tool.call', { toolCall: { id: 't1', name: 'write_file', arguments: { path: 'src/a.ts' } } })
  push('s2', 'tool.result', { toolCallId: 't1', result: { success: true } })
  push('s2', 'message.start', { messageId: 'm1', role: 'assistant', subAgentId: 'sa1', subAgentType: 'explorer' })
  db.close()
  return path
}

describe('readSessionActivity', () => {
  it('reads pending questions, confirmations, edited files and active sub-agents from the EventStore DB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-host-'))
    try {
      const dbPath = createDb(dir)
      const activity = readSessionActivity(dbPath)
      expect(activity.get('s1')?.pendingQuestions.map((q) => q.callId)).toEqual(['q1'])
      expect(activity.get('s1')?.pendingConfirmations).toEqual([])
      expect(activity.get('s2')?.editedFiles).toEqual(['src/a.ts'])
      expect(activity.get('s2')?.activeSubAgent).toEqual({ subAgentId: 'sa1', subAgentType: 'explorer' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('degrades to empty activity when the database does not exist', () => {
    const activity = readSessionActivity('/nonexistent/path/sessions.db')
    expect(activity.size).toBe(0)
  })
})

describe('buildSessionInputs', () => {
  it('joins projects, sessions and activity', () => {
    const inputs = buildSessionInputs(
      [{ id: 'p1', name: 'Project One', workdir: '/w' }],
      [{ id: 's1', projectId: 'p1', workdir: '/w', title: 'Alpha', phase: 'build', isRunning: true, updatedAt: '2026-01-01T00:00:00.000Z' }],
      new Map(),
    )
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.projectName).toBe('Project One')
    expect(inputs[0]?.title).toBe('Alpha')
    expect(inputs[0]?.isRunning).toBe(true)
  })
})
