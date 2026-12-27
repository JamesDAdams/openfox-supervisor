import { existsSync } from 'node:fs'
import { readFile as readFileP } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RawPendingConfirmation, RawPendingQuestion, RawSessionInput } from './types.js'
import type { HostConfigLite } from './llm.js'

export interface HostSessionSummary {
  id: string
  projectId: string
  workdir: string
  title?: string
  mode?: string
  phase?: string
  isRunning?: boolean
  updatedAt?: string
  branch?: string
}

export interface HostProject {
  id: string
  name: string
  workdir: string
}

export interface SessionActivity {
  pendingQuestions: RawPendingQuestion[]
  pendingConfirmations: RawPendingConfirmation[]
  editedFiles: string[]
  activeSubAgent: { subAgentId: string; subAgentType: string } | null
}

export function portCandidates(mode: 'production' | 'development'): number[] {
  const envPort = Number(process.env['OPENFOX_PORT'] || process.env['PORT'])
  const envCandidates = envPort > 0 ? [envPort] : []
  const base = mode === 'development' ? 10469 : 10369
  const other = mode === 'development' ? 10369 : 10469
  const range = (start: number) => Array.from({ length: 12 }, (_, i) => start + i)
  return [...new Set([...envCandidates, ...range(base), ...range(other)])]
}

export async function mintSessionToken(configDirectory: string): Promise<string | null> {
  try {
    const auth = JSON.parse(await readFileP(`${configDirectory}/auth.json`, 'utf-8')) as {
      encryptedPassword?: string | null
    }
    if (!auth.encryptedPassword) return null
    const privateKey = await readFileP(`${configDirectory}/auth.key`, 'utf-8')
    const { createHash, createSign, privateDecrypt, constants } = await import('node:crypto')
    const data = Buffer.from(auth.encryptedPassword, 'base64')
    let password: string
    try {
      password = privateDecrypt(
        { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        data,
      ).toString()
    } catch {
      password = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, data).toString()
    }
    const sign = createSign('SHA256')
    sign.update(createHash('sha256').update(password).digest('hex'))
    sign.end()
    return sign.sign(privateKey, 'base64')
  } catch {
    return null
  }
}

export interface ServerHandleInfo {
  url: string
  token: string | null
}

export async function discoverServer(
  configDirectory: string,
  mode: 'production' | 'development',
): Promise<ServerHandleInfo | null> {
  const token = await mintSessionToken(configDirectory)
  for (const port of portCandidates(mode)) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(400) })
      if (res.ok) return { url: `http://127.0.0.1:${port}`, token }
    } catch {
      // try next
    }
  }
  return null
}

export class HostClient {
  constructor(
    private readonly info: ServerHandleInfo,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(): Record<string, string> {
    return this.info.token
      ? { 'content-type': 'application/json', 'x-session-token': this.info.token }
      : { 'content-type': 'application/json' }
  }

  async getJson<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.info.url}${path}`, { headers: this.headers() })
    if (!res.ok) throw new Error(`OpenFox ${path} failed (${res.status})`)
    return (await res.json()) as T
  }

  async postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${this.info.url}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(err.error ?? `OpenFox ${path} failed (${res.status})`)
    }
    return (await res.json()) as T
  }

  getConfig(): Promise<HostConfigLite> {
    return this.getJson<HostConfigLite>('/api/config')
  }

  async listProjects(): Promise<HostProject[]> {
    const data = await this.getJson<{ projects?: HostProject[] }>('/api/projects')
    return data.projects ?? []
  }

  async listSessions(): Promise<HostSessionSummary[]> {
    const data = await this.getJson<{ sessions?: HostSessionSummary[] }>('/api/sessions')
    return data.sessions ?? []
  }

  async sendMessage(sessionId: string, content: string): Promise<void> {
    await this.postJson<{ success?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/message`, { content })
  }
}

