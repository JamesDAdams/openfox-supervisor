import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type AuditEventKind =
  | 'tick.completed'
  | 'escalation.created'
  | 'escalation.resolved'
  | 'message.dispatched'
  | 'chat.turn'

export interface AuditRow {
  id: number
  kind: AuditEventKind
  at: string
  payload: string
}

const MAX_ROWS = 500

export class SupervisorAudit {
  private db: DatabaseSync

  constructor(configDirectory: string, dbName = 'supervisor-audit.db') {
    const path = join(configDirectory, 'plugins', 'openfox-supervisor', dbName)
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS supervisor_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL
      )
    `)
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_supervisor_audit_kind ON supervisor_audit(kind, at)`)
  }

  record(kind: AuditEventKind, payload: Record<string, unknown>, at = new Date().toISOString()): void {
    this.db
      .prepare(`INSERT INTO supervisor_audit (kind, at, payload) VALUES (?, ?, ?)`)
      .run(kind, at, JSON.stringify(payload))
    const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM supervisor_audit`).get() as { c: number | bigint }
    const count = Number(countRow.c)
    if (count > MAX_ROWS) {
      this.db
        .prepare(
          `DELETE FROM supervisor_audit WHERE id IN (SELECT id FROM supervisor_audit ORDER BY id ASC LIMIT ?)`,
        )
        .run(count - MAX_ROWS)
    }
  }

  list(kind?: AuditEventKind, limit = 50): AuditRow[] {
    const rows = kind
      ? (this.db
          .prepare(`SELECT id, kind, at, payload FROM supervisor_audit WHERE kind = ? ORDER BY id DESC LIMIT ?`)
          .all(kind, limit) as unknown[])
      : (this.db.prepare(`SELECT id, kind, at, payload FROM supervisor_audit ORDER BY id DESC LIMIT ?`).all(limit) as unknown[])
    return rows.map((row) => {
      const r = row as { id: number | bigint; kind: string; at: string; payload: string }
      return { id: Number(r.id), kind: r.kind as AuditEventKind, at: r.at, payload: r.payload }
    })
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }
}
