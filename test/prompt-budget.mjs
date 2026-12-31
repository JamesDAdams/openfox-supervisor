// Run with Node 24: node test/prompt-budget.mjs
import assert from 'node:assert/strict'
import { fitPrompt } from '../src/compact.ts'
import { redact } from '../src/redactor.ts'

const guidance = 'Answer the question using the board. Only propose relevant actions.'
const user = 'Which tasks are waiting?'
const workdirs = ['/private/workdir']
const largeMessage = '🦊'.repeat(10000)

for (const n of [0, 1, 154, 206, 500]) {
  const agents = Array.from({ length: n }, (_, i) => ({
    sessionId: String(i), title: 'Session ' + i + ' /private/workdir',
    state: 'idle', phase: 'running', idleMinutes: i, running: i === n - 1,
    waiting: false, pendingQuestions: [], editedFiles: [],
  }))
  const raw = {
    generatedAt: '2026-01-01', counts: { total: n },
    projects: [{ projectId: '1', name: 'test', agents }],
    findings: [{ severity: 'danger', sessionIds: ['205'], summary: 'blocked' }],
    escalations: [{ sessionId: '205', prompt: 'waiting' }],
  }
  const board = JSON.parse(JSON.stringify(raw, (_, value) =>
    typeof value === 'string' ? redact(value, { workdirs }) : value,
  ))
  for (const budget of [500, 1200, 12000]) {
    for (const message of [user, largeMessage]) {
      const result = fitPrompt(board, message, guidance, budget)
      assert(result.length <= budget)
      assert(result.endsWith(guidance))
      assert(result.isWellFormed())
      assert(!result.includes(workdirs[0]))
      if (message === user) assert(result.includes(message))
      const data = JSON.parse(result.split('</board>')[0].slice(7))
      const list = (data.projects ?? []).flatMap(p => p.agents)
      assert.equal(list.length + data.omitted.agents, n)
      if (n === 206 && budget === 12000 && message === user) {
        assert.equal(list[0].sessionId, '205')
        assert.equal(data.omitted.findings, 0)
        assert.equal(data.omitted.escalations, 0)
      }
    }
  }
}

const sample = { generatedAt: '2026', counts: { total: 0 }, projects: [], findings: [], escalations: [] }
for (let max = 500; max <= 510; max++) {
  const result = fitPrompt(sample, largeMessage, guidance, max)
  assert(result.length <= max && result.isWellFormed())
}
console.log('41 prompt budget checks passed')
