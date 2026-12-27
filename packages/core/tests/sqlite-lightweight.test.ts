import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/sqlite.js';
import { StrataGate, eventDuplicateFingerprint, type DuplicateReviewUndo } from '../src/index.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'stratagate-light-')); roots.push(root);
  const filename = join(root, 'memory.db');
  const memory = await StrataGate.open({ database: filename, namespace: 'ns', blockTurnSize: 1 });
  await memory.appendTurn({ user: 'original content', assistant: 'saved' }, { deferDerivation: true });
  return { filename, memory };
}

describe('lightweight SQLite access', () => {
  it('reads legacy navigation without full source payloads while preserving quote provenance', async () => {
    const { filename, memory } = await fixture();
    const block = memory.listBlocks()[0]!;
    await memory.addEvent({ title: 'legacy quote', summary: 'summary', sourceBlockId: block.id,
      sourceMessageIds: [block.l5Raw[0]!.id], quotes: ['original content'], temporal: {} });
    await memory.close();
    const db = new Database(filename);
    db.exec('DROP TABLE event_metadata; UPDATE memory_spaces SET schema_version = 12; PRAGMA user_version = 12');
    db.close();
    const storage = new SqliteStorage({ filename, readonly: true });
    try {
      const full = (await storage.load('ns'))!.snapshot;
      const load = vi.spyOn(storage, 'load');
      const model = storage.readEventModelWithRevision('ns')!.model;
      expect(load).not.toHaveBeenCalled();
      expect(model.events[0]!.quotesOrigin).toBe(full.events[0]!.quotesOrigin);
      expect(model.blocks[0]!.l3Condensed).toBe('');
    } finally { storage.close(); }
  });

  it('reads empty Dreaming metadata from a pre-topic database without creating tables', async () => {
    const { filename, memory } = await fixture(); await memory.close();
    const db = new Database(filename);
    db.exec('DROP TABLE memory_topic_state');
    db.close();
    const storage = new SqliteStorage({ filename, readonly: true });
    try {
      expect(storage.readTopicStateMeta('ns')).toEqual({ revision: expect.any(Number) });
      expect(storage.listTopicStateMetas()).toEqual([{ namespace: 'ns', revision: expect.any(Number) }]);
    } finally { storage.close(); }
  });

  it('uses indexed plans after upgrading an existing database without a schema version change', async () => {
    const { filename, memory } = await fixture(); await memory.close();
    let db = new Database(filename);
    const names = ['events_namespace_position_idx', 'agent_events_namespace_position_idx', 'event_sources_namespace_event_position_idx', 'event_sources_namespace_message_idx', 'agent_event_sources_namespace_event_position_idx', 'agent_event_sources_namespace_message_idx', 'memory_topics_namespace_position_idx', 'memory_topic_jobs_namespace_position_idx'];
    const version = db.pragma('user_version', { simple: true });
    for (const name of names) db.exec(`DROP INDEX ${name}`);
    db.close();
    const storage = new SqliteStorage({ filename }); storage.close();
    db = new Database(filename); db.pragma('foreign_keys = ON');
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(version);
      const queries = [
        ['SELECT * FROM events WHERE namespace = ? ORDER BY position', ['ns']],
        ['SELECT * FROM agent_events WHERE namespace = ? ORDER BY position', ['ns']],
        ['SELECT event_id, message_id, position FROM event_sources WHERE namespace = ? ORDER BY event_id, position', ['ns']],
        ['SELECT event_id, message_id, position FROM agent_event_sources WHERE namespace = ? ORDER BY event_id, position', ['ns']],
        ['SELECT payload_json FROM memory_topics WHERE namespace = ? ORDER BY position', ['ns']],
        ['SELECT payload_json, lease_until FROM memory_topic_jobs WHERE namespace = ? ORDER BY position', ['ns']],
        ['DELETE FROM messages WHERE namespace = ? AND id = ?', ['ns', 'id']],
        ['DELETE FROM event_vectors WHERE namespace = ? AND NOT EXISTS (SELECT 1 FROM events WHERE namespace = ? AND id = event_vectors.event_id) AND NOT EXISTS (SELECT 1 FROM agent_events WHERE namespace = ? AND id = event_vectors.event_id)', ['ns', 'ns', 'ns']],
      ] as const;
      for (const [sql, args] of queries) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
        expect(plan.map(row => row.detail).join('\n'), sql).not.toMatch(/\bSCAN\b|USE TEMP B-TREE/i);
      }
      const deletePlan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM messages WHERE namespace = ? AND id = ?').all('ns', 'id') as Array<{ detail: string }>;
      expect(deletePlan.map(row => row.detail).join(' ')).toContain('event_sources_namespace_message_idx');
      expect(deletePlan.map(row => row.detail).join(' ')).toContain('agent_event_sources_namespace_message_idx');
    } finally { db.close(); }
  });

  it('migrates legacy dirty namespaces and filters external deletes on readonly and writable connections', async () => {
    const { filename, memory } = await fixture();
    const event = await memory.recordAgentEvent({ content: 'A real vector event' });
    memory.setEventVector(event.eventId!, 'model', 2, [1, 0]);
    await memory.close();
    let db = new Database(filename);
    db.exec(`CREATE TABLE event_vectors_orphan_dirty (namespace TEXT PRIMARY KEY) STRICT;
      CREATE TRIGGER event_vectors_orphan_insert AFTER INSERT ON event_vectors BEGIN INSERT OR IGNORE INTO event_vectors_orphan_dirty VALUES (new.namespace); END;
      CREATE TRIGGER event_vectors_orphan_update AFTER UPDATE ON event_vectors BEGIN INSERT OR IGNORE INTO event_vectors_orphan_dirty VALUES (new.namespace); END;
      CREATE TRIGGER events_orphan_delete AFTER DELETE ON events BEGIN INSERT OR IGNORE INTO event_vectors_orphan_dirty VALUES (old.namespace); END;
      CREATE TRIGGER agent_events_orphan_delete AFTER DELETE ON agent_events BEGIN INSERT OR IGNORE INTO event_vectors_orphan_dirty VALUES (old.namespace); END;`);
    db.prepare('INSERT INTO event_vectors(namespace,event_id,model,dimension,vector_json,created_at) VALUES (?,?,?,?,?,?)').run('old', 'orphan', 'model', 2, '[1,0]', 'now');
    db.close();
    const storage = new SqliteStorage({ filename });
    db = new Database(filename);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('event_vectors_orphan_dirty','event_vectors_orphan_insert','event_vectors_orphan_update','events_orphan_delete','agent_events_orphan_delete')").all()).toEqual([]);
    expect(db.prepare('SELECT * FROM event_vectors WHERE namespace = ?').all('old')).toEqual([]);
    const readonly = new SqliteStorage({ filename, readonly: true });
    expect(readonly.listEventVectorIds('ns', 'model').has(event.eventId!)).toBe(true);
    expect(storage.listEventVectorIds('ns', 'model').has(event.eventId!)).toBe(true);
    db.prepare('DELETE FROM agent_events WHERE namespace = ? AND id = ?').run('ns', event.eventId);
    expect(readonly.listEventVectorIds('ns', 'model').size).toBe(0);
    expect(readonly.getEventVector('ns', event.eventId!, 'model')).toBeNull();
    expect(db.prepare('SELECT * FROM event_vectors WHERE namespace = ?').all('ns')).toHaveLength(1);
    expect(storage.listEventVectorIds('ns', 'model').size).toBe(0);
    expect(db.prepare('SELECT * FROM event_vectors WHERE namespace = ?').all('ns')).toEqual([]);
    storage.setEventVector('ns', event.eventId!, 'model', 2, [1, 0]);
    expect(db.prepare('SELECT * FROM event_vectors WHERE namespace = ?').all('ns')).toEqual([]);
    readonly.close(); storage.close(); db.close();
  });

  it('reads metadata on readonly connections and updates only changed settings with a revision bump', async () => {
    const { filename, memory } = await fixture(); await memory.close();
    const storage = new SqliteStorage({ filename });
    const old = storage.readTopicStateMeta('ns')!;
    expect(storage.hasNamespace('ns')).toBe(true); expect(storage.hasNamespace('missing')).toBe(false);
    expect(storage.updateSpaceSettings('missing', { blockTurnSize: 3 })).toBe(false);
    expect(storage.updateSpaceSettings('ns', { blockTurnSize: 1 })).toBe(false);
    expect(storage.readTopicStateMeta('ns')!.revision).toBe(old.revision);
    expect(() => storage.updateSpaceSettings('ns', { blockTurnSize: 0 })).toThrow();
    expect(() => storage.updateSpaceSettings('ns', { blockDecayLambda: -1 })).toThrow();
    expect(() => storage.updateSpaceSettings('ns', { eventDecayLambda: Infinity })).toThrow();
    expect(storage.updateSpaceSettings('ns', { blockTurnSize: 3, blockDecayLambda: 0, eventDecayLambda: 0 })).toBe(true);
    expect(storage.readTopicStateMeta('ns')!.revision).toBe(old.revision + 1);
    storage.close();
    const db = new Database(filename);
    db.prepare('UPDATE memory_topic_state SET state_json = ? WHERE namespace = ?').run(JSON.stringify({ dreaming: { active: true }, lastAutoDreamingAt: 'yesterday', topics: [] }), 'ns'); db.close();
    const readonly = new SqliteStorage({ filename, readonly: true });
    try {
      expect(readonly.readTopicStateMeta('ns')).toMatchObject({ revision: old.revision + 1, dreaming: { active: true }, lastAutoDreamingAt: 'yesterday' });
      expect(readonly.listTopicStateMetas()).toContainEqual({ namespace: 'ns', revision: old.revision + 1, dreaming: { active: true }, lastAutoDreamingAt: 'yesterday' });
      expect(readonly.readTopicStateMeta('missing')).toBeNull();
      const result = readonly.readEventModelWithRevision('ns')!;
      expect(result.revision).toBe(old.revision + 1);
      const id = result.model.blocks[0]!.l5Raw[0]!.id;
      expect(readonly.loadMessageContents('ns', [id]).get(id)).toBe('original content');
    } finally { readonly.close(); }
    const split = new Database(filename);
    split.prepare('UPDATE memory_topic_state SET state_json = ? WHERE namespace = ?').run(JSON.stringify({ storageFormat: 2, lastAutoDreamingAt: 'today' }), 'ns'); split.close();
    const readSplit = new SqliteStorage({ filename, readonly: true });
    try { expect(readSplit.readTopicStateMeta('ns')).toEqual({ revision: old.revision + 1, lastAutoDreamingAt: 'today' }); }
    finally { readSplit.close(); }
  });
});

