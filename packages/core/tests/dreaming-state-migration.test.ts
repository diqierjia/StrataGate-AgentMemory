import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { StrataGate } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dreaming-migration-')); roots.push(root);
  const filename = join(root, 'memory.db');
  const memory = await StrataGate.open({ database: filename, namespace: 'legacy' });
  await memory.close();
  return filename;
}
function legacy(filename: string, split: boolean, topics: boolean) {
  const db = new DatabaseSync(filename);
  db.exec(`DROP TABLE dreaming_state;
    CREATE TABLE memory_topic_state(namespace TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE memory_topics(namespace TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE memory_topic_jobs(namespace TEXT NOT NULL, id TEXT, position INTEGER, payload_json TEXT, lease_until TEXT);
    CREATE TABLE memory_topic_versions(namespace TEXT NOT NULL, kind TEXT, entry_key TEXT, version TEXT);
    PRAGMA user_version = 15; UPDATE memory_spaces SET schema_version = 15;`);
  for (const table of ['memory_topic_state', 'memory_topics', 'memory_topic_jobs', 'memory_topic_versions'])
    for (const action of ['INSERT', 'UPDATE', 'DELETE'])
      db.exec(`CREATE TRIGGER background_dirty_${table}_${action} AFTER ${action} ON ${table} BEGIN SELECT 1; END`);
  const dreaming = { id: 'run', status: 'running', waitingForProjection: true, checkpoint: { cursor: 4 }, changes: { items: [] } };
  const deferrals = { 'block-summary\0a': { version: 'v', reason: 'r', updatedAt: 't' }, 'topic-projection\0b': { version: 'x', reason: 'r', updatedAt: 't' } };
  const payload = { ...(split ? { storageFormat: 2, hasDreamingWatermark: true } : { topics: topics ? [{ id: 'topic' }] : [], jobs: [], projectedVersions: { a: 'old', b: 'b-ver' }, dreamingWatermark: { 'event:a': 'new' } }), dreaming, lastAutoDreamingAt: 'time', dreamingSnapshots: [{ id: 'snapshot' }], failedJobDeferrals: deferrals };
  db.prepare('INSERT INTO memory_topic_state VALUES (?, ?, ?)').run('legacy', JSON.stringify(payload), 'time');
  if (split) {
    db.prepare('INSERT INTO memory_topic_versions VALUES (?, ?, ?, ?)').run('legacy', 'projected', 'a', 'old');
    db.prepare('INSERT INTO memory_topic_versions VALUES (?, ?, ?, ?)').run('legacy', 'projected', 'b', 'b-ver');
    db.prepare('INSERT INTO memory_topic_versions VALUES (?, ?, ?, ?)').run('legacy', 'dreaming_watermark', 'event:a', 'new');
    if (topics) db.prepare('INSERT INTO memory_topics VALUES (?, ?, ?, ?, ?)').run('legacy', 'topic', 0, JSON.stringify({ id: 'topic' }), 'time');
  }
  db.close();
}
const hash = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
function names(db: DatabaseSync, type: string) { return (db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as Array<{name: string}>).map(x => x.name); }

it('creates only the new authority and no retired triggers', async () => {
  const file = await fixture(); const db = new DatabaseSync(file);
  try {
    expect(names(db, 'table')).toContain('dreaming_state');
    expect(names(db, 'table').filter(n => n.startsWith('memory_topic'))).toEqual([]);
    expect(names(db, 'trigger').filter(n => n.startsWith('background_dirty_memory_topic'))).toEqual([]);
  } finally { db.close(); }
});

it('drops every retired table and its triggers even when only auxiliary tables remain', async () => {
  const file = await fixture();
  const storage = new SqliteStorage({ filename: file });
  const db = new DatabaseSync(file);
  try {
    for (const table of ['memory_topic_jobs', 'memory_topic_versions']) {
      db.exec(`CREATE TABLE ${table}(namespace TEXT); CREATE TRIGGER background_dirty_${table}_INSERT AFTER INSERT ON ${table} BEGIN SELECT 1; END`);
    }
    expect(storage.dropRetiredLegacyTopicTables()).toBe(true);
    expect(storage.dropRetiredLegacyTopicTables()).toBe(false);
    expect(names(db, 'table').filter(n => n.startsWith('memory_topic'))).toEqual([]);
    expect(names(db, 'trigger').filter(n => n.startsWith('background_dirty_memory_topic'))).toEqual([]);
  } finally { db.close(); await storage.close(); }
});

