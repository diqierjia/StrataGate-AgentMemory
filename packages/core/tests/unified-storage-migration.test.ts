import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { StrataGate } from '../src/store.js';
import { SqliteStorage } from '../src/sqlite.js';

it('migrates a v14 collision and leaves the old constrained tables as inert snapshots', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'unified-v14-'));
  const filename = join(directory, 'memory.db');
  let storage: SqliteStorage | undefined;
  try {
    const memory = await StrataGate.open({ database: filename, namespace: 'ns', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'seed', l0Tags: [], l1Summary: 'seed', l2Keypoints: [], shouldExtract: false }) });
    const block = (await memory.appendTurn({ user: 'seed', assistant: 'ok' })).sealedBlock!;
    const event = await memory.addEvent({ id: 'collision', title: 'seed', summary: 'seed', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
    await memory.recordAgentEvent({ content: 'an agent memory' });
    memory.setEventVector('collision', 'model', 2, [1, 0]);
    await memory.close();
    let db = new DatabaseSync(filename);
    const columns = (db.prepare('PRAGMA table_info(events)').all() as Array<{name: string}>).map(c => c.name).join(',');
    db.exec(`INSERT INTO events (${columns}) SELECT ${columns} FROM memory_items WHERE legacy_pool='events';
      INSERT INTO agent_events (${columns}) SELECT ${columns} FROM memory_items WHERE legacy_pool='agent_events';
      INSERT INTO event_sources SELECT namespace,item_id,source_id,position FROM memory_item_sources WHERE item_id='collision' AND source_kind='message';
      UPDATE agent_events SET id='collision', source_block_id=NULL, formed_turn=NULL, status='forgotten', superseded_by='historical';
      UPDATE events SET formed_turn=NULL, status='archived', superseded_by='historical';`);
    const experience = { id: 'collision', title: 'lesson', content: 'body', scope: 'session', status: 'needs-review', sourceMessageIds: ['second','first'], sourceEventIds: ['collision','missing'], createdAt: 'a', updatedAt: 'b' };
    db.prepare('INSERT INTO experiences VALUES (?,?,?)').run('ns', 'collision', JSON.stringify(experience));
    db.prepare("INSERT INTO usage_receipts(namespace,receipt_id,event_ids_json,element_ids_json,audit_json,created_at) VALUES (?,?,?,?,?,?)").run('ns','unresolved','[\"missing\"]','[]','{}','a');
    db.exec(`DROP TRIGGER IF EXISTS event_vectors_orphan_insert; DROP TRIGGER IF EXISTS event_vectors_orphan_update; DROP TRIGGER IF EXISTS memory_items_space_delete; DROP TABLE memory_item_sources; DROP TABLE memory_item_legacy_map; DROP TABLE memory_items;
      UPDATE memory_spaces SET schema_version=14; PRAGMA user_version=14;`);
    // Recreate the v14 constraints to exercise the actual table rebuild.
    for (const [table, foreignKeys] of [
      ['events', ', FOREIGN KEY(namespace,source_block_id) REFERENCES blocks(namespace,id)'],
      ['agent_events', ', FOREIGN KEY(namespace,source_block_id) REFERENCES blocks(namespace,id)'],
      ['event_sources', ', FOREIGN KEY(namespace,event_id) REFERENCES events(namespace,id) ON DELETE CASCADE, FOREIGN KEY(namespace,message_id) REFERENCES messages(namespace,id)'],
      ['agent_event_sources', ', FOREIGN KEY(namespace,event_id) REFERENCES agent_events(namespace,id) ON DELETE CASCADE, FOREIGN KEY(namespace,message_id) REFERENCES messages(namespace,id)'],
    ] as const) {
      const definition = (db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table) as {sql: string}).sql;
      db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old; ${definition.replace(/\) STRICT$/, `${foreignKeys}) STRICT`)}; INSERT INTO ${table} SELECT * FROM ${table}_old; DROP TABLE ${table}_old;`);
    }
    const oldRows = Object.fromEntries(['events','agent_events','experiences','event_sources','agent_event_sources'].map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
    db.close();
    storage = new SqliteStorage({ filename, readonly: true });
    const old = (await storage.load('ns'))!.snapshot;
    expect(old.events[0]!.id).toBe(event.id);
    expect(old.agentEvents[0]!.id).toBe('collision');
    await storage.close(); storage = undefined;
    storage = new SqliteStorage({ filename });
    const loadedState = (await storage.load('ns'))!;
    const loaded = loadedState.snapshot;
    expect(loaded.events[0]).toMatchObject({ id: 'collision', status: 'archived', supersededBy: 'historical' });
    expect(loaded.agentEvents[0]).toMatchObject({ status: 'forgotten', supersededBy: 'historical' });
    expect(loaded.agentEvents[0]!.id).toMatch(/^legacy_[a-f0-9]{64}_0$/);
    expect(loaded.experiences![0]).toMatchObject({ status: 'needs-review', sourceMessageIds: ['second','first'], sourceEventIds: ['collision','missing'] });
    const checkNull = new DatabaseSync(filename, { readOnly: true });
    expect(checkNull.prepare("SELECT formed_turn FROM memory_items WHERE legacy_pool='events'").get()?.formed_turn).toBeNull();
    checkNull.close();
    loaded.experiences!.push({ ...experience, id: 'new-lesson', scope: 'session', status: 'needs-review' });
    await storage.save('ns', loaded, loadedState.revision);
    await storage.close(); storage = undefined;
    db = new DatabaseSync(filename); db.exec('PRAGMA foreign_keys=ON');
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_item_legacy_map WHERE ambiguous=1').get()?.n).toBe(3);
    expect(db.prepare("SELECT origin FROM memory_items WHERE legacy_pool='events'").get()?.origin).toBeNull();
    expect(db.prepare("SELECT formed_turn FROM memory_items WHERE legacy_pool='events'").get()?.formed_turn).toBeNull();
    for (const table of ['events','agent_events','event_sources','agent_event_sources']) expect(db.prepare(`PRAGMA foreign_key_list(${table})`).all()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n).toBe(1);
    for (const [table, rows] of Object.entries(oldRows)) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(rows);
    expect(db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE id='new-lesson'").get()?.n).toBe(1);
    expect(db.prepare("SELECT event_ids_json FROM usage_receipts WHERE receipt_id='unresolved'").get()?.event_ids_json).toBe('[\"missing\"]');
    expect(db.prepare("SELECT COUNT(*) AS n FROM event_vectors WHERE event_id='collision'").get()?.n).toBe(1);
    db.prepare('DELETE FROM messages WHERE namespace=?').run('ns');
    db.prepare('DELETE FROM blocks WHERE namespace=?').run('ns');
    db.close();
    storage = new SqliteStorage({ filename });
    expect((await storage.load('ns'))!.snapshot.agentEvents[0]!.id).toBe(loaded.agentEvents[0]!.id);
  } finally { await storage?.close(); await rm(directory, { recursive: true, force: true }); }
});


it('writes all three pools into the unified tables on a fresh database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'unified-fresh-'));
  const filename = join(directory, 'memory.db');
  let storage: SqliteStorage | undefined;
  try {
    const memory = await StrataGate.open({ database: filename, namespace: 'ns', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'seed', l0Tags: [], l1Summary: 'seed', l2Keypoints: [], shouldExtract: false }) });
    const block = (await memory.appendTurn({ user: 'seed', assistant: 'ok' })).sealedBlock!;
    await memory.addEvent({ id: 'fact', title: 'seed', summary: 'seed', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
    await memory.recordAgentEvent({ content: 'a separate agent memory' });
    await memory.close();
    storage = new SqliteStorage({ filename });
    const state = (await storage.load('ns'))!;
    state.snapshot.experiences = [{ id: 'lesson', title: 'lesson', content: 'body', scope: 'session', status: 'needs-review', sourceMessageIds: ['one','two'], sourceEventIds: ['fact'], createdAt: 'a', updatedAt: 'b' }];
    await storage.save('ns', state.snapshot, state.revision);
    await storage.close(); storage = undefined;
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      expect(db.prepare('SELECT legacy_pool FROM memory_items ORDER BY legacy_pool').all().map(row => row.legacy_pool)).toEqual(['agent_events','events','experiences']);
      for (const table of ['events','agent_events','experiences','event_sources','agent_event_sources']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
      expect(db.prepare("SELECT source_id FROM memory_item_sources WHERE item_id='lesson' AND source_kind='message' ORDER BY ordinal").all().map(row => row.source_id)).toEqual(['one','two']);
    } finally { db.close(); }
    storage = new SqliteStorage({ filename });
    expect((await storage.load('ns'))!.snapshot.experiences![0]!.status).toBe('needs-review');
  } finally { await storage?.close(); await rm(directory, { recursive: true, force: true }); }
});