describe('duplicate review capture', () => {
  it.each(['memory', 'sqlite'] as const)('never exports the full snapshot and restores a failed journal in %s mode', async mode => {
    const root = await mkdtemp(join(tmpdir(), 'stratagate-review-')); roots.push(root);
    const memory = mode === 'memory' ? StrataGate.inMemory({ blockTurnSize: 1 }) : await StrataGate.open({ database: join(root, 'memory.db'), namespace: 'ns', blockTurnSize: 1 });
    async function add() {
      const block = (await memory.appendTurn({ user: 'source', assistant: 'saved' }, { deferDerivation: true })).sealedBlock!;
      return memory.addEvent({ title: 'same', summary: 'same fact', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
    }
    const a = await add(), b = await add();
    const pair = { leftId: a.id, rightId: b.id, leftFingerprint: eventDuplicateFingerprint(a), rightFingerprint: eventDuplicateFingerprint(b), exact: false, similarity: .9 };
    const before = memory.exportSnapshot();
    const spy = vi.spyOn(memory, 'exportSnapshot');
    await expect(memory.reviewDuplicateEvents(pair, a.id, 'select', () => { throw new Error('journal failed'); })).rejects.toThrow('journal failed');
    expect(spy).not.toHaveBeenCalled();
    expect(memory.listAllEvents()).toEqual([...before.events, ...before.agentEvents]);
    let undo!: DuplicateReviewUndo;
    expect(await memory.reviewDuplicateEvents(pair, a.id, 'select', value => { undo = value; })).toBe(true);
    expect(await memory.undoDuplicateReview(undo)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(memory.exportSnapshot().events).toEqual(before.events);
    await memory.close();
  });
});
