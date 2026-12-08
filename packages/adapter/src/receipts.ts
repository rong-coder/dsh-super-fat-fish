import { DatabaseSync } from 'node:sqlite'

export interface ToolReply {
  content: { type: 'text', text: string }[]
  isError?: true
}

interface Receipt {
  fingerprint: string
  result: string | null
}

/** A started business call stays recorded even if no result can be confirmed. */
export class Receipts {
  private readonly db: DatabaseSync
  private readonly active = new Map<string, Promise<ToolReply>>()

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS receipts (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        result TEXT
      ) STRICT
    `)
  }

  async execute(key: string, fingerprint: string, run: () => Promise<ToolReply>): Promise<ToolReply> {
    const insert = this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?, NULL)').run(key, fingerprint)
    if (insert.changes === 0) {
      const existing = this.db.prepare('SELECT fingerprint, result FROM receipts WHERE key = ?').get(key) as unknown as Receipt
      if (existing.fingerprint !== fingerprint) return toolError('This call ID already has different arguments.')
      if (existing.result !== null) return JSON.parse(existing.result) as ToolReply
      const started = this.active.get(key)
      if (started) return started
      throw new Error('Tool call result is unknown.')
    }
    const result = Promise.resolve().then(run).then(reply => {
      if (Buffer.byteLength(JSON.stringify(reply)) > 850_000) reply = toolError('The tool result exceeds the device RPC size limit.')
      this.db.prepare('UPDATE receipts SET result = ? WHERE key = ?').run(JSON.stringify(reply), key)
      return reply
    }).finally(() => this.active.delete(key))
    this.active.set(key, result)
    return result
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.active.values())
    this.db.close()
  }
}

export function toolError(text: string): ToolReply {
  return { content: [{ type: 'text', text }], isError: true }
}