/**
 * Read-only EventStore scan: pending questions / confirmations, edited files
 * and active sub-agent per session, straight from the OpenFox SQLite database.
 * Never writes; missing DB or tables degrade to empty activity.
 */
export function readSessionActivity(dbPath: string): Map<string, SessionActivity> {
  const map = new Map<string, SessionActivity>()
  if (!existsSync(dbPath)) return map
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return map
  }
  const activity = (sessionId: string): SessionActivity => {
    let entry = map.get(sessionId)
    if (!entry) {
      entry = { pendingQuestions: [], pendingConfirmations: [], editedFiles: [], activeSubAgent: null }
      map.set(sessionId, entry)
    }
    return entry
  }
  try {
    const askedRows = db
      .prepare(
        `SELECT session_id, payload FROM events WHERE event_type = 'chat.ask_user' ORDER BY id ASC`,
      )
      .all() as Array<{ session_id: string; payload: string }>
    const resolvedCallIds = new Set<string>()
    const resultRows = db
      .prepare(
        `SELECT payload FROM events WHERE event_type = 'tool.result' ORDER BY id ASC`,
      )
      .all() as Array<{ payload: string }>
    for (const row of resultRows) {
      try {
        const payload = JSON.parse(row.payload) as { toolCallId?: string }
        if (payload.toolCallId) resolvedCallIds.add(payload.toolCallId)
      } catch {
        // skip malformed
      }
    }
    for (const row of askedRows) {
      try {
        const payload = JSON.parse(row.payload) as { callId?: string; question?: string; type?: string }
        if (payload.callId && payload.question && !resolvedCallIds.has(payload.callId)) {
          activity(row.session_id).pendingQuestions.push({
            callId: payload.callId,
            question: payload.question,
            ...(payload.type === 'confirm' || payload.type === 'choice' || payload.type === 'text'
              ? { type: payload.type }
              : {}),
          })
        }
      } catch {
        // skip malformed
      }
    }

    const pendingConfRows = db
      .prepare(`SELECT session_id, payload FROM events WHERE event_type = 'path.confirmation_pending' ORDER BY id ASC`)
      .all() as Array<{ session_id: string; payload: string }>
    const respondedCallIds = new Set<string>()
    const respondedRows = db
      .prepare(
        `SELECT payload FROM events WHERE event_type = 'path.confirmation_responded' ORDER BY id ASC`,
      )
      .all() as Array<{ payload: string }>
    for (const row of respondedRows) {
      try {
        const payload = JSON.parse(row.payload) as { callId?: string }
        if (payload.callId) respondedCallIds.add(payload.callId)
      } catch {
        // skip
      }
    }
    for (const row of pendingConfRows) {
      try {
        const payload = JSON.parse(row.payload) as {
          callId?: string
          tool?: string
          paths?: string[]
          reason?: string
        }
        if (payload.callId && !respondedCallIds.has(payload.callId)) {
          activity(row.session_id).pendingConfirmations.push({
            callId: payload.callId,
            tool: payload.tool ?? 'unknown',
            paths: Array.isArray(payload.paths) ? payload.paths : [],
            reason: payload.reason ?? 'unknown',
          })
        }
      } catch {
        // skip
      }
    }

    const callRows = db
      .prepare(
        `SELECT session_id, payload FROM events WHERE event_type = 'tool.call' AND payload LIKE '%"write_file"%' OR event_type = 'tool.call' AND payload LIKE '%"edit_file"%' ORDER BY id ASC`,
      )
      .all() as Array<{ session_id: string; payload: string }>
    for (const row of callRows) {
      try {
        const payload = JSON.parse(row.payload) as {
          toolCall?: { id?: string; name?: string; arguments?: { path?: string } }
        }
        const name = payload.toolCall?.name
        const callId = payload.toolCall?.id
        const path = payload.toolCall?.arguments?.path
        if (!callId || !path) continue
        if (name !== 'write_file' && name !== 'edit_file') continue
        if (!resultSuccess(db, callId)) continue
        const entry = activity(row.session_id)
        if (!entry.editedFiles.includes(path)) entry.editedFiles.push(path)
      } catch {
        // skip
      }
    }

    const startRows = db
      .prepare(`SELECT session_id, payload FROM events WHERE event_type = 'message.start' AND payload LIKE '%subAgentId%' ORDER BY id ASC`)
      .all() as Array<{ session_id: string; payload: string }>
    const doneRows = db
      .prepare(`SELECT payload FROM events WHERE event_type = 'message.done' ORDER BY id ASC`)
      .all() as Array<{ payload: string }>
    const doneMessageIds = new Set<string>()
    for (const row of doneRows) {
      try {
        const payload = JSON.parse(row.payload) as { messageId?: string }
        if (payload.messageId) doneMessageIds.add(payload.messageId)
      } catch {
        // skip
      }
    }
    for (const row of startRows) {
      try {
        const payload = JSON.parse(row.payload) as {
          messageId?: string
          subAgentId?: string
          subAgentType?: string
        }
        if (payload.subAgentId && payload.subAgentType && payload.messageId && !doneMessageIds.has(payload.messageId)) {
          activity(row.session_id).activeSubAgent = {
            subAgentId: payload.subAgentId,
            subAgentType: payload.subAgentType,
          }
        }
      } catch {
        // skip
      }
    }
  } catch {
    // schema mismatch — return what we have
  } finally {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
  return map
}

