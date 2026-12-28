import type { MemoryCitation } from '@diqier/stratagate'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'

export interface EvidenceTarget {
  eventIds: string[]
  elementIds: string[]
  citation: Omit<MemoryCitation, 'batchId'>
  namespace?: string
  workspace?: string
}

export type CitationOrigin = 'auto' | 'search' | 'expand'
export interface TurnCitationItem {
  cite: string
  origin: CitationOrigin
  target: EvidenceTarget
}
export interface TurnCitationSnapshot {
  namespace: string
  turn: number
  items: TurnCitationItem[]
  adoptedCites: string[]
  retrievalGroups: Array<{ origin: CitationOrigin; cites: string[] }>
  updatedAt: string
}

/** Only complete bracketed lists count; a dash never implies a range. */
export function parseInlineCitations(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/\[\s*(M[1-9]\d*(?:\s*[,，、]\s*M[1-9]\d*)*)\s*\]/gu)) {
    for (const cite of match[1]!.matchAll(/M[1-9]\d*/gu)) found.add(`[${cite[0]}]`)
  }
  return [...found]
}

export class TurnCitations {
  private readonly turns = new Map<string, TurnCitationSnapshot>()
  private readonly aliases = new Map<string, Map<string, string>>()
  private key(sessionId: string, turn: number): string { return JSON.stringify([sessionId, turn]) }

  get(sessionId: string, turn: number): TurnCitationSnapshot | undefined {
    return this.turns.get(this.key(sessionId, turn))
  }

  list(sessionId: string): TurnCitationSnapshot[] {
    return [...this.turns.entries()].filter(([key]) => (JSON.parse(key) as [string, number])[0] === sessionId)
      .map(([, value]) => structuredClone(value)).sort((a, b) => a.turn - b.turn)
  }

  fork(): TurnCitations {
    const copy = new TurnCitations()
    for (const [key, value] of this.turns) copy.turns.set(key, structuredClone(value))
    for (const [key, value] of this.aliases) copy.aliases.set(key, new Map(value))
    return copy
  }

  register(sessionId: string, turn: number, namespace: string, target: EvidenceTarget, origin: CitationOrigin): TurnCitationItem {
    const key = this.key(sessionId, turn)
    let snapshot = this.turns.get(key)
    if (!snapshot) {
      snapshot = { namespace, turn, items: [], adoptedCites: [], retrievalGroups: [], updatedAt: new Date().toISOString() }
      this.turns.set(key, snapshot)
    }
    const identity = (value: EvidenceTarget) => JSON.stringify([
      value.namespace ?? namespace, value.citation.detailKind, value.citation.id,
      value.citation.detailKind === 'blockId' ? value.citation.level ?? null : null,
    ])
    const aliases = this.aliases.get(key) ?? new Map<string, string>()
    this.aliases.set(key, aliases)
    const targetKey = identity(target)
    const knownCite = aliases.get(targetKey)
    let item = snapshot.items.find(value => knownCite ? value.cite === knownCite : identity(value.target) === targetKey)
    if (!item && target.citation.detailKind === 'blockId' && target.citation.expanded) {
      item = [...snapshot.items].reverse().find(value => value.target.citation.detailKind === 'blockId'
        && value.target.citation.id === target.citation.id && (value.target.namespace ?? namespace) === (target.namespace ?? namespace))
    }
    if (!item) {
      item = { cite: `[M${snapshot.items.length + 1}]`, origin, target: structuredClone(target) }
      snapshot.items.push(item)
    } else {
      item.target.eventIds = [...new Set([...item.target.eventIds, ...target.eventIds])]
      item.target.elementIds = [...new Set([...item.target.elementIds, ...target.elementIds])]
      if (target.citation.expanded) item.target.citation = { ...item.target.citation, ...target.citation, expanded: true }
    }
    aliases.set(targetKey, item.cite)
    snapshot.updatedAt = new Date().toISOString()
    return item
  }

  group(sessionId: string, turn: number, origin: CitationOrigin, cites: string[]): void {
    const snapshot = this.get(sessionId, turn)
    if (!snapshot || !cites.length) return
    const existing = origin === 'auto' ? snapshot.retrievalGroups.find(group => group.origin === 'auto') : undefined
    if (existing) existing.cites = [...new Set([...existing.cites, ...cites])]
    else snapshot.retrievalGroups.push({ origin, cites: [...new Set(cites)] })
  }

  latestSource(sessionId: string, turn: number, id: string, detailKind: string | undefined, matches: readonly string[]): string | undefined {
    const snapshot = this.get(sessionId, turn)
    const latest = snapshot?.retrievalGroups.at(-1)
    const sources = new Set(snapshot?.items.filter(item => latest?.cites.includes(item.cite)
      && item.target.citation.id === id && item.target.citation.detailKind === detailKind
      && item.target.namespace && matches.includes(item.target.namespace)).map(item => item.target.namespace!))
    return sources.size === 1 ? [...sources][0] : undefined
  }

  adopt(sessionId: string, turn: number, text: string): TurnCitationItem[] {
    const snapshot = this.get(sessionId, turn)
    if (!snapshot) return []
    const parsed = new Set(parseInlineCitations(text))
    const items = snapshot.items.filter(item => parsed.has(item.cite))
    snapshot.adoptedCites = items.map(item => item.cite)
    snapshot.updatedAt = new Date().toISOString()
    return items
  }
}

/** SQLite snapshots are deliberately separate from the core memory schema. */
export class TurnCitationStorage {
  constructor(private readonly filename: string) {}

  save(sessionId: string, snapshot: TurnCitationSnapshot): void {
    if (this.filename === ':memory:') return
    const database = new DatabaseSync(this.filename, { timeout: 5000 })
    try {
      database.exec(`CREATE TABLE IF NOT EXISTS stratagate_dsh_turn_citations (
        session_id TEXT NOT NULL, turn INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
        updated_at TEXT NOT NULL, PRIMARY KEY (session_id, turn))`)
      database.prepare(`INSERT INTO stratagate_dsh_turn_citations (session_id, turn, snapshot_json, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(session_id, turn) DO UPDATE SET
        snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`)
        .run(sessionId, snapshot.turn, JSON.stringify(snapshot), snapshot.updatedAt)
    } finally { database.close() }
  }

  list(sessionId: string): TurnCitationSnapshot[] {
    if (this.filename === ':memory:' || !existsSync(this.filename)) return []
    const database = new DatabaseSync(this.filename, { readOnly: true, timeout: 5000 })
    try {
      if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stratagate_dsh_turn_citations'").get()) return []
      const rows = database.prepare('SELECT snapshot_json FROM stratagate_dsh_turn_citations WHERE session_id = ? ORDER BY turn').all(sessionId) as Array<{ snapshot_json: string }>
      return rows.map(row => JSON.parse(row.snapshot_json) as TurnCitationSnapshot)
    } finally { database.close() }
  }
}
