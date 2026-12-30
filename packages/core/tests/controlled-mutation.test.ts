import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { StrataGate } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';
import { hasRecordChanges } from '../src/storage-write-set.js';
import type { StorageAdapter, StrataGateSnapshot } from '../src/storage.js';
import { backgroundWorkTimes } from '../src/background-work.js';

describe('controlled mutation change detection', () => {
  it.each(['summaryJobs', 'extractionJobs'] as const)(
    'matches deep equality for live %s edits, including legacy fields', (collection) => {
      const memory = StrataGate.inMemory();
      const baseline = memory.exportSnapshot();
      const job = { blockId: 'block', status: 'running', attempts: 1, lastError: null,
        nextRetryAt: null, updatedAt: '2026-12-22T00:00:00.000Z', leaseUntil: '2026-12-22T00:05:00.000Z' };
      const variants: Array<(value: Record<PropertyKey, unknown>) => void> = [
        () => {},
        value => { value.attempts = 2; },
        value => { value.leaseUntil = undefined; },
        value => { delete value.leaseUntil; },
        value => { value.legacy = undefined; },
        value => { value.attempts = -0; },
        value => { value.legacy = { nested: [1, 2] }; },
        value => { value[Symbol.for('legacy')] = 'changed'; },
      ];
      for (const edit of variants) {
        const left = { ...job };
        const right: Record<PropertyKey, unknown> = { ...job };
        edit(right);
        const before = { ...baseline, [collection]: [left] } as StrataGateSnapshot;
        const after = { ...baseline, [collection]: [right] } as StrataGateSnapshot;
        expect(hasRecordChanges(before, after)).toBe(!isDeepStrictEqual(left, right));
      }
    },
  );

  it('detects direct Event edits, including nested fields, against the committed snapshot', async () => {
    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: true }),
      extractor: async ({ target }) => ({ shouldExtract: true, reason: 'fact', events: [{
        title: 'original', summary: 'fact', sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id],
      }] }),
    });
    try {
      await memory.appendTurn({ user: 'remember this', assistant: 'saved' });
      const before = memory.exportSnapshot();
      expect(before.events).toHaveLength(1);
      for (const edit of [
        (snapshot: StrataGateSnapshot) => { snapshot.events[0]!.title = 'edited'; },
        (snapshot: StrataGateSnapshot) => { snapshot.events[0]!.weight.mentionCount++; },
        (snapshot: StrataGateSnapshot) => { snapshot.events[0]!.sourceMessageIds.push('legacy-source'); },
      ]) {
        const after = structuredClone(before);
        expect(hasRecordChanges(before, after)).toBe(false);
        edit(after);
        expect(hasRecordChanges(before, after)).toBe(true);
      }
    } finally {
      await memory.close();
    }
  });

  it('persists a direct live Event edit during subsequent block processing', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({
      storage, namespace: 'test', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: true }),
      extractor: async ({ target }) => ({ shouldExtract: true, reason: 'fact', events: [{
        title: `event ${target.id}`, summary: 'fact', sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id],
      }] }),
    });
    try {
      await memory.appendTurn({ user: 'first', assistant: 'saved' });
      await memory.appendTurn({ user: 'second', assistant: 'saved' }, { deferDerivation: true });
      const event = memory.listEvents()[0]!;
      event.title = 'edited directly';
      const save = vi.spyOn(storage, 'saveChanges');
      await memory.resumePendingWork();
      expect(save).toHaveBeenCalled();
      expect(memory.listEvents().find(item => item.id === event.id)?.title).toBe('edited directly');
      const loaded = await storage.load('test');
      expect(loaded?.snapshot.events.find(item => item.id === event.id)?.title).toBe('edited directly');
    } finally {
      await memory.close();
      await storage.close();
    }
  });
});


