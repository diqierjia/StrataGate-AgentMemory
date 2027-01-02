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

      // Verify SQLite meta row has no duplicate discoveryVersions and watermark are both preserved.
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        const row = db.prepare('SELECT state_json FROM dreaming_state WHERE namespace = ?').get('ns') as { state_json: string };
        expect(row.state_json).not.toContain('discoveryVersions');
        expect(JSON.parse(row.state_json).dreamingWatermark).toEqual(snap.dreamingWatermark);
      } finally {
        db.close();
      }
    } finally {
      await memory.close();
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
