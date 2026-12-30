import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StrataGate,
  MEMORY_TOPIC_PROJECTOR_VERSION,
  memoryTopicEventFingerprint,
  type EventCard,
  type MemoryTopicState,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDb(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return join(dir, 'memory.db');
}

const summarizer = async () => ({
  l0Title: 'turns',
  l0Tags: ['tag'],
  l1Summary: 'summary',
  l2Keypoints: ['point'],
  shouldExtract: false,
});

describe('Issue #265 P0: event_vectors binary BLOB storage and Float32Array cache', () => {
  it('stores new vectors as compact 4-byte Float32 BLOBs with a (namespace, model) index', async () => {
    const filename = await tempDb('sg-vec-blob-');
    const storage = new SqliteStorage({ filename });
    try {
      const seed = await StrataGate.openWithStorage({ storage, namespace: 'ns', idFactory: () => 'evt_1' });
      await seed.recordAgentEvent({ content: 'vector fixture' });
      const vec = Array.from({ length: 128 }, (_, i) => (i % 2 === 0 ? 0.5 : -0.25));
      storage.setEventVector('ns', 'evt_1', 'embed-a', 128, vec, 'hash-1');

      const inspect = new DatabaseSync(filename, { readOnly: true });
      try {
        const row = inspect.prepare(
          'SELECT dimension, vector_json, vector_blob, content_hash FROM event_vectors WHERE namespace = ? AND event_id = ? AND model = ?',
        ).get('ns', 'evt_1', 'embed-a') as {
          dimension: number;
          vector_json: string;
          vector_blob: Uint8Array;
          content_hash: string | null;
        };
        expect(row.dimension).toBe(128);
        expect(row.vector_json).toBe('');
        expect(row.vector_blob).toBeInstanceOf(Uint8Array);
        expect(row.vector_blob.byteLength).toBe(128 * 4);
        expect(row.content_hash).toBe('hash-1');

        const idx = inspect.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'event_vectors_namespace_model_idx'",
        ).get() as { name: string } | undefined;
        expect(idx?.name).toBe('event_vectors_namespace_model_idx');
      } finally {
        inspect.close();
      }

      const loaded = storage.listEventFloat32Vectors('ns', 'embed-a');
      const entry = loaded.get('evt_1')!;
      expect(entry.vector).toBeInstanceOf(Float32Array);
      expect(entry.vector.length).toBe(128);
      expect(entry.vector[0]).toBeCloseTo(0.5);
      expect(entry.vector[1]).toBeCloseTo(-0.25);
      expect(entry.norm).toBeCloseTo(Math.sqrt(64 * 0.25 + 64 * 0.0625));
      expect(entry.contentHash).toBe('hash-1');
    } finally {
      await storage.close();
    }
  });

  it('reads legacy vector_json rows without writing in readonly mode and lazily upgrades them on writable load', async () => {
    const filename = await tempDb('sg-vec-legacy-');
    const setup = await StrataGate.open({ database: filename, namespace: 'ns', blockTurnSize: 1, summarizer });
    let eventId = '';
    try {
      const recorded = await setup.recordAgentEvent({ content: 'Legacy vector card', category: 'preference', threadId: 't1' });
      eventId = recorded.eventId!;
    } finally {
      await setup.close();
    }

    // Seed a legacy vector_json-only row (vector_blob IS NULL).
    const raw = new DatabaseSync(filename);
    try {
      raw.prepare(
        'INSERT OR REPLACE INTO event_vectors (namespace, event_id, model, dimension, vector_json, vector_blob, content_hash, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      ).run('ns', eventId, 'legacy-model', 4, '[1,0.5,-0.5,0]', 'h-legacy', '2026-10-01T00:00:00.000Z');
    } finally {
      raw.close();
    }

    // Read-only open reads the legacy JSON vector without mutating the DB.
    const beforeBytes = await readFile(filename);
    const reader = new SqliteStorage({ filename, readonly: true });
    try {
      const ro = reader.listEventFloat32Vectors('ns', 'legacy-model').get(eventId)!;
      expect(Array.from(ro.vector)).toEqual([1, 0.5, -0.5, 0]);
      expect(ro.contentHash).toBe('h-legacy');
    } finally {
      await reader.close();
    }
    expect((await readFile(filename)).equals(beforeBytes)).toBe(true);

    // Writable open decodes once and lazily converts the row to vector_blob.
    const writer = new SqliteStorage({ filename });
    try {
      const rw = writer.listEventFloat32Vectors('ns', 'legacy-model').get(eventId)!;
      expect(Array.from(rw.vector)).toEqual([1, 0.5, -0.5, 0]);
    } finally {
      await writer.close();
    }

    const verify = new DatabaseSync(filename, { readOnly: true });
    try {
      const row = verify.prepare(
        'SELECT vector_json, vector_blob FROM event_vectors WHERE namespace = ? AND event_id = ? AND model = ?',
      ).get('ns', eventId, 'legacy-model') as { vector_json: string; vector_blob: Uint8Array | null };
      expect(row.vector_json).toBe('');
      expect(row.vector_blob).toBeInstanceOf(Uint8Array);
      expect(row.vector_blob!.byteLength).toBe(16);
    } finally {
      verify.close();
    }
  });

  it('caches Float32Array partitions in memory, updates incrementally, and invalidates across connections via PRAGMA data_version', async () => {
    const filename = await tempDb('sg-vec-cache-');
    const a = new SqliteStorage({ filename });
    const b = new SqliteStorage({ filename });
    try {
      const seed = await StrataGate.openWithStorage({ storage: a, namespace: 'ns', idFactory: () => 'evt_1' });
      await seed.recordAgentEvent({ content: 'first preference' });
      const loaded = (await a.load('ns'))!;
      loaded.snapshot.agentEvents.push(...['evt_2', 'evt_3'].map(id => ({ ...structuredClone(loaded.snapshot.agentEvents[0]!), id })));
      await a.save('ns', loaded.snapshot, loaded.revision);
      a.setEventVector('ns', 'evt_1', 'm', 3, [1, 0, 0], 'h1');
      const first = a.listEventFloat32Vectors('ns', 'm');
      const second = a.listEventFloat32Vectors('ns', 'm');
      expect(second).toBe(first); // exact cached map reference

      // Local write updates the cached map in place without forcing reload.
      a.setEventVector('ns', 'evt_2', 'm', 3, [0, 1, 0], 'h2');
      const afterLocal = a.listEventFloat32Vectors('ns', 'm');
      expect(afterLocal).toBe(first);
      expect(afterLocal.size).toBe(2);

      // Local delete evicts from the cached map in place.
      expect(a.deleteEventVector('ns', 'evt_1', 'm')).toBe(1);
      expect(a.listEventFloat32Vectors('ns', 'm').has('evt_1')).toBe(false);

      // External write from a second connection bumps PRAGMA data_version on `a`.
      b.setEventVector('ns', 'evt_3', 'm', 3, [0, 0, 1], 'h3');
      const afterExternal = a.listEventFloat32Vectors('ns', 'm');
      expect(afterExternal).not.toBe(first);
      expect(afterExternal.has('evt_2')).toBe(true);
      expect(afterExternal.has('evt_3')).toBe(true);
      expect(Array.from(afterExternal.get('evt_3')!.vector)).toEqual([0, 0, 1]);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('Issue #265 lexical read and append', () => {
  it('restores 160,000 Events and elements without overflowing the argument stack', async () => {
    const memory = StrataGate.inMemory({ blockTurnSize: 1 });
    try {
      const block = (await memory.appendTurn({ user: 'seed', assistant: 'ok' }, { deferDerivation: true })).sealedBlock!;
      const event = await memory.addEvent({ title: 'seed', summary: 'seed', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
      const snapshot = memory.exportSnapshot();
      snapshot.events = Array.from({ length: 160_000 }, (_, i) => ({ ...event, id: i === 0 ? event.id : `event-${i}`, status: 'archived' as const }));
      snapshot.elements = Array.from({ length: 160_000 }, (_, i) => ({ id: `element-${i}`, name: 'element', type: 'project' as const, aliases: [], currentState: '', sourceEventIds: [], sourceMessageIds: [], facts: [], weight: event.weight, createdAt: event.createdAt, updatedAt: event.updatedAt }));
      const internal = memory as unknown as { restoreSnapshot(snapshot: ReturnType<StrataGate['exportSnapshot']>, committed: boolean, owned: boolean): void };
      expect(() => internal.restoreSnapshot(snapshot, false, true)).not.toThrow();
      expect(memory.listEvents()).toHaveLength(160_000);
      expect(memory.listElements()).toHaveLength(160_000);
    } finally { await memory.close(); }
  }, 30_000);

  it('detects each populated namespace table independently', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const database = (storage as unknown as { database: DatabaseSync }).database;
    try {
      database.exec('PRAGMA foreign_keys = OFF');
      expect(storage.hasNamespaceMemory('empty')).toBe(false);
      for (const table of ['memory_items', 'blocks']) {
        const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
        const required = columns.filter(column => column.notnull && column.dflt_value === null);
        const values = required.map(column => column.name === 'namespace' ? table
          : column.name === 'processing_status' ? 'pending'
          : column.name === 'kind' ? 'fact'
          : column.name === 'legacy_pool' ? 'events'
            : column.type === 'TEXT' ? 'x' : 0);
        database.prepare(`INSERT INTO ${table} (${required.map(column => column.name).join(', ')}) VALUES (${required.map(() => '?').join(', ')})`).run(...values);
        expect(storage.hasNamespaceMemory(table)).toBe(true);
      }
      expect(storage.hasNamespaceMemory('empty')).toBe(false);
    } finally { await storage.close(); }
  });

  it('keeps append on commitRecords after an untracked Event search', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'search-fast', blockTurnSize: 1 });
    try {
      const block = (await memory.appendTurn({ user: 'seed', assistant: 'ok' }, { deferDerivation: true })).sealedBlock!;
      await memory.addEvent({ title: 'SQLite 决策', summary: 'fast path', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
      const temporal = memory.listEvents()[0]!.temporal;
      await memory.searchEvents('SQLite', { trackRetrieval: false });
      expect(memory.listEvents()[0]!.temporal).toBe(temporal);
      const records = vi.spyOn(storage, 'commitRecords');
      const full = vi.spyOn(storage, 'saveChanges');
      await memory.appendTurn({ user: 'next', assistant: 'ok' }, { deferProcessing: true });
      expect(records).toHaveBeenCalledWith('search-fast', expect.any(Number), expect.objectContaining({ kind: 'append' }));
      expect(full).not.toHaveBeenCalled();
      records.mockRestore(); full.mockRestore();
    } finally { await memory.close(); }
  });
});

describe('Issue #265 P2: memory_topic_state split tables, Dreaming pruning, and hot-path speedups', () => {
  it('persists topics, jobs, and version maps into normalized tables with delta-only updates and single-row lease heartbeats', async () => {
    const filename = await tempDb('sg-topic-split-');
    let seq = 0;
    let nowMs = Date.parse('2026-10-01T00:00:00.000Z');
    const memory = await StrataGate.open({
      database: filename,
      namespace: 'ns',
      blockTurnSize: 1,
      idFactory: (p) => `${p}_${++seq}`,
      now: () => new Date(nowMs),
      disableElementProjection: true,
      summarizer,
    });
    const audit = new DatabaseSync(filename);
    try {
      await memory.appendTurn({ user: 'First turn', assistant: 'Ok', threadId: 't1' }, { deferDerivation: true });
      const block = memory.listBlocks()[0]!;
      const e1 = await memory.addEvent({
        title: 'Event 1', summary: 'Alpha fact', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      });
      const e2 = await memory.addEvent({
        title: 'Event 2', summary: 'Beta fact', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      });

      const ctx1 = (await memory.claimNextTopicProjection())!;
      await memory.completeTopicProjection(ctx1.jobId, {
        topics: [
          { title: 'Topic One', description: 'Desc 1', sourceEventIds: [e1.id], sections: [{ title: 'S1', sourceEventIds: [e1.id] }], overview: [] },
          { title: 'Topic Two', description: 'Desc 2', sourceEventIds: [e2.id], sections: [{ title: 'S2', sourceEventIds: [e2.id] }], overview: [] },
        ],
      });

      // Confirm split storageFormat=2 and slim memory_topic_state row.
      const metaRow = audit.prepare('SELECT state_json FROM memory_topic_state WHERE namespace = ?').get('ns') as { state_json: string };
      const meta = JSON.parse(metaRow.state_json);
      expect(meta.storageFormat).toBe(2);
      expect(meta.topics).toBeUndefined();
      expect(meta.jobs).toBeUndefined();
      expect(meta.projectedVersions).toBeUndefined();

      const topicCount = (audit.prepare('SELECT COUNT(*) AS c FROM memory_topics WHERE namespace = ?').get('ns') as { c: number }).c;
      expect(topicCount).toBe(2);
      const versionCount = (audit.prepare("SELECT COUNT(*) AS c FROM memory_topic_versions WHERE namespace = ? AND kind = 'projected'").get('ns') as { c: number }).c;
      expect(versionCount).toBe(2);

      // Add a 3rd event and claim a running topic job.
      const e3 = await memory.addEvent({
        title: 'Event 3', summary: 'Gamma fact', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      });
      const ctx2 = (await memory.claimNextTopicProjection())!;

      // Attach write-audit triggers across all topic tables.
      audit.exec('CREATE TABLE topic_writes (tbl TEXT, row_id TEXT)');
      audit.exec("CREATE TRIGGER t_meta AFTER UPDATE ON memory_topic_state BEGIN INSERT INTO topic_writes VALUES ('state', NEW.namespace); END");
      audit.exec("CREATE TRIGGER t_topics AFTER UPDATE ON memory_topics BEGIN INSERT INTO topic_writes VALUES ('topics', NEW.id); END");
      audit.exec("CREATE TRIGGER t_jobs AFTER UPDATE ON memory_topic_jobs BEGIN INSERT INTO topic_writes VALUES ('jobs', NEW.id); END");
      audit.exec("CREATE TRIGGER t_versions AFTER UPDATE ON memory_topic_versions BEGIN INSERT INTO topic_writes VALUES ('versions', NEW.entry_key); END");

      // Single-row topic lease heartbeat touches ONLY memory_topic_jobs for that job.
      const storage = new SqliteStorage({ filename });
      try {
        const runningJob = memory.listTopicProjectionJobs().find((j) => j.id === ctx2.jobId)!;
        const renewed = await storage.renewDerivationLease('ns', 'topic', runningJob.id, runningJob.attempts, runningJob.updatedAt, nowMs + 10_000);
        expect(renewed).not.toBeNull();
        expect(audit.prepare('SELECT tbl, row_id FROM topic_writes').all()).toEqual([{ tbl: 'jobs', row_id: ctx2.jobId }]);
      } finally {
        await storage.close();
      }
      await memory.reloadFromStorage();

      // Completing a projection that touches only Topic One must NOT update Topic Two.
      audit.exec('DELETE FROM topic_writes');
      const topicOne = memory.listMemoryTopics().find((t) => t.title === 'Topic One')!;
      nowMs += 15_000;
      await memory.completeTopicProjection(ctx2.jobId, {
        topics: [{
          topicId: topicOne.id,
          title: 'Topic One',
          description: 'Desc 1',
          sourceEventIds: [e3.id],
          sections: [{ title: 'S1', sourceEventIds: [e3.id] }],
          overview: [],
        }],
      });
      const updatedTopics = (audit.prepare("SELECT row_id FROM topic_writes WHERE tbl = 'topics'").all() as Array<{ row_id: string }>).map((r) => r.row_id);
      expect(updatedTopics).toEqual([topicOne.id]);

      // Searching events updates lastRetrievedAt via commitRecords fast-path without touching topic tables.
      audit.exec('DELETE FROM topic_writes');
      const commitSpy = vi.spyOn(SqliteStorage.prototype, 'commitRecords');
      const hits = await memory.searchEvents('Alpha');
      expect(hits.length).toBeGreaterThan(0);
      expect(commitSpy).toHaveBeenCalledWith('ns', expect.any(Number), expect.objectContaining({ kind: 'event-retrieved' }));
      expect(audit.prepare('SELECT tbl FROM topic_writes').all()).toEqual([]);
      commitSpy.mockRestore();

      // Reopen round-trip matches snapshot faithfully.
      const expected = memory.exportSnapshot();
      await memory.close();
      const reopened = await StrataGate.open({
        database: filename,
        namespace: 'ns',
        blockTurnSize: 1,
        now: () => new Date(nowMs),
        summarizer,
      });
      try {
        expect(reopened.exportSnapshot().memoryTopicState).toEqual(JSON.parse(JSON.stringify(expected.memoryTopicState)));
        expect(reopened.listEvents().find((e) => e.id === e1.id)?.weight.lastRetrievedAt).not.toBeNull();
      } finally {
        await reopened.close();
      }
    } finally {
      audit.close();
      await memory.close();
    }
  });

  it('prunes discoveryVersions from completed DreamingRun while retaining dreamingWatermark', async () => {
    const filename = await tempDb('sg-dreaming-prune-');
    let seq = 0;
    const now = new Date('2026-10-01T00:00:00.000Z');
    const memory = await StrataGate.open({
      database: filename,
      namespace: 'ns',
      blockTurnSize: 1,
      idFactory: (p) => `${p}_${++seq}`,
      now: () => now,
      summarizer,
    });
    try {
      await memory.appendTurn({ user: 'Remember tea', assistant: 'Noted', threadId: 't1' }, { deferDerivation: true });
      const block = memory.listBlocks()[0]!;
      await memory.addEvent({
        title: 'Tea preference', summary: 'Likes oolong tea', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      });
      const started = (await memory.startMemoryDreaming('owner-1', 'manual', {}))!;
      expect(Object.keys(started.discoveryVersions ?? {}).length).toBeGreaterThan(0);

      const finished = await memory.dreaming({ kind: 'finish-unit', id: started.id, owner: 'owner-1', epoch: started.epoch });
      expect(finished.status).toBe('completed');
      expect(finished.discoveryVersions).toBeUndefined();
      expect(finished.readVersions).toBeUndefined();
      expect(finished.appliedOperations).toBeUndefined();

      const snap = memory.exportSnapshot().memoryTopicState!;
      expect(snap.dreaming?.discoveryVersions).toBeUndefined();
      expect(Object.keys(snap.dreamingWatermark ?? {}).length).toBeGreaterThan(0);

      // Verify SQLite meta row has no duplicate discoveryVersions while watermark lives in memory_topic_versions.
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        const row = db.prepare('SELECT state_json FROM memory_topic_state WHERE namespace = ?').get('ns') as { state_json: string };
        expect(row.state_json).not.toContain('discoveryVersions');
        const wmCount = (db.prepare("SELECT COUNT(*) AS c FROM memory_topic_versions WHERE namespace = ? AND kind = 'dreaming_watermark'").get('ns') as { c: number }).c;
        expect(wmCount).toBe(Object.keys(snap.dreamingWatermark ?? {}).length);
      } finally {
        db.close();
      }
    } finally {
      await memory.close();
    }
  });

  it('seamlessly reads a legacy single-row memory_topic_state in readonly mode and upgrades losslessly on first write', async () => {
    const filename = await tempDb('sg-topic-legacy-upgrade-');
    let seq = 0;
    const now = '2026-10-01T00:00:00.000Z';
    const memory = await StrataGate.open({
      database: filename,
      namespace: 'ns',
      blockTurnSize: 1,
      idFactory: (p) => `${p}_${++seq}`,
      now: () => new Date(now),
      summarizer,
    });
    let eventId = '';
    try {
      await memory.appendTurn({ user: 'Legacy topic test', assistant: 'Ok', threadId: 't1' }, { deferDerivation: true });
      const block = memory.listBlocks()[0]!;
      eventId = (await memory.addEvent({
        title: 'Legacy event', summary: 'Body', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      })).id;
    } finally {
      await memory.close();
    }

    const fpStorage = new SqliteStorage({ filename, readonly: true });
    let fp = '';
    try {
      fp = memoryTopicEventFingerprint((await fpStorage.load('ns'))!.snapshot.events[0]!);
    } finally {
      await fpStorage.close();
    }
    const legacyState: MemoryTopicState = {
      topics: [{
        id: 'topic_legacy_1',
        title: 'Legacy Chapter',
        description: 'Stored in legacy single-row state_json',
        sourceEventIds: [eventId],
        sections: [{ title: 'Main', sourceEventIds: [eventId] }],
        overview: [],
        sourceVersions: { [eventId]: fp },
        dependencyVersions: { [eventId]: fp },
        projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION,
        invalidated: false,
        createdAt: now,
        updatedAt: now,
      }],
      jobs: [],
      projectedVersions: { [eventId]: fp },
      dreamingWatermark: { [`event:${eventId}`]: fp },
      sectionMembershipVersion: 1,
      recoveryVersion: 3,
      bootstrap: {
        projectorVersion: MEMORY_TOPIC_PROJECTOR_VERSION,
        sourceVersions: { [eventId]: fp },
        status: 'completed',
        startedAt: now,
        completedAt: now,
        failedEvents: 0,
      },
    };

    // Rewrite DB back to legacy single-row format and clear split tables.
    const raw = new DatabaseSync(filename);
    try {
      raw.prepare('DELETE FROM memory_topics WHERE namespace = ?').run('ns');
      raw.prepare('DELETE FROM memory_topic_jobs WHERE namespace = ?').run('ns');
      raw.prepare('DELETE FROM memory_topic_versions WHERE namespace = ?').run('ns');
      raw.prepare('INSERT OR REPLACE INTO memory_topic_state (namespace, state_json, updated_at) VALUES (?, ?, ?)')
        .run('ns', JSON.stringify(legacyState), now);
    } finally {
      raw.close();
    }

    // Readonly open reads legacy state_json without modifying the file.
    const bytesBefore = await readFile(filename);
    const roStorage = new SqliteStorage({ filename, readonly: true });
    try {
      const loaded = (await roStorage.load('ns'))!;
      expect(loaded.snapshot.memoryTopicState).toEqual(legacyState);
    } finally {
      await roStorage.close();
    }
    expect((await readFile(filename)).equals(bytesBefore)).toBe(true);

    // Writable open + topic write upgrades seamlessly to split tables preserving all data.
    const upgraded = await StrataGate.open({
      database: filename,
      namespace: 'ns',
      blockTurnSize: 1,
      idFactory: (p) => `${p}_${++seq}`,
      now: () => new Date(now),
      summarizer,
    });
    try {
      expect(upgraded.listMemoryTopics().map((t) => t.title)).toEqual(['Legacy Chapter']);
      const block = upgraded.listBlocks()[0]!;
      const e2 = await upgraded.addEvent({
        title: 'Second event', summary: 'Triggers topic save', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
      });
      const claim = (await upgraded.claimNextTopicProjection())!;
      await upgraded.completeTopicProjection(claim.jobId, {
        topics: [{
          topicId: 'topic_legacy_1',
          title: 'Legacy Chapter',
          description: 'Stored in legacy single-row state_json',
          sourceEventIds: [e2.id],
          sections: [{ title: 'Main', sourceEventIds: [e2.id] }],
          overview: [],
        }],
      });
    } finally {
      await upgraded.close();
    }

    const check = new DatabaseSync(filename, { readOnly: true });
    try {
      const meta = JSON.parse((check.prepare('SELECT state_json FROM memory_topic_state WHERE namespace = ?').get('ns') as { state_json: string }).state_json);
      expect(meta.storageFormat).toBe(2);
      const topics = check.prepare('SELECT id FROM memory_topics WHERE namespace = ?').all('ns') as Array<{ id: string }>;
      expect(topics.map((t) => t.id)).toEqual(['topic_legacy_1']);
      const wm = check.prepare("SELECT entry_key, version FROM memory_topic_versions WHERE namespace = ? AND kind = 'dreaming_watermark'").all('ns') as Array<{ entry_key: string; version: string }>;
      expect(wm).toEqual([{ entry_key: `event:${eventId}`, version: fp }]);
    } finally {
      check.close();
    }
  });

  it('produces identical SHA-256 event fingerprints and stays accurate under in-place mutations', () => {
    const referenceCanonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(referenceCanonical);
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, referenceCanonical(v)]),
        );
      }
      return value;
    };
    const card: EventCard = {
      id: 'evt_fp_1',
      title: '中文标题 + Alpha',
      summary: 'Summary text',
      tags: ['z-tag', 'a-tag'],
      quotes: ['ignored quote'],
      sourceMessageIds: ['msg_1'],
      sourceBlockId: 'blk_1',
      formedTurn: 5,
      temporal: {
        eventType: 'decision',
        participants: ['Alice', 'Bob'],
        participantNodeIds: ['node_1'],
        happenedStart: '2026-10-01',
      },
      scope: 'project',
      criticality: 'routine',
      status: 'active',
      supersededBy: null,
      weight: { mentionCount: 1, lastAdoptedTurn: 1, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };

    const { weight: _w, updatedAt: _u, formedTurn: _f, quotes: _q, sourceMessageIds: _sm, ...semantic } = card;
    const { participantNodeIds: _pn, ...temporal } = card.temporal;
    const expectedHash = createHash('sha256')
      .update(JSON.stringify(referenceCanonical({ ...semantic, temporal })))
      .digest('hex');

    expect(memoryTopicEventFingerprint(card)).toBe(expectedHash);

    // Mutating semantic field in place must immediately yield a different hash.
    card.summary = 'Mutated summary text';
    expect(memoryTopicEventFingerprint(card)).not.toBe(expectedHash);
  });
});