describe('derivation record transactions', () => {
  async function fixture(shouldExtract = false, filename = ':memory:') {
    const storage = new SqliteStorage({ filename });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'jobs', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: ['tag'], l1Summary: 'summary', l2Keypoints: [], shouldExtract }),
      extractor: async () => { throw new Error('extract failed'); },
    });
    await memory.appendTurn({ user: 'hello', assistant: 'answer' }, { deferDerivation: true });
    const db = (storage as unknown as { database: DatabaseSync }).database;
    const internals = memory as unknown as { blocks: StrataGateSnapshot['blocks']; revision: number; committedMetadata: StrataGateSnapshot;
      hasPendingRecordChanges(): boolean; processBlock(block: StrataGateSnapshot['blocks'][number], options: { retryFailed: boolean }): Promise<unknown> };
    return { storage, memory, db, internals, block: internals.blocks[0]! };
  }

  it.each([false, true])('commits processing without a full save (extract=%s)', async (extract) => {
    const f = await fixture(extract);
    try {
      const commit = vi.spyOn(f.storage, 'commitRecords');
      const save = vi.spyOn(f.storage, 'save');
      const changes = vi.spyOn(f.storage, 'saveChanges');
      await f.internals.processBlock(f.block, { retryFailed: false });
      expect(commit.mock.calls.map(call => call[2].kind)).toEqual(extract
        ? ['derivation-job', 'derivation-job', 'derivation-job', 'derivation-job']
        : ['derivation-job', 'derivation-job', 'derivation-job']);
      expect(save).not.toHaveBeenCalled(); expect(changes).not.toHaveBeenCalled();
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
      expect(f.memory.exportSnapshot().summaryJobs[0]?.status).toBe('succeeded');
      expect(f.memory.exportSnapshot().extractionJobs[0]?.status).toBe(extract ? 'failed' : 'skipped');
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('leaves live state and revision unchanged when a claim fails or conflicts', async () => {
    const f = await fixture();
    try {
      const before = structuredClone(f.internals.committedMetadata);
      const revision = f.internals.revision;
      f.db.exec("CREATE TRIGGER fail_job BEFORE UPDATE ON block_summary_jobs BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
      await expect(f.internals.processBlock(f.block, { retryFailed: false })).rejects.toThrow('injected failure');
      expect(f.internals.revision).toBe(revision);
      expect(f.internals.committedMetadata).toEqual(before);
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
      f.db.exec('DROP TRIGGER fail_job; UPDATE memory_spaces SET revision = revision + 1');
      await expect(f.internals.processBlock(f.block, { retryFailed: false })).rejects.toMatchObject({ name: 'StorageConflictError' });
      expect(f.internals.revision).toBe(revision);
      expect(f.internals.committedMetadata).toEqual(before);
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('checks only the target lease and preserves an unrelated running lease', async () => {
    const f = await fixture();
    try {
      await f.memory.appendTurn({ user: 'other', assistant: 'answer' }, { deferDerivation: true });
      const ids = f.internals.blocks.map(block => block.id);
      const lease = '2040-01-01T00:00:00.000Z';
      f.db.prepare("UPDATE block_summary_jobs SET status = 'running', attempts = 1, lease_until = ? WHERE namespace = ? AND block_id = ?").run(lease, 'jobs', ids[0]!);
      const job = { blockId: ids[1]!, status: 'running' as const, attempts: 1, lastError: null, nextRetryAt: null, updatedAt: '2026-01-01T00:00:00.000Z', leaseUntil: lease };
      let revision = f.internals.revision;
      await f.storage.commitRecords('jobs', revision++, { kind: 'derivation-job', summaryJob: job, updatedAt: job.updatedAt });
      expect(f.db.prepare('SELECT lease_until FROM block_summary_jobs WHERE namespace = ? AND block_id = ?').get('jobs', ids[0]!)).toMatchObject({ lease_until: lease });
      await expect(f.storage.commitRecords('jobs', revision, { kind: 'derivation-job', summaryJob: job,
        leaseGuard: { kind: 'summary', id: ids[0]!, attempts: 1, leaseUntil: 'stale' }, updatedAt: job.updatedAt })).rejects.toThrow('no longer owns the current lease');
      f.db.prepare('UPDATE block_summary_jobs SET lease_until = ? WHERE namespace = ? AND block_id = ?').run('2041-01-01T00:00:00.000Z', 'jobs', ids[1]!);
      await expect(f.storage.commitRecords('jobs', revision, { kind: 'derivation-job', summaryJob: { ...job, status: 'failed' },
        leaseGuard: { kind: 'summary', id: ids[1]!, attempts: 1, leaseUntil: lease }, updatedAt: job.updatedAt })).rejects.toThrow('no longer owns the current lease');
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('preserves pre-existing dirty state and unrelated schedule entries', async () => {
    const f = await fixture();
    try {
      const db = f.db; const blockId = f.block.id;
      db.exec("DELETE FROM background_work_dirty; INSERT OR REPLACE INTO background_work_schedule(namespace, kind, due_at) VALUES ('jobs', 'incremental', 123), ('jobs', 'bootstrap', 456)");
      const job = { ...f.memory.exportSnapshot().summaryJobs[0]!, status: 'running' as const, attempts: 1, leaseUntil: '2040-01-01T00:00:00.000Z' };
      let revision = f.internals.revision;
      await f.storage.commitRecords('jobs', revision++, { kind: 'derivation-job', summaryJob: job, updatedAt: job.updatedAt });
      expect(db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('jobs')).toBeUndefined();
      expect(db.prepare("SELECT kind, due_at FROM background_work_schedule WHERE namespace = 'jobs' AND kind != 'core' ORDER BY kind").all()).toEqual([
        expect.objectContaining({ kind: 'bootstrap', due_at: 456 }), expect.objectContaining({ kind: 'incremental', due_at: 123 })]);
      expect(db.prepare("SELECT due_at FROM background_work_schedule WHERE namespace = 'jobs' AND kind = 'core'").get()).toMatchObject({ due_at: Date.parse(job.leaseUntil) });
      db.prepare('INSERT INTO background_work_dirty(namespace) VALUES (?)').run('jobs');
      await f.storage.commitRecords('jobs', revision, { kind: 'derivation-job', summaryJob: { ...job, blockId }, updatedAt: job.updatedAt });
      expect(db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('jobs')).toBeDefined();
    } finally { await f.memory.close(); await f.storage.close(); }
  });
  it('includes active graph work when refreshing the core schedule', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'graph', blockTurnSize: 1, graphEnabled: true, graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: false }) });
    try {
      const block = (await memory.appendTurn({ user: 'source', assistant: 'answer' })).sealedBlock!;
      await memory.addEvent({ title: 'event', summary: 'fact', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
      const snapshot = memory.exportSnapshot();
      expect(snapshot.graphProjectionJobs.length).toBeGreaterThan(0);
      const db = (storage as unknown as { database: DatabaseSync }).database;
      db.exec('DELETE FROM background_work_dirty');
      const job = snapshot.summaryJobs[0]!;
      await storage.commitRecords('graph', memory.storageRevision, { kind: 'derivation-job', summaryJob: job, updatedAt: job.updatedAt });
      const expected = backgroundWorkTimes({ ...snapshot, sealableTail: false, precomputedTopicWakeTimes: { incremental: null, bootstrap: null } }).core;
      expect(expected).toBe(0);
      expect(db.prepare("SELECT due_at FROM background_work_schedule WHERE namespace = 'graph' AND kind = 'core'").get()).toMatchObject({ due_at: expected });
    } finally { await memory.close(); await storage.close(); }
  });

  it('reopens equivalent snapshots after fast and full-save paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'derivation-reopen-'));
    const filename = join(root, 'memory.db');
    const f = await fixture(false, filename);
    let other: StrataGate | undefined;
    try {
      const seed = f.memory.exportSnapshot();
      await f.storage.save('fallback', seed, 0);
      const wrapper: StorageAdapter = {
        load: f.storage.load.bind(f.storage), save: f.storage.save.bind(f.storage),
        saveChanges: f.storage.saveChanges.bind(f.storage), supportsDeferredChanges: f.storage.supportsDeferredChanges,
      };
      const now = new Date('2030-01-01T00:00:00.000Z');
      const opts = { blockTurnSize: 1, now: () => now,
        summarizer: async () => ({ l0Title: 'title', l0Tags: ['tag'], l1Summary: 'summary', l2Keypoints: [], shouldExtract: false }) };
      other = await StrataGate.openWithStorage({ ...opts, storage: wrapper, namespace: 'fallback' });
      const fast = await StrataGate.openWithStorage({ ...opts, storage: f.storage, namespace: 'jobs' });
      try {
        const run = (m: StrataGate) => { const i = m as unknown as { blocks: StrataGateSnapshot['blocks']; processBlock(block: StrataGateSnapshot['blocks'][number], options: { retryFailed: boolean }): Promise<unknown> }; return i.processBlock(i.blocks[0]!, { retryFailed: false }); };
        await run(fast); await run(other);
      } finally { await fast.close(); }
      const reopened = new SqliteStorage({ filename });
      try {
        const fastSnapshot = (await reopened.load('jobs'))!.snapshot;
        const fallbackSnapshot = (await reopened.load('fallback'))!.snapshot;
        expect(fastSnapshot).toEqual(fallbackSnapshot);
      } finally { await reopened.close(); }
    } finally { await other?.close(); await f.memory.close(); await f.storage.close(); await rm(root, { recursive: true, force: true }); }
  });

  it('rolls back block updates and keeps the live baseline on SQLite failure', async () => {
    const f = await fixture();
    try {
      const internal = f.internals as typeof f.internals & { commitDerivationMutation(id: string, fn: (state: { block: StrataGateSnapshot['blocks'][number] }) => void): Promise<void> };
      const before = structuredClone(internal.committedMetadata); const revision = internal.revision;
      f.db.exec("CREATE TRIGGER fail_block BEFORE UPDATE ON blocks BEGIN SELECT RAISE(ABORT, 'injected block failure'); END");
      await expect(internal.commitDerivationMutation(f.block.id, state => { state.block.shouldExtract = true; })).rejects.toThrow('injected block failure');
      expect(internal.revision).toBe(revision);
      expect(internal.committedMetadata).toEqual(before);
      expect(internal.hasPendingRecordChanges()).toBe(false);
      expect((await f.storage.load('jobs'))!.snapshot.blocks[0]!.shouldExtract).toEqual(before.blocks[0]!.shouldExtract);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it.each(['summary', 'extraction'] as const)('rejects a stale %s completion without changing live state', async (kind) => {
    const f = await fixture();
    try {
      type Job = StrataGateSnapshot['summaryJobs'][number];
      const internal = f.internals as typeof f.internals & { commitDerivationMutation(id: string, fn: (state: { summaryJob?: Job; extractionJob?: StrataGateSnapshot['extractionJobs'][number] }) => void): Promise<void> };
      const lease = '2040-01-01T00:00:00.000Z';
      await internal.commitDerivationMutation(f.block.id, state => {
        const job = { blockId: f.block.id, status: 'running' as const, attempts: 1, lastError: null, nextRetryAt: null, updatedAt: lease, leaseUntil: lease };
        if (kind === 'summary') state.summaryJob = job; else state.extractionJob = job;
      });
      const before = structuredClone(internal.committedMetadata); const revision = internal.revision;
      const table = kind === 'summary' ? 'block_summary_jobs' : 'extraction_jobs';
      f.db.prepare(`UPDATE ${table} SET lease_until = ? WHERE namespace = ? AND block_id = ?`).run('2041-01-01T00:00:00.000Z', 'jobs', f.block.id);
      await expect(internal.commitDerivationMutation(f.block.id, state => {
        const job = kind === 'summary' ? state.summaryJob! : state.extractionJob!;
        job.status = 'failed';
      })).rejects.toThrow('no longer owns the current lease');
      expect(internal.revision).toBe(revision); expect(internal.committedMetadata).toEqual(before);
      expect(internal.hasPendingRecordChanges()).toBe(false);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('skips summary and records extraction failure without a full save when session memory is disabled', async () => {
    let enabled = true;
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'disabled', blockTurnSize: 1,
      sessionMemoryEnabled: () => enabled, extractor: async () => { throw new Error('extract failed'); } });
    try {
      await memory.appendTurn({ user: 'source', assistant: 'answer' }, { deferDerivation: true });
      enabled = false;
      const internals = memory as unknown as { blocks: StrataGateSnapshot['blocks']; processBlock(block: StrataGateSnapshot['blocks'][number], options: { retryFailed: boolean }): Promise<unknown>; hasPendingRecordChanges(): boolean };
      const commit = vi.spyOn(storage, 'commitRecords'); const save = vi.spyOn(storage, 'save'); const changes = vi.spyOn(storage, 'saveChanges');
      await internals.processBlock(internals.blocks[0]!, { retryFailed: false });
      expect(commit).toHaveBeenCalledTimes(3); expect(save).not.toHaveBeenCalled(); expect(changes).not.toHaveBeenCalled();
      expect(memory.exportSnapshot().summaryJobs[0]!.status).toBe('skipped');
      expect(memory.exportSnapshot().extractionJobs[0]!.status).toBe('failed');
      expect(internals.hasPendingRecordChanges()).toBe(false);
    } finally { await memory.close(); await storage.close(); }
  });

});


describe('extraction completion record transaction', () => {
  async function fixture(count: number, graph = false, filename = ':memory:') {
    let paused = false;
    const storage = new SqliteStorage({ filename, ...(graph ? { graphPolicy: () => ({ enabled: true, paused, epoch: 0 }) } : {}) });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'complete', blockTurnSize: 1,
      ...(graph ? { graphEnabled: true, graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }) } : {}),
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: true }),
      extractor: async ({ target }) => ({ shouldExtract: count > 0, reason: 'done', events: Array.from({ length: count }, (_, index) => ({
        title: `fact ${index}`, summary: `detail ${index}`, sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id],
        extractorVersion: 1,
      })) }),
    });
    await memory.appendTurn({ user: 'some source text', assistant: 'answer' }, { deferDerivation: true });
    const db = (storage as unknown as { database: DatabaseSync }).database;
    const internals = memory as unknown as { revision: number; committedMetadata: StrataGateSnapshot; cachedTopicWakeTimes: unknown;
      hasPendingRecordChanges(): boolean; blocks: StrataGateSnapshot['blocks'];
      processBlock(block: StrataGateSnapshot['blocks'][number], options: { retryFailed: boolean; shouldYield: () => boolean }): Promise<unknown>;
      extractEligibleBlock(): Promise<unknown> };
    return { storage, memory, db, internals, pause: () => { paused = true; } };
  }

  it.each([0, 2])('persists %i extracted events without a full save', async (count) => {
    const f = await fixture(count);
    try {
      const records = vi.spyOn(f.storage, 'commitRecords');
      const save = vi.spyOn(f.storage, 'save');
      const changes = vi.spyOn(f.storage, 'saveChanges');
      await f.memory.resumePendingWork();
      expect(records.mock.calls.map(call => call[2].kind)).toContain('extraction-complete');
      expect(save).not.toHaveBeenCalled();
      expect(changes).not.toHaveBeenCalled();
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
      const snapshot = f.memory.exportSnapshot();
      expect(snapshot.events).toHaveLength(count);
      expect(snapshot.elementProjectionJobs).toHaveLength(count ? 1 : 0);
      const loaded = await f.storage.load('complete');
      expect(loaded?.snapshot.events).toEqual(snapshot.events);
      expect(loaded?.snapshot.extractionJobs).toEqual(snapshot.extractionJobs);
      expect(loaded?.snapshot.elementProjectionJobs).toEqual(snapshot.elementProjectionJobs);
      expect(f.db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('complete')).toBeUndefined();
      if (count) expect(f.db.prepare("SELECT due_at FROM background_work_schedule WHERE namespace = ? AND kind = 'incremental'").get('complete')).toMatchObject({ due_at: 0 });
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('does not publish staged state if SQLite aborts completion', async () => {
    const f = await fixture(2);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const original = f.storage.commitRecords.bind(f.storage);
      let before: { snapshot: StrataGateSnapshot; baseline: StrataGateSnapshot; revision: number; wake: unknown } | undefined;
      vi.spyOn(f.storage, 'commitRecords').mockImplementation(async (namespace, revision, mutation) => {
        if (mutation.kind === 'extraction-complete') {
          before = { snapshot: structuredClone(f.memory.exportSnapshot()), baseline: structuredClone(f.internals.committedMetadata),
            revision: f.internals.revision, wake: structuredClone(f.internals.cachedTopicWakeTimes) };
          f.db.exec("CREATE TRIGGER fail_extraction BEFORE INSERT ON memory_items BEGIN SELECT RAISE(ABORT, 'injected completion'); END");
        }
        return original(namespace, revision, mutation);
      });
      await expect(f.internals.extractEligibleBlock()).rejects.toThrow('injected completion');
      expect(before).toBeDefined();
      expect(f.memory.exportSnapshot()).toEqual(before!.snapshot);
      expect(f.internals.committedMetadata).toEqual(before!.baseline);
      expect(f.internals.revision).toBe(before!.revision);
      expect(f.internals.cachedTopicWakeTimes).toEqual(before!.wake);
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it.each([false, true])('queues graph jobs or suppresses them when paused at commit (paused=%s)', async (pause) => {
    const f = await fixture(2, true);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const original = f.storage.commitRecords.bind(f.storage);
      let suppressed = false;
      vi.spyOn(f.storage, 'commitRecords').mockImplementation(async (namespace, revision, mutation) => {
        if (mutation.kind === 'extraction-complete' && pause) f.pause();
        const result = await original(namespace, revision, mutation);
        if (mutation.kind === 'extraction-complete') suppressed = result.suppressedGraphJobs === true;
        return result;
      });
      await f.internals.extractEligibleBlock();
      expect(suppressed).toBe(pause);
      expect(f.memory.exportSnapshot().graphProjectionJobs).toHaveLength(pause ? 0 : 1);
      expect((await f.storage.load('complete'))?.snapshot.graphProjectionJobs).toHaveLength(pause ? 0 : 1);
      expect(f.internals.hasPendingRecordChanges()).toBe(false);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it.each(['lease', 'revision'] as const)('rejects a stale %s at completion without publishing staged changes', async (kind) => {
    const f = await fixture(2);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const original = f.storage.commitRecords.bind(f.storage);
      let before: { snapshot: StrataGateSnapshot; baseline: StrataGateSnapshot; revision: number; wake: unknown } | undefined;
      vi.spyOn(f.storage, 'commitRecords').mockImplementation(async (namespace, revision, mutation) => {
        if (mutation.kind === 'extraction-complete') {
          before = { snapshot: structuredClone(f.memory.exportSnapshot()), baseline: structuredClone(f.internals.committedMetadata), revision: f.internals.revision, wake: structuredClone(f.internals.cachedTopicWakeTimes) };
          if (kind === 'lease') f.db.prepare('UPDATE extraction_jobs SET lease_until = ? WHERE namespace = ? AND block_id = ?').run('2040-01-01T00:00:00.000Z', namespace, mutation.block.id);
          else f.db.prepare('UPDATE memory_spaces SET revision = revision + 1 WHERE namespace = ?').run(namespace);
        }
        return original(namespace, revision, mutation);
      });
      await expect(f.internals.extractEligibleBlock()).rejects.toMatchObject({ name: 'StorageConflictError' });
      expect(before).toBeDefined();
      expect(f.memory.exportSnapshot()).toEqual(before!.snapshot);
      expect(f.internals.committedMetadata).toEqual(before!.baseline);
      expect(f.internals.revision).toBe(before!.revision);
      expect(f.internals.cachedTopicWakeTimes).toEqual(before!.wake);
    } finally { await f.memory.close(); await f.storage.close(); }
  });

  it('retains an already dirty background schedule', async () => {
    const f = await fixture(2);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const original = f.storage.commitRecords.bind(f.storage);
      vi.spyOn(f.storage, 'commitRecords').mockImplementation(async (namespace, revision, mutation) => {
        if (mutation.kind === 'extraction-complete') f.db.prepare('INSERT OR IGNORE INTO background_work_dirty(namespace) VALUES (?)').run(namespace);
        return original(namespace, revision, mutation);
      });
      await f.internals.extractEligibleBlock();
      expect(f.db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('complete')).toBeDefined();
    } finally { await f.memory.close(); await f.storage.close(); }
  });


  it('reopens the same extraction, projection and schedule as the full-save adapter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'extraction-reopen-'));
    const filename = join(root, 'memory.db');
    const f = await fixture(2, true, filename);
    let fast: StrataGate | undefined;
    let fallback: StrataGate | undefined;
    try {
      await f.storage.save('fallback', f.memory.exportSnapshot(), 0);
      const wrapper: StorageAdapter = { load: f.storage.load.bind(f.storage), save: f.storage.save.bind(f.storage),
        saveChanges: f.storage.saveChanges.bind(f.storage), supportsDeferredChanges: f.storage.supportsDeferredChanges };
      const options = { blockTurnSize: 1, graphEnabled: true, graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
        now: () => new Date('2030-01-01T00:00:00.000Z'), elementIdFactory: () => 'projection', graphIdFactory: () => 'graph-job',
        summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: true }),
        extractor: async ({ target }: { target: StrataGateSnapshot['blocks'][number] }) => ({ shouldExtract: true, reason: 'done', events: [0, 1].map(index => ({
          id: `event-${index}`, title: `fact ${index}`, summary: `detail ${index}`, sourceBlockId: target.id,
          sourceMessageIds: [target.l5Raw[0]!.id], extractorVersion: 1,
        })) }),
      };
      fast = await StrataGate.openWithStorage({ ...options, storage: f.storage, namespace: 'complete' });
      fallback = await StrataGate.openWithStorage({ ...options, storage: wrapper, namespace: 'fallback' });
      const run = (memory: StrataGate) => { const i = memory as unknown as { blocks: StrataGateSnapshot['blocks'];
        processBlock(block: StrataGateSnapshot['blocks'][number], options: { retryFailed: boolean }): Promise<unknown> };
        return i.processBlock(i.blocks[0]!, { retryFailed: false }); };
      await run(fast); await run(fallback);
      const reopened = new SqliteStorage({ filename });
      try {
        expect((await reopened.load('complete'))!.snapshot).toEqual((await reopened.load('fallback'))!.snapshot);
        const db = (reopened as unknown as { database: DatabaseSync }).database;
        const schedule = (namespace: string) => db.prepare('SELECT kind, due_at FROM background_work_schedule WHERE namespace = ? ORDER BY kind').all(namespace);
        expect(schedule('complete')).toEqual(schedule('fallback'));
      } finally { await reopened.close(); }
    } finally { await fast?.close(); await fallback?.close(); await f.memory.close(); await f.storage.close(); await rm(root, { recursive: true, force: true }); }
  });


  it.each(['KEEP_LEFT', 'KEEP_RIGHT', 'supersedes'] as const)('falls back and persists %s when extraction modifies an existing Event', async (mode) => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    let round = 0;
    const text = 'The user prefers SQLite for local storage.';
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'fallback-case', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: text, l2Keypoints: [], shouldExtract: true }),
      ...(mode === 'supersedes' ? {} : { eventDuplicateDecider: async () => ({ action: mode, confidence: 0.99, reason: 'same', draft: { title: text, summary: text } }) }),
      extractor: async ({ target, timeline }) => ({ shouldExtract: true, reason: 'fact', events: [{ title: text, summary: text,
        sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id],
        ...(mode === 'supersedes' && round++ > 0 ? { temporal: { supersedesEventIds: [timeline[0]!.id] } } : {}) }] }),
    });
    try {
      await memory.appendTurn({ user: text, assistant: 'saved' });
      await memory.appendTurn({ user: text, assistant: 'saved again' }, { deferDerivation: true });
      const changes = vi.spyOn(storage, 'saveChanges');
      const records = vi.spyOn(storage, 'commitRecords');
      await memory.resumePendingWork();
      expect(changes).toHaveBeenCalled();
      expect(records.mock.calls.some(call => call[2].kind === 'extraction-complete')).toBe(false);
      expect((await storage.load('fallback-case'))!.snapshot.events).toEqual(memory.exportSnapshot().events);
    } finally { await memory.close(); await storage.close(); }
  });


  it('falls back while Dreaming owns the topic directory', async () => {
    const f = await fixture(2);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const run = await f.memory.startMemoryDreaming('owner', 'manual', {});
      expect(run?.status).toBe('running');
      const changes = vi.spyOn(f.storage, 'saveChanges');
      const records = vi.spyOn(f.storage, 'commitRecords');
      await f.internals.extractEligibleBlock();
      expect(changes).toHaveBeenCalled();
      expect(records.mock.calls.some(call => call[2].kind === 'extraction-complete')).toBe(false);
      expect((await f.storage.load('complete'))!.snapshot.events).toEqual(f.memory.exportSnapshot().events);
    } finally { await f.memory.close(); await f.storage.close(); }
  });


  it('preserves bootstrap and refreshes the core schedule while making incremental due', async () => {
    const f = await fixture(2);
    try {
      await f.internals.processBlock(f.internals.blocks[0]!, { retryFailed: false, shouldYield: () => true });
      const original = f.storage.commitRecords.bind(f.storage);
      vi.spyOn(f.storage, 'commitRecords').mockImplementation(async (namespace, revision, mutation) => {
        if (mutation.kind === 'extraction-complete') {
          f.db.prepare('DELETE FROM background_work_dirty WHERE namespace = ?').run(namespace);
          f.db.prepare("INSERT OR REPLACE INTO background_work_schedule(namespace, kind, due_at) VALUES (?, 'bootstrap', 4321), (?, 'core', 1234)").run(namespace, namespace);
        }
        return original(namespace, revision, mutation);
      });
      await f.internals.extractEligibleBlock();
      const rows = f.db.prepare('SELECT kind, due_at FROM background_work_schedule WHERE namespace = ? ORDER BY kind').all('complete');
      expect(rows).toContainEqual(expect.objectContaining({ kind: 'bootstrap', due_at: 4321 }));
      expect(rows).toContainEqual(expect.objectContaining({ kind: 'incremental', due_at: 0 }));
      expect(rows).not.toContainEqual(expect.objectContaining({ kind: 'core', due_at: 1234 }));
      expect(f.db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('complete')).toBeUndefined();
    } finally { await f.memory.close(); await f.storage.close(); }
  });

});
