import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  ExtractionPausedError,
  MAX_EXTRACTION_PAUSE_WAVES,
  StorageConflictError,
  StrataGate,
  type BlockSummarizer,
  type ExtractionCheckpoint,
} from '../src/index.js';

const validSummary: BlockSummarizer = async (messages) => ({
  l0Title: messages[0]?.content ?? 'block',
  l0Tags: ['test'],
  l1Summary: messages.map(({ content }) => content).join(' '),
  l2Keypoints: messages.map(({ content }) => content),
  shouldExtract: true,
});

function sampleCheckpoint(overrides: Partial<ExtractionCheckpoint> = {}): ExtractionCheckpoint {
  return {
    version: 1,
    blockInputHash: 'hash_v1',
    completedSlices: {
      '0.L': {
        sliceId: '0.L',
        inputHash: 'slice_left',
        events: [{
          title: 'Left fact',
          summary: 'Left fact summary',
          scope: 'project',
          sourceBlockId: 'blk_sample',
          sourceMessageIds: ['msg_left'],
        }],
        exactKeys: ['left_key'],
        actualTokens: 1_200,
        completedAt: '2026-12-25T21:00:00+08:00',
      },
    },
    splitSliceIds: ['0'],
    usedTokens: 1_200,
    totalCalls: 1,
    updatedAt: '2026-12-25T21:00:00+08:00',
    ...overrides,
  };
}

