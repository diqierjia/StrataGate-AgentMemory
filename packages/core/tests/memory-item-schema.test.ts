import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MEMORY_ITEM_SCHEMA, migrateLegacyMemoryItems } from '../src/memory-item-schema.js';

function legacyDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE events(namespace TEXT,id TEXT,position INTEGER,title TEXT,summary TEXT,narrative TEXT,tags_json TEXT,quotes_json TEXT,
      quotes_origin TEXT,source_block_id TEXT,formed_turn INTEGER,temporal_json TEXT,scope TEXT,criticality TEXT,confidence REAL,status TEXT,
      superseded_by TEXT,mention_count INTEGER,last_adopted_turn INTEGER,last_retrieved_at TEXT,pinned INTEGER,floor_weight REAL,forced_cap REAL,created_at TEXT,updated_at TEXT);
    CREATE TABLE agent_events AS SELECT * FROM events WHERE 0;
    CREATE TABLE event_sources(namespace TEXT,event_id TEXT,message_id TEXT,position INTEGER);
    CREATE TABLE agent_event_sources(namespace TEXT,event_id TEXT,message_id TEXT,position INTEGER);
    CREATE TABLE experiences(namespace TEXT,id TEXT,payload_json TEXT);
    CREATE TABLE usage_receipts(namespace TEXT,event_ids_json TEXT);
    INSERT INTO events VALUES ('n','same',0,'fact','summary','narrative','[]','[]',NULL,'block',NULL,
      '{"mentionedAt":"2020","happenedStart":"2019"}','session','normal',0.75,'archived','target',3,4,NULL,1,0.2,NULL,'a','b');
    INSERT INTO agent_events SELECT namespace,id,position,'agent',summary,narrative,tags_json,quotes_json,quotes_origin,NULL,NULL,
      temporal_json,scope,criticality,confidence,'forgotten','other',mention_count,last_adopted_turn,last_retrieved_at,pinned,floor_weight,forced_cap,created_at,updated_at FROM events;
    INSERT INTO event_sources VALUES ('n','same','m2',1),('n','same','m1',0);
    INSERT INTO agent_event_sources VALUES ('n','same','a1',0);
    INSERT INTO experiences VALUES ('n','same','{"id":"same","title":"experience","content":"text","scope":"session","status":"needs-review","sourceMessageIds":["m2","m1"],"sourceEventIds":["same","missing"],"createdAt":"a","updatedAt":"b","extension":{"a":1}}');
    INSERT INTO usage_receipts VALUES ('n','["same","missing"]');
  `);
  return db;
}

describe('unified memory item migration helper', () => {
  it('accepts a fresh database and missing legacy pools or source tables', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_items').get()?.n).toBe(0);
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_item_legacy_map').get()?.n).toBe(0);
    } finally { db.close(); }
    const partial = legacyDatabase();
    try {
      partial.exec('DROP TABLE agent_events; DROP TABLE experiences; DROP TABLE event_sources; DROP TABLE agent_event_sources');
      partial.exec('BEGIN'); migrateLegacyMemoryItems(partial); partial.exec('COMMIT');
      expect(partial.prepare('SELECT COUNT(*) AS n FROM memory_items').get()?.n).toBe(1);
      expect(partial.prepare('SELECT COUNT(*) AS n FROM memory_item_sources').get()?.n).toBe(0);
    } finally { partial.close(); }
  });
  it('preserves collisions, nullable fields, source order, historical links and raw payload across repeated execution', () => {
    const db = legacyDatabase();
    try {
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      const rows = db.prepare('SELECT * FROM memory_items ORDER BY legacy_pool').all();
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map(row => row.id)).size).toBe(3);
      expect(rows.find(row => row.legacy_pool === 'events')).toMatchObject({ id: 'same', origin: null, status: 'archived', superseded_by: 'target', formed_turn: null, narrative: 'narrative', confidence: 0.75 });
      expect(rows.find(row => row.legacy_pool === 'agent_events')).toMatchObject({ origin: 'agent', status: 'forgotten', superseded_by: 'other', source_block_id: null, formed_turn: null });
      const experience = rows.find(row => row.legacy_pool === 'experiences')!;
      expect(JSON.parse(experience.payload_json as string).extension).toEqual({ a: 1 });
      expect(db.prepare('SELECT source_id FROM memory_item_sources WHERE item_id = ? AND source_kind = ? ORDER BY position').all(experience.id as string, 'message').map(row => row.source_id)).toEqual(['m2', 'm1']);
      expect(db.prepare('SELECT source_id FROM memory_item_sources WHERE item_id = ? AND source_kind = ? ORDER BY position').all(experience.id as string, 'event').map(row => row.source_id)).toEqual(['same', 'missing']);
      const maps = db.prepare('SELECT * FROM memory_item_legacy_map ORDER BY legacy_pool').all();
      expect(maps).toHaveLength(3); expect(maps.every(row => row.ambiguous === 1)).toBe(true);
      expect(db.prepare('SELECT event_ids_json FROM usage_receipts').get()?.event_ids_json).toBe('["same","missing"]');
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      expect(db.prepare('SELECT * FROM memory_item_legacy_map ORDER BY legacy_pool').all()).toEqual(maps);
      expect(db.prepare('SELECT * FROM memory_items ORDER BY legacy_pool').all()).toEqual(rows);
    } finally { db.close(); }
  });

  it('retains an empty legacy source block ID', () => {
    const db = legacyDatabase();
    try {
      db.exec("UPDATE events SET source_block_id = ''");
      migrateLegacyMemoryItems(db);
      expect(db.prepare("SELECT source_block_id FROM memory_items WHERE legacy_pool = 'events'").get()?.source_block_id).toBe('');
    } finally { db.close(); }
  });

  it('rolls back the entire migration when a legacy payload cannot be parsed', () => {
    const db = legacyDatabase();
    try {
      db.exec("UPDATE experiences SET payload_json = 'invalid'");
      db.exec('BEGIN');
      expect(() => migrateLegacyMemoryItems(db)).toThrow();
      db.exec('ROLLBACK');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_items'").get()).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n).toBe(1);
      expect(db.prepare('SELECT payload_json FROM experiences').get()?.payload_json).toBe('invalid');
    } finally { db.close(); }
  });

  it('reserves old ids and produces the same collision ids on identical databases', () => {
    const a = legacyDatabase();
    const b = legacyDatabase();
    try {
      for (const db of [a, b]) { db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT'); }
      const query = 'SELECT legacy_pool, legacy_id, item_id FROM memory_item_legacy_map ORDER BY legacy_pool';
      expect(a.prepare(query).all()).toEqual(b.prepare(query).all());
    } finally { a.close(); b.close(); }
  });

  it('never replaces a pre-existing unified row with an unmapped old record', () => {
    const db = legacyDatabase();
    try {
      db.exec(MEMORY_ITEM_SCHEMA);
      db.exec("INSERT INTO memory_items(namespace,id,kind,legacy_pool,status,created_at,updated_at,title) VALUES ('n','same','fact','events','active','a','b','pre-existing')");
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      expect(db.prepare("SELECT title FROM memory_items WHERE namespace='n' AND id='same'").get()?.title).toBe('pre-existing');
      expect(db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE namespace='n'").get()?.n).toBe(4);
      expect(db.prepare("SELECT item_id FROM memory_item_legacy_map WHERE namespace='n' AND legacy_pool='events' AND legacy_id='same'").get()?.item_id).not.toBe('same');
    } finally { db.close(); }
  });

  it('preserves distinct legacy sources with the same position', () => {
    const db = legacyDatabase();
    try {
      db.exec("UPDATE event_sources SET position = 0 WHERE message_id = 'm2'");
      db.exec('BEGIN'); migrateLegacyMemoryItems(db); db.exec('COMMIT');
      const sources = db.prepare("SELECT source_id, position FROM memory_item_sources WHERE namespace = 'n' AND item_id = 'same' ORDER BY ordinal").all();
      expect(sources).toHaveLength(2);
      expect(sources.map(source => source.position)).toEqual([0, 0]);
      expect(new Set(sources.map(source => source.source_id))).toEqual(new Set(['m1', 'm2']));
    } finally { db.close(); }
  });
});