it.each([true, false])('migrates legacy format split=%s, preserves topics until export and is idempotent', async split => {
  const file = await fixture(); legacy(file, split, true);
  const storage = new SqliteStorage({ filename: file });
  try {
    const state = (await storage.load('legacy'))!.snapshot.memoryTopicState!;
    expect(state.dreaming).toMatchObject({ status: 'paused', pauseReason: 'replan', replanRequired: true, leaseUntil: null, checkpoint: { cursor: 4 }, changes: { items: [] } });
    expect(state.dreaming).not.toHaveProperty('waitingForProjection');
    expect(state.dreamingWatermark).toEqual({ 'event:a': 'new', 'event:b': 'b-ver' });
    expect(state.lastAutoDreamingAt).toBe('time');
    expect(state.dreamingSnapshots).toEqual([{ id: 'snapshot' }]);
    expect(Object.keys(state.failedJobDeferrals!)).toEqual(['block-summary\0a']);
    expect(storage.listLegacyTopicNamespaces()).toEqual([{ namespace: 'legacy', topics: [{ id: 'topic' }] }]);
    const db = new DatabaseSync(file);
    try { expect(names(db, 'table')).not.toContain('memory_topic_jobs'); expect(names(db, 'table')).not.toContain('memory_topic_versions'); expect(names(db, 'trigger').filter(n => n.startsWith('background_dirty_memory_topic'))).toEqual([]); } finally { db.close(); }
    const guard = new DatabaseSync(file);
    try {
      for (const table of ['memory_topic_state', 'memory_topics']) for (const action of ['INSERT', 'UPDATE', 'DELETE'])
        guard.exec(`CREATE TRIGGER guard_${table}_${action} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT, 'retired write'); END`);
    } finally { guard.close(); }
    const loaded = (await storage.load('legacy'))!;
    await storage.save('legacy', loaded.snapshot, loaded.revision);
    expect(storage.listLegacyTopicNamespaces()).toEqual([{ namespace: 'legacy', topics: [{ id: 'topic' }] }]);
    expect(storage.dropRetiredLegacyTopicTables()).toBe(true);
    expect(storage.dropRetiredLegacyTopicTables()).toBe(false);
  } finally { await storage.close(); }
  const again = new SqliteStorage({ filename: file });
  try { expect(again.listLegacyTopicNamespaces()).toEqual([]); expect((await again.load('legacy'))!.snapshot.memoryTopicState!.dreamingWatermark).toEqual({ 'event:a': 'new', 'event:b': 'b-ver' }); } finally { await again.close(); }
});

it.each([true, false])('drops empty legacy tables and supports unmodified read-only v15 split=%s', async split => {
  const file = await fixture(); legacy(file, split, false);
  const before = await hash(file);
  const reader = new SqliteStorage({ filename: file, readonly: true });
  try {
    expect(reader.readTopicStateMeta('legacy')!.dreaming).toMatchObject({ status: 'running', waitingForProjection: true });
    expect((await reader.load('legacy'))!.snapshot.memoryTopicState!.projectedVersions).toEqual({ a: 'old', b: 'b-ver' });
    expect(() => reader.dropRetiredLegacyTopicTables()).toThrow();
  } finally { await reader.close(); }
  expect(await hash(file)).toBe(before);
  const storage = new SqliteStorage({ filename: file });
  try { expect(storage.listLegacyTopicNamespaces()).toEqual([]); const db = new DatabaseSync(file); try { expect(names(db, 'table').filter(n => n.startsWith('memory_topic'))).toEqual([]); } finally { db.close(); } } finally { await storage.close(); }
});

it('rolls back schema and old tables when legacy state is corrupt', async () => {
  const file = await fixture(); legacy(file, true, true);
  const db = new DatabaseSync(file);
  try { db.prepare('UPDATE memory_topic_state SET state_json = ? WHERE namespace = ?').run('{broken', 'legacy'); }
  finally { db.close(); }
  expect(() => new SqliteStorage({ filename: file })).toThrow();
  const verify = new DatabaseSync(file, { readOnly: true });
  try {
    expect(verify.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 15 });
    expect(names(verify, 'table')).not.toContain('dreaming_state');
    expect(names(verify, 'table')).toEqual(expect.arrayContaining(['memory_topic_state', 'memory_topics', 'memory_topic_jobs', 'memory_topic_versions']));
  } finally { verify.close(); }
});