describe('extraction slice checkpoint persistence and recovery', () => {
  it('migrates a legacy v14 SQLite database lacking extraction_jobs.checkpoint_json and resumes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stratagate-legacy-checkpoint-'));
    const dbPath = join(dir, 'memory.db');
    try {
      const initial = await StrataGate.open({
        database: dbPath,
        namespace: 'legacy',
        blockTurnSize: 1,
        disableElementProjection: true,
        summarizer: validSummary,
        extractor: async () => { throw new Error('legacy budget failure'); },
      });
      await initial.appendTurn({ user: 'remember SQLite', assistant: 'noted' }, { deferDerivation: true });
      await initial.resumePendingWork();
      const blockId = initial.listBlocks()[0]!.id;
      expect(initial.listExtractionJobs()[0]).toMatchObject({ status: 'failed', attempts: 1 });
      await initial.close();

      // Simulate a pre-upgrade v14 database whose extraction_jobs table has no checkpoint_json column.
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE extraction_jobs_old (
          namespace TEXT NOT NULL,
          block_id TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL,
          last_error TEXT,
          next_retry_at TEXT,
          dismissed_at TEXT,
          lease_until TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (namespace, block_id),
          FOREIGN KEY (namespace, block_id) REFERENCES blocks(namespace, id) ON DELETE CASCADE
        ) STRICT;
        INSERT INTO extraction_jobs_old (namespace, block_id, status, attempts, last_error, next_retry_at, dismissed_at, lease_until, updated_at)
          SELECT namespace, block_id, status, attempts, last_error, next_retry_at, dismissed_at, lease_until, updated_at FROM extraction_jobs;
        DROP TABLE extraction_jobs;
        ALTER TABLE extraction_jobs_old RENAME TO extraction_jobs;
        PRAGMA foreign_keys = ON;
      `);
      raw.close();

      // Reopen on upgraded code: column must be added automatically and failed job must recover.
      const reopened = await StrataGate.open({
        database: dbPath,
        namespace: 'legacy',
        blockTurnSize: 1,
        disableElementProjection: true,
        summarizer: validSummary,
        extractor: async (ctx) => {
          expect(ctx.checkpoint?.initial).toBeNull();
          return {
            shouldExtract: true,
            reason: 'recovered',
            events: [{
              title: 'SQLite',
              summary: 'Remember SQLite',
              scope: 'project',
              sourceBlockId: ctx.target.id,
              sourceMessageIds: [ctx.target.l5Raw[0]!.id],
            }],
          };
        },
      });
      expect(reopened.listExtractionJobs()[0]).toMatchObject({ blockId, status: 'failed' });
      expect(reopened.listExtractionJobs()[0]!.checkpoint).toBeUndefined();
      const events = await reopened.retryEventExtraction(blockId);
      expect(events).toHaveLength(1);
      expect(reopened.listBlocks()[0]!.processingStatus).toBe('ready');
      expect(reopened.listExtractionJobs()[0]!.status).toBe('succeeded');
      await reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces lease fencing when a stale worker attempts to save an extraction checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stratagate-checkpoint-lease-'));
    const dbPath = join(dir, 'memory.db');
    let nowMs = Date.parse('2026-12-25T21:00:00+08:00');
    let releaseWorker1!: () => void;
    const worker1InExtractor = new Promise<void>((resolve) => {
      releaseWorker1 = resolve;
    });
    let resumeWorker1!: () => void;
    const worker1Continue = new Promise<void>((resolve) => {
      resumeWorker1 = resolve;
    });
    let worker1SaveError: unknown;
    try {
      const worker1 = await StrataGate.open({
        database: dbPath,
        namespace: 'lease',
        blockTurnSize: 1,
        disableElementProjection: true,
        now: () => new Date(nowMs),
        summarizer: validSummary,
        extractor: async (ctx) => {
          releaseWorker1();
          await worker1Continue;
          try {
            await ctx.checkpoint!.save(sampleCheckpoint({ usedTokens: 999 }));
          } catch (error) {
            worker1SaveError = error;
            throw error;
          }
          return { shouldExtract: false, reason: 'none', events: [] };
        },
      });
      await worker1.appendTurn({ user: 'lease test', assistant: 'ok' }, { deferDerivation: true });
      const run1 = worker1.resumePendingWork();
      await worker1InExtractor;

      // Advance clock past lease expiry and let worker2 take over the extraction job.
      nowMs += 10 * 60_000;
      const worker2 = await StrataGate.open({
        database: dbPath,
        namespace: 'lease',
        blockTurnSize: 1,
        disableElementProjection: true,
        now: () => new Date(nowMs),
        summarizer: validSummary,
        extractor: async (ctx) => {
          await ctx.checkpoint!.save(sampleCheckpoint({ usedTokens: 2_500 }));
          return {
            shouldExtract: true,
            reason: 'worker2 won',
            events: [{
              title: 'Worker 2 fact',
              summary: 'Committed by worker 2',
              scope: 'project',
              sourceBlockId: ctx.target.id,
              sourceMessageIds: [ctx.target.l5Raw[0]!.id],
            }],
          };
        },
      });
      await worker2.resumePendingWork();
      expect(worker2.listBlocks()[0]!.processingStatus).toBe('ready');
      expect(worker2.listEvents()).toHaveLength(1);
      await worker2.close();

      // Now let stale worker1 try to save its checkpoint — must be rejected with StorageConflictError.
      resumeWorker1();
      await expect(run1).rejects.toThrow(StorageConflictError);
      expect(worker1SaveError).toBeInstanceOf(StorageConflictError);
      await worker1.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds consecutive paused waves at MAX_EXTRACTION_PAUSE_WAVES and retains checkpoint for manual retry', async () => {
    let pauseStep = 0;
    let shouldComplete = false;
    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      disableElementProjection: true,
      summarizer: validSummary,
      extractor: async (ctx) => {
        if (shouldComplete) {
          expect(ctx.checkpoint?.initial?.pauseCount).toBe(0);
          expect(ctx.checkpoint?.initial?.completedSlices['0.L']).toBeDefined();
          return {
            shouldExtract: true,
            reason: 'completed on manual retry',
            events: [{
              title: 'Recovered fact',
              summary: 'Finished after manual retry',
              scope: 'project',
              sourceBlockId: ctx.target.id,
              sourceMessageIds: [ctx.target.l5Raw[0]!.id],
            }],
          };
        }
        pauseStep += 1;
        const base = ctx.checkpoint?.initial ?? sampleCheckpoint();
        throw new ExtractionPausedError('wave budget reached', {
          madeProgress: true,
          checkpoint: {
            ...base,
            usedTokens: base.usedTokens + 100,
            totalCalls: base.totalCalls + 1,
          },
        });
      },
    });
    try {
      await memory.appendTurn({ user: 'wave limit', assistant: 'ok' }, { deferDerivation: true });
      // First MAX_EXTRACTION_PAUSE_WAVES pauses keep job pending with attempts=0.
      for (let wave = 1; wave <= MAX_EXTRACTION_PAUSE_WAVES; wave += 1) {
        await memory.resumePendingWork();
        const job = memory.listExtractionJobs()[0]!;
        expect(job.status).toBe('pending');
        expect(job.attempts).toBe(0);
        expect(job.checkpoint?.pauseCount).toBe(wave);
      }
      // Next pause exceeds MAX_EXTRACTION_PAUSE_WAVES -> terminal failure (nextRetryAt=null), checkpoint retained.
      await memory.resumePendingWork();
      const failed = memory.listExtractionJobs()[0]!;
      expect(failed.status).toBe('failed');
      expect(failed.nextRetryAt).toBeNull();
      expect(failed.checkpoint?.completedSlices['0.L']).toBeDefined();
      expect(pauseStep).toBe(MAX_EXTRACTION_PAUSE_WAVES + 1);

      // Manual retry resets pauseCount to 0 while retaining completedSlices.
      shouldComplete = true;
      await memory.retryEventExtraction(memory.listBlocks()[0]!.id);
      expect(memory.listBlocks()[0]!.processingStatus).toBe('ready');
      expect(memory.listEvents()).toHaveLength(1);
      expect(memory.listExtractionJobs()[0]!.checkpoint).toBeUndefined();
    } finally {
      await memory.close();
    }
  });
});
