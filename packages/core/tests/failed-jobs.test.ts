import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { StrataGate, staleFailedJobs } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';

describe('failure notice persistence', () => {
  it.each(['block-summary', 'event-extraction', 'graph-projection', 'topic-projection'] as const)(
    'persists dismissal of %s across reopen without deleting source', async kind => {
      const dir = await mkdtemp(join(tmpdir(), 'stratagate-dismiss-'));
      const filename = join(dir, 'memory.db'); const namespace = 'dismiss';
      let memory: StrataGate | undefined; let reopened: StrataGate | undefined; let storage: SqliteStorage | undefined;
      try {
        memory = await StrataGate.open({ database: filename, namespace, blockTurnSize: 1, graphEnabled: true,
          summarizer: async () => ({ l0Title: 'source', l0Tags: [], l1Summary: 'source', l2Keypoints: [], shouldExtract: true }) });
        const block = (await memory.appendTurn({ user: 'Original memory', assistant: 'Saved' })).sealedBlock!;
        const event = await memory.addEvent({ title: 'event', summary: 'retained', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
        const topic = await memory.claimNextTopicProjection();
        if (kind === 'topic-projection') await memory.failTopicProjection(topic!.jobId, new Error('failure'));
        const state = memory.exportSnapshot();
        const now = new Date().toISOString();
        if (kind === 'event-extraction') state.extractionJobs[0] = { blockId: block.id, status: 'failed', attempts: 3, lastError: 'failure', nextRetryAt: null, updatedAt: now };
        if (kind === 'block-summary') Object.assign(state.summaryJobs[0]!, { status: 'failed', attempts: 3, lastError: 'failure', nextRetryAt: null });
        if (kind === 'graph-projection') state.graphProjectionJobs.push({ id: 'graph', status: 'failed', attempts: 3, lastError: 'failure', nextRetryAt: null, sourceEventIds: [event.id], projectorVersion: 1, priority: 1, nodeIds: [], edgeIds: [], reason: null, createdAt: now, updatedAt: now });
        if (kind === 'topic-projection') Object.assign(state.memoryTopicState!.jobs.find(j => j.id === topic!.jobId)!, { status: 'failed', attempts: 3, lastError: 'failure', nextRetryAt: null, context: null, leaseUntil: null });
        const id = kind === 'block-summary' || kind === 'event-extraction' ? block.id : kind === 'graph-projection' ? state.graphProjectionJobs[0]!.id : topic!.jobId;
        storage = new SqliteStorage({ filename });
        await storage.save(namespace, state, memory.storageRevision); await storage.close(); await memory.close();
        reopened = await StrataGate.open({ database: filename, namespace });
        expect(await reopened.dismissFailedJobs([{ kind, id }])).toBe(1);
        await reopened.close();
        reopened = await StrataGate.open({ database: filename, namespace });
        const saved = reopened.exportSnapshot();
        const job = kind === 'block-summary' ? saved.summaryJobs.find(j => j.blockId === id)
          : kind === 'event-extraction' ? saved.extractionJobs.find(j => j.blockId === id)
          : kind === 'graph-projection' ? saved.graphProjectionJobs.find(j => j.id === id)
          : saved.memoryTopicState!.jobs.find(j => j.id === id);
        expect(job).toMatchObject({ status: 'failed', dismissedAt: expect.any(String) });
        expect(saved.blocks[0]!.l5Raw[0]!.content).toBe('Original memory');
        await reopened.close();
      } finally { await storage?.close(); await reopened?.close(); await memory?.close(); await rm(dir, { recursive: true, force: true }); }
    });
  it('settles legacy failures whose source Block is already missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stratagate-orphan-job-'));
    const filename = join(dir, 'memory.db');
    try {
      let memory = await StrataGate.openWithStorage({ namespace: 'orphan', storage: new SqliteStorage({ filename }) });
      await memory.close();
      const db = new DatabaseSync(filename);
      db.exec('PRAGMA foreign_keys = OFF');
      for (const table of ['block_summary_jobs', 'extraction_jobs']) db.prepare(`INSERT INTO ${table}
        (namespace, block_id, status, attempts, last_error, next_retry_at, updated_at) VALUES (?, ?, 'failed', 3, 'old failure', NULL, ?)`)
        .run('orphan', 'missing', '2026-01-01T00:00:00Z');
      db.close();
      memory = await StrataGate.openWithStorage({ namespace: 'orphan', storage: new SqliteStorage({ filename }) });
      expect(await memory.settleStaleFailedJobs()).toBe(2);
      await memory.close();
      memory = await StrataGate.openWithStorage({ namespace: 'orphan', storage: new SqliteStorage({ filename }) });
      expect(memory.listSummaryJobs()[0]?.dismissedAt).toBeTruthy();
      expect(memory.listExtractionJobs()[0]?.dismissedAt).toBeTruthy();
      await memory.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('migrates existing databases and persists dismissal without removing source messages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stratagate-failed-jobs-'));
    const filename = join(dir, 'memory.db');
    const options = { namespace: 'isolated', blockTurnSize: 1, summarizer: async () => { throw new Error('model failed'); } };
    try {
      let memory = await StrataGate.openWithStorage({ ...options, storage: new SqliteStorage({ filename }) });
      await memory.appendTurn({ user: 'Original memory', assistant: 'Saved' });
      const blockId = memory.listBlocks()[0]!.id;
      expect(memory.listSummaryJobs()[0]).toMatchObject({ status: 'failed', lastError: 'model failed' });
      await memory.close();
      const database = new DatabaseSync(filename);
      database.exec('ALTER TABLE block_summary_jobs DROP COLUMN dismissed_at; ALTER TABLE extraction_jobs DROP COLUMN dismissed_at');
      database.close();
      memory = await StrataGate.openWithStorage({ ...options, storage: new SqliteStorage({ filename }) });
      expect(await memory.dismissFailedJobs([{ kind: 'block-summary', id: blockId }])).toBe(1);
      await memory.close();
      memory = await StrataGate.openWithStorage({ ...options, storage: new SqliteStorage({ filename }) });
      expect(memory.listSummaryJobs()[0]).toMatchObject({ status: 'failed', dismissedAt: expect.any(String), lastError: 'model failed' });
      expect(memory.listBlocks()[0]!.l5Raw[0]!.content).toBe('Original memory');
      expect(await memory.dismissFailedJobs()).toBe(0);
      await memory.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('classifies missing and covered graph sources without mutating retained jobs', () => {
    const event = { id: 'event', status: 'active' };
    const failed = { id: 'old', status: 'failed', sourceEventIds: ['event'], updatedAt: '2026-01-01T00:00:00Z', projectorVersion: 1 };
    const completed = { ...failed, id: 'new', status: 'completed', updatedAt: '2026-01-02T00:00:00Z' };
    const state = { blocks: [], summaryJobs: [], extractionJobs: [], events: [event], agentEvents: [], graphProjectionJobs: [failed, completed] } as any;
    expect(staleFailedJobs(state)).toEqual([{ kind: 'graph-projection', id: 'old' }]);
    expect(failed.status).toBe('failed');
    state.graphProjectionJobs = [failed]; event.status = 'archived';
    expect(staleFailedJobs(state)).toEqual([{ kind: 'graph-projection', id: 'old' }]);
  });

  it('evaluates multi-version and multi-event graph coverage identically across mixed projector versions', () => {
    const events = [
      { id: 'e1', status: 'active' },
      { id: 'e2', status: 'active' },
      { id: 'e3', status: 'active' },
    ];
    const completed = [
      // e1 covered at v1 up to Jan 10, and at v2 up to Jan 05, and at v3 up to Jan 06
      { id: 'c1', status: 'completed', sourceEventIds: ['e1'], projectorVersion: 1, updatedAt: '2026-01-10T00:00:00Z' },
      { id: 'c2', status: 'completed', sourceEventIds: ['e1'], projectorVersion: 2, updatedAt: '2026-01-05T00:00:00Z' },
      { id: 'c3', status: 'completed', sourceEventIds: ['e1', 'e2'], projectorVersion: 3, updatedAt: '2026-01-06T00:00:00Z' },
    ];
    const failed = [
      // Covered by c1 (v1 >= v1, Jan 10 > Jan 08)
      { id: 'f-v1-covered', status: 'failed', sourceEventIds: ['e1'], projectorVersion: 1, updatedAt: '2026-01-08T00:00:00Z' },
      // Covered by c3 (v3 >= v2, Jan 06 > Jan 05) even though c2 at v2 is equal timestamp
      { id: 'f-v2-covered-by-v3', status: 'failed', sourceEventIds: ['e1', 'e2'], projectorVersion: 2, updatedAt: '2026-01-05T00:00:00Z' },
      // NOT covered: v2 needs >= v2 and > Jan 06 (c1 is only v1; c2/c3 are <= Jan 06)
      { id: 'f-v2-not-covered', status: 'failed', sourceEventIds: ['e1'], projectorVersion: 2, updatedAt: '2026-01-06T00:00:00Z' },
      // NOT covered: higher projectorVersion v4 has no completed job
      { id: 'f-v4-not-covered', status: 'failed', sourceEventIds: ['e1'], projectorVersion: 4, updatedAt: '2026-01-01T00:00:00Z' },
      // NOT covered: e1 is covered but e3 is not
      { id: 'f-partial-not-covered', status: 'failed', sourceEventIds: ['e1', 'e3'], projectorVersion: 1, updatedAt: '2026-01-01T00:00:00Z' },
      // Already dismissed failed job should be skipped
      { id: 'f-dismissed', status: 'failed', dismissedAt: '2026-01-11T00:00:00Z', sourceEventIds: ['e1'], projectorVersion: 1, updatedAt: '2026-01-01T00:00:00Z' },
    ];
    const state = { blocks: [], summaryJobs: [], extractionJobs: [], events, agentEvents: [], graphProjectionJobs: [...completed, ...failed] } as any;
    expect(staleFailedJobs(state)).toEqual([
      { kind: 'graph-projection', id: 'f-v1-covered' },
      { kind: 'graph-projection', id: 'f-v2-covered-by-v3' },
    ]);
  });

  it('matches the original scan for version, timestamp, event and dismissal boundaries', () => {
    const versions = [undefined, null, 0, -100, 1, 1e15, Infinity, -Infinity, NaN];
    const times = ['2026-01-01', '2026-01-02', '2026-01-03'];
    for (const failedVersion of versions) for (const completedVersion of versions) for (const time of times) {
      const events = [{ id: 'e', status: 'active' }, { id: 's', status: 'superseded' }, { id: 'archived', status: 'archived' }];
      const completed = { id: 'c', status: 'completed', sourceEventIds: ['e', 's'], projectorVersion: completedVersion, updatedAt: time, targetId: 'other', scope: 'other' };
      const failures = [
        { id: 'f', status: 'failed', sourceEventIds: ['e', 's', 'archived'], projectorVersion: failedVersion, updatedAt: '2026-01-02', targetId: 'target', scope: 'scope' },
        { id: 'partial', status: 'failed', sourceEventIds: ['e', 'missing-active'], projectorVersion: failedVersion, updatedAt: '2026-01-02' },
        { id: 'empty', status: 'failed', sourceEventIds: [], projectorVersion: failedVersion, updatedAt: '2026-01-02' },
        { id: 'dismissed', status: 'failed', dismissedAt: 'yes', sourceEventIds: [], projectorVersion: failedVersion, updatedAt: '2026-01-02' },
      ];
      const jobs = [completed, ...failures];
      const ids = new Set([...events, { id: 'missing-active', status: 'active' }].filter(e => e.status === 'active' || e.status === 'superseded').map(e => e.id));
      const expected = failures.filter(job => {
        if (job.dismissedAt) return false;
        const live = job.sourceEventIds.filter(id => ids.has(id));
        const covered = new Set(jobs.filter(other => other.status === 'completed' && other.updatedAt > job.updatedAt && (other.projectorVersion as any) >= (job.projectorVersion as any)).flatMap(other => other.sourceEventIds));
        return !live.length || live.every(id => covered.has(id));
      }).map(job => ({ kind: 'graph-projection', id: job.id }));
      const state = { blocks: [], summaryJobs: [], extractionJobs: [], events: [...events, { id: 'missing-active', status: 'active' }], agentEvents: [], graphProjectionJobs: jobs } as any;
      expect(staleFailedJobs(state)).toEqual(expected);
      state.events = [];
      expect(staleFailedJobs(state)).toEqual(failures.filter(job => !job.dismissedAt).map(job => ({ kind: 'graph-projection', id: job.id })));
    }
  });

  it('scales linearly across thousands of graph projection jobs', () => {
    const events = Array.from({ length: 2_500 }, (_, i) => ({ id: `evt-${i}`, status: 'active' }));
    const graphProjectionJobs: any[] = [];
    for (let i = 0; i < 2_500; i += 1) {
      graphProjectionJobs.push({
        id: `failed-${i}`,
        status: 'failed',
        sourceEventIds: [`evt-${i}`],
        projectorVersion: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      });
      if (i % 2 === 0) {
        graphProjectionJobs.push({
          id: `completed-${i}`,
          status: 'completed',
          sourceEventIds: [`evt-${i}`],
          projectorVersion: 1,
          updatedAt: '2026-01-02T00:00:00Z',
        });
      }
    }
    const state = { blocks: [], summaryJobs: [], extractionJobs: [], events, agentEvents: [], graphProjectionJobs } as any;
    const start = performance.now();
    const stale = staleFailedJobs(state);
    const elapsedMs = performance.now() - start;
    expect(stale).toHaveLength(1_250);
    expect(stale[0]).toEqual({ kind: 'graph-projection', id: 'failed-0' });
    expect(stale.at(-1)).toEqual({ kind: 'graph-projection', id: 'failed-2498' });
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
