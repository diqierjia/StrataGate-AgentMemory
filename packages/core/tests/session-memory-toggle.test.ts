import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StrataGate, type BlockSummarizer, type EventExtractor } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';

const validSummary: BlockSummarizer = async (messages) => ({
  l0Title: messages[0]?.content ?? 'block',
  l0Tags: ['session'],
  l1Summary: messages.map(({ content }) => content).join(' '),
  l2Keypoints: messages.map(({ content }) => content),
  shouldExtract: true,
});

const singleEventExtractor: EventExtractor = async ({ target }) => ({
  shouldExtract: true,
  reason: 'durable fact',
  events: [{
    title: `Fact from ${target.id}`,
    summary: `Extracted from turns ${target.startTurn}-${target.endTurn}.`,
    sourceBlockId: target.id,
    sourceMessageIds: [target.l5Raw[0]!.id],
  }],
});

describe('sessionMemoryEnabled toggle in core', () => {
  it('skips summarizer when disabled, still extracts Events every 6 turns, and keeps raw search & agent L4/L5 intact', async () => {
    const summarizer = vi.fn(validSummary);
    const extractor = vi.fn(singleEventExtractor);
    const memory = StrataGate.inMemory({
      blockTurnSize: 6,
      sessionMemoryEnabled: false,
      summarizer,
      extractor,
    });

    for (let turn = 1; turn <= 5; turn += 1) {
      const res = await memory.appendTurn({
        user: `turn ${turn} detail alpha-${turn}`,
        assistant: `ack ${turn}`,
        threadId: 'thread-off',
        receiptId: `off:${turn}`,
      });
      expect(res.sealedBlock).toBeNull();
    }
    expect(extractor).not.toHaveBeenCalled();

    const sixth = await memory.appendTurn({
      user: 'turn 6 unique-needle-xyz',
      assistant: 'ack 6',
      threadId: 'thread-off',
      receiptId: 'off:6',
    });

    expect(summarizer).not.toHaveBeenCalled();
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(sixth.sealedBlock).toMatchObject({
      processingStatus: 'ready',
      shouldExtract: true,
      startTurn: 1,
      endTurn: 6,
    });
    expect(sixth.sealedBlock?.l0Title).toBeUndefined();
    expect(sixth.extractedEvents).toHaveLength(1);
    expect(memory.listSummaryJobs()[0]).toMatchObject({ status: 'skipped', attempts: 0 });
    expect(memory.listExtractionJobs()[0]).toMatchObject({ status: 'succeeded' });

    // Never injected as compressed Session Memory context
    expect(memory.getBlockContext()).toEqual([]);

    // Raw search and agent L4/L5 source tracing still work
    const rawHits = memory.searchRawMemory('unique-needle-xyz');
    expect(rawHits).toHaveLength(1);
    expect(rawHits[0]?.blockId).toBe(sixth.sealedBlock!.id);

    const agentL4 = await memory.expandBlock(sixth.sealedBlock!.id, 4, 'agent');
    expect(agentL4.level).toBe(4);
    expect(agentL4.content).toContain('unique-needle-xyz');

    const agentL5 = await memory.expandBlock(sixth.sealedBlock!.id, 5, 'agent');
    expect(agentL5.level).toBe(5);
    expect(agentL5.content).toContain('unique-needle-xyz');

    // User surface lifting is rejected for summary-skipped archive blocks
    await expect(memory.expandBlock(sixth.sealedBlock!.id, 4, 'user')).rejects.toThrow();
  });

  it('persists skipped summary jobs across SQLite reopen and hides them from compressed block pagination', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-session-toggle-sqlite-'));
    const database = join(dir, 'memory.db');
    const summarizer = vi.fn(validSummary);
    const extractor = vi.fn(singleEventExtractor);

    try {
      let enabled = true;
      const memory = await StrataGate.open({
        database,
        namespace: 'ns:toggle',
        blockTurnSize: 2,
        sessionMemoryEnabled: () => enabled,
        summarizer,
        extractor,
      });

      // Block 1: ON -> compressed
      await memory.appendTurn({ user: 'on-1', assistant: 'ok-1', threadId: 't1', receiptId: 'r1' });
      await memory.appendTurn({ user: 'on-2', assistant: 'ok-2', threadId: 't1', receiptId: 'r2' });
      expect(summarizer).toHaveBeenCalledTimes(1);

      // Block 2: OFF -> summary skipped, event still extracted
      enabled = false;
      await memory.appendTurn({ user: 'off-3', assistant: 'ok-3', threadId: 't1', receiptId: 'r3' });
      await memory.appendTurn({ user: 'off-4', assistant: 'ok-4', threadId: 't1', receiptId: 'r4' });
      expect(summarizer).toHaveBeenCalledTimes(1);
      expect(extractor).toHaveBeenCalledTimes(2);
      memory.close();

      // Reopen with SQLite and verify snapshot + paginated reads
      const storage = new SqliteStorage({ filename: database, readonly: true });
      try {
        const page = storage.readBlockPage('ns:toggle', { offset: 0, limit: 20 }, () => 't1');
        expect(page).not.toBeNull();
        expect(page!.total).toBe(1);
        expect(page!.blockIds).toHaveLength(1);
        expect(page!.model.blocks[0]?.l0Title).toBe('on-1');

        const entries = storage.readDashboardEntries({ namespace: 'ns:toggle', limit: 20 }, () => 't1');
        expect(entries[0]?.snapshot.events).toHaveLength(2);
        const skippedId = entries[0]?.snapshot.summaryJobs.find((j) => j.status === 'skipped')?.blockId;
        expect(skippedId).toBeTruthy();
        expect(page!.blockIds).not.toContain(skippedId);
        // Dashboard projection hydrates only compressed blocks, not summary-skipped archive blocks
        expect(entries[0]?.snapshot.blocks.find((b) => b.id === skippedId)?.l3Condensed).toBe('');
      } finally {
        storage.close();
      }

      const reopened = await StrataGate.open({
        database,
        namespace: 'ns:toggle',
        blockTurnSize: 2,
        sessionMemoryEnabled: () => true,
        summarizer,
        extractor,
      });
      try {
        expect(reopened.listBlocks()).toHaveLength(2);
        expect(reopened.listEvents()).toHaveLength(2);
        expect(reopened.listSummaryJobs().find((j) => j.status === 'skipped')).toBeTruthy();

        // Re-enabling must NOT retroactively summarize the OFF-period block
        const resumed = await reopened.resumePendingWork();
        expect(resumed.readyBlocks).toHaveLength(0);
        expect(summarizer).toHaveBeenCalledTimes(1);

        // And earlier compressed block must not be aged by the OFF-period block
        const beforeContext = reopened.getBlockContext();
        expect(beforeContext).toHaveLength(1);
        expect(beforeContext[0]?.content).toContain('on-1');
        expect(beforeContext[0]?.age).toBe(0);

        // Block 3 after re-enabling compresses normally
        await reopened.appendTurn({ user: 'on-5', assistant: 'ok-5', threadId: 't1', receiptId: 'r5' });
        await reopened.appendTurn({ user: 'on-6', assistant: 'ok-6', threadId: 't1', receiptId: 'r6' });
        expect(summarizer).toHaveBeenCalledTimes(2);
        expect(reopened.getBlockContext()).toHaveLength(2);
        expect(reopened.getBlockContext()[0]?.age).toBe(1);
        expect(reopened.getBlockContext()[1]?.age).toBe(0);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips pending summary jobs if Session Memory is turned off before background processing runs', async () => {
    let enabled = true;
    const summarizer = vi.fn(validSummary);
    const extractor = vi.fn(singleEventExtractor);

    const memory = StrataGate.inMemory({
      blockTurnSize: 1,
      sessionMemoryEnabled: () => enabled,
      summarizer,
      extractor,
    });

    // Sealed while ON, but derivation deferred
    const sealed = await memory.appendTurn(
      { user: 'deferred turn', assistant: 'saved', threadId: 't-defer', receiptId: 'defer:1' },
      { deferDerivation: true },
    );
    expect(sealed.sealedBlock?.processingStatus).toBe('pending');
    expect(memory.listSummaryJobs()[0]?.status).toBe('pending');

    // User turns Session Memory OFF before background worker runs
    enabled = false;
    const result = await memory.resumePendingWork();
    expect(summarizer).not.toHaveBeenCalled();
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(result.readyBlocks).toHaveLength(1);
    expect(result.extractedEvents).toHaveLength(1);
    expect(memory.listSummaryJobs()[0]?.status).toBe('skipped');
    expect(memory.getBlockContext()).toEqual([]);
  });
});