function resultSuccess(db: DatabaseSync, callId: string): boolean {
  try {
    const row = db
      .prepare(`SELECT payload FROM events WHERE event_type = 'tool.result' AND payload LIKE ? ORDER BY id DESC LIMIT 1`)
      .get(`%"toolCallId":"${callId.replace(/"/g, '')}"%`) as { payload?: string } | undefined
    if (!row?.payload) return false
    const payload = JSON.parse(row.payload) as { result?: { success?: boolean } }
    return payload.result?.success === true
  } catch {
    return false
  }
}

export function buildSessionInputs(
  projects: HostProject[],
  sessions: HostSessionSummary[],
  activity: Map<string, SessionActivity>,
): RawSessionInput[] {
  const projectNames = new Map(projects.map((p) => [p.id, p.name]))
  return sessions.map((session) => {
    const act = activity.get(session.id) ?? {
      pendingQuestions: [],
      pendingConfirmations: [],
      editedFiles: [],
      activeSubAgent: null,
    }
    return {
      id: session.id,
      projectId: session.projectId,
      projectName: projectNames.get(session.projectId) ?? session.projectId,
      title: session.title ?? 'Untitled session',
      workdir: session.workdir,
      mode: session.mode ?? 'planner',
      phase: session.phase ?? 'idle',
      isRunning: Boolean(session.isRunning),
      updatedAt: session.updatedAt ?? new Date(0).toISOString(),
      state: null,
      workflowStep: null,
      waitingForUser: act.pendingQuestions.length > 0 || act.pendingConfirmations.length > 0,
      pendingQuestions: act.pendingQuestions,
      pendingConfirmations: act.pendingConfirmations,
      editedFiles: act.editedFiles,
      activeSubAgent: act.activeSubAgent,
    }
  })
}

export function defaultDbPath(configDirectory: string, mode: 'production' | 'development'): string {
  const suffix = mode === 'development' ? '-dev' : ''
  const home = process.env['HOME'] ?? ''
  const localShare = process.env['XDG_DATA_HOME'] ?? join(home, '.local', 'share')
  const macPath = join(home, 'Library', 'Application Support', `openfox${suffix}`, 'sessions.db')
  const linuxPath = join(localShare, `openfox${suffix}`, 'sessions.db')
  if (existsSync(macPath)) return macPath
  if (existsSync(linuxPath)) return linuxPath
  void configDirectory
  void mode
  return macPath
}
