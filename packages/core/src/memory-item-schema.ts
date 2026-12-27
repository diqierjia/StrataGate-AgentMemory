/** Schema and migration helpers for the unified long-term memory tables. */
import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryItemLegacyPool } from './types.js';

export const MEMORY_ITEM_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_items (
  namespace TEXT NOT NULL, id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'experience')),
  origin TEXT CHECK (origin IS NULL OR origin IN ('auto', 'agent', 'user')),
  legacy_pool TEXT NOT NULL CHECK (legacy_pool IN ('events', 'agent_events', 'experiences')),
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT, summary TEXT, narrative TEXT, content TEXT,
  tags_json TEXT, quotes_json TEXT, quotes_origin TEXT,
  mentioned_at TEXT, happened_start TEXT, happened_end TEXT, temporal_json TEXT,
  scope TEXT, criticality TEXT, confidence REAL, status TEXT NOT NULL, superseded_by TEXT,
  mention_count INTEGER, last_adopted_turn INTEGER, last_retrieved_at TEXT,
  pinned INTEGER, floor_weight REAL, forced_cap REAL,
  formed_turn INTEGER, source_block_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT,
  PRIMARY KEY (namespace, id)
) STRICT;
CREATE INDEX IF NOT EXISTS memory_items_pool_position_idx ON memory_items(namespace, legacy_pool, position);
CREATE TABLE IF NOT EXISTS memory_item_sources (
  namespace TEXT NOT NULL, item_id TEXT NOT NULL, source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL, position INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  PRIMARY KEY (namespace, item_id, source_kind, ordinal),
  FOREIGN KEY (namespace, item_id) REFERENCES memory_items(namespace, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS memory_item_sources_source_idx ON memory_item_sources(namespace, source_kind, source_id);
CREATE INDEX IF NOT EXISTS memory_item_sources_lookup_idx ON memory_item_sources(namespace, item_id, source_kind, position);
CREATE INDEX IF NOT EXISTS memory_item_sources_pool_order_idx ON memory_item_sources(namespace, source_kind, item_id, position, ordinal);
CREATE TABLE IF NOT EXISTS memory_item_legacy_map (
  namespace TEXT NOT NULL, legacy_pool TEXT NOT NULL, legacy_id TEXT NOT NULL,
  item_id TEXT NOT NULL, ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (ambiguous IN (0, 1)),
  PRIMARY KEY (namespace, legacy_pool, legacy_id),
  UNIQUE (namespace, item_id)
) STRICT;
`;

type OldEvent = Record<string, SQLInputValue> & { namespace: string; id: string; temporal_json: string };
type OldExperience = { namespace: string; id: string; payload_json: string };

/** Called within the caller's schema-version transaction. Existing unified rows are never overwritten. */
export function migrateLegacyMemoryItems(db: DatabaseSync): void {
  db.exec(MEMORY_ITEM_SCHEMA);
  const pools: MemoryItemLegacyPool[] = ['events', 'agent_events', 'experiences'];
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const availablePools = pools.filter(pool => Boolean(tableExists.get(pool)));
  const occupied = new Map<string, Set<string>>();
  const reserved = new Map<string, Set<string>>();
  const reserve = (map: Map<string, Set<string>>, namespace: string, id: string): void => {
    let ids = map.get(namespace); if (!ids) map.set(namespace, ids = new Set()); ids.add(id);
  };
  for (const row of db.prepare('SELECT namespace, id FROM memory_items').all() as Array<{ namespace: string; id: string }>) reserve(occupied, row.namespace, row.id);
  for (const pool of availablePools) for (const row of db.prepare(`SELECT namespace, id FROM ${pool}`).all() as Array<{ namespace: string; id: string }>) reserve(reserved, row.namespace, row.id);
  const find = db.prepare('SELECT item_id FROM memory_item_legacy_map WHERE namespace = ? AND legacy_pool = ? AND legacy_id = ?');
  const putMap = db.prepare('INSERT INTO memory_item_legacy_map(namespace, legacy_pool, legacy_id, item_id) VALUES (?, ?, ?, ?)');
  const insertSource = db.prepare('INSERT INTO memory_item_sources(namespace, item_id, source_kind, source_id, position, ordinal) VALUES (?, ?, ?, ?, ?, ?)');
  const eventColumns = ['position', 'title', 'summary', 'narrative', 'tags_json', 'quotes_json', 'quotes_origin', 'source_block_id',
    'formed_turn', 'temporal_json', 'scope', 'criticality', 'confidence', 'status', 'superseded_by', 'mention_count',
    'last_adopted_turn', 'last_retrieved_at', 'pinned', 'floor_weight', 'forced_cap', 'created_at', 'updated_at'];
  const insertEvent = db.prepare(`INSERT INTO memory_items(namespace,id,kind,origin,legacy_pool,${eventColumns.join(',')},mentioned_at,happened_start,happened_end)
    VALUES (?,?, 'fact', ?, ?, ${eventColumns.map(() => '?').join(',')},?,?,?)`);
  const insertExperience = db.prepare(`INSERT INTO memory_items(namespace,id,kind,origin,legacy_pool,title,content,scope,status,created_at,updated_at,payload_json)
    VALUES (?,?,'experience','agent','experiences',?,?,?,?,?,?,?)`);
  for (const pool of availablePools) {
    const rows = db.prepare(`SELECT * FROM ${pool} ORDER BY namespace, id`).all() as unknown as Array<OldEvent | OldExperience>;
    for (const row of rows) {
      if (find.get(row.namespace, pool, row.id)) continue;
      let itemId = row.id;
      if (occupied.get(row.namespace)?.has(itemId)) {
        const digest = createHash('sha256').update(JSON.stringify([row.namespace, pool, row.id])).digest('hex');
        let n = 0;
        do { itemId = `legacy_${digest}_${n++}`; } while (occupied.get(row.namespace)?.has(itemId) || reserved.get(row.namespace)?.has(itemId));
      }
      reserve(occupied, row.namespace, itemId);
      if (pool === 'experiences') {
        const raw = (row as OldExperience).payload_json;
        const value = JSON.parse(raw) as { title: string; content: string; scope: string; status: string; createdAt: string; updatedAt: string; sourceMessageIds?: string[]; sourceEventIds?: string[] };
        insertExperience.run(row.namespace, itemId, value.title, value.content, value.scope, value.status, value.createdAt, value.updatedAt, raw);
        for (const [kind, ids] of [['message', value.sourceMessageIds ?? []], ['event', value.sourceEventIds ?? []]] as const)
          ids.forEach((id, position) => insertSource.run(row.namespace, itemId, kind, id, position, position));
      } else {
        const event = row as OldEvent;
        const temporal = JSON.parse(event.temporal_json) as { mentionedAt?: string; happenedStart?: string; happenedEnd?: string };
        insertEvent.run(row.namespace, itemId, pool === 'agent_events' ? 'agent' : null, pool,
          ...eventColumns.map(column => event[column] ?? null), temporal.mentionedAt ?? null, temporal.happenedStart ?? null, temporal.happenedEnd ?? null);
        const sourceTable = pool === 'events' ? 'event_sources' : 'agent_event_sources';
        const sources = tableExists.get(sourceTable)
          ? db.prepare(`SELECT message_id, position FROM ${sourceTable} WHERE namespace = ? AND event_id = ? ORDER BY position`).all(row.namespace, row.id) as Array<{ message_id: string; position: number }>
          : [];
        for (const [ordinal, source] of sources.entries()) insertSource.run(row.namespace, itemId, 'message', source.message_id, source.position, ordinal);
      }
      putMap.run(row.namespace, pool, row.id, itemId);
    }
  }
  db.exec(`UPDATE memory_item_legacy_map AS m SET ambiguous = 1
    WHERE EXISTS (SELECT 1 FROM memory_item_legacy_map AS other WHERE other.namespace = m.namespace AND other.legacy_id = m.legacy_id AND other.legacy_pool != m.legacy_pool)`);
}
