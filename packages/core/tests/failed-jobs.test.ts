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
});
