import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrataGate, renderBlock } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';
import type { BlockSummarizer, ToolTrace } from '../src/types.js';

// The retired Topic projection is intentionally not part of durable snapshots.
function withoutRetiredTopics<T extends { memoryTopicState?: unknown }>(snapshot: T): unknown {
  const { memoryTopicState: _retired, ...rest } = snapshot;
  return JSON.parse(JSON.stringify(rest));
}

function isDeferred(target: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(target, key)?.get !== undefined;
}

const tempDirs: string[] = [];

async function databasePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stratagate-lazy-'));
  tempDirs.push(dir);
  return join(dir, 'memory.sqlite');
}

const summarizer: BlockSummarizer = async (messages) => ({
  shouldExtract: false,
  l0Title: `Block ${messages[0]?.id ?? 'empty'}`,
  l0Tags: ['lazy-test'],
  l1Summary: `Summary of ${messages[0]?.content.slice(0, 40) ?? 'empty'}`,
  l2Keypoints: [`Keypoint for ${messages[0]?.id ?? 'empty'}`],
});

async function coldHistory() {
  const database = await databasePath();
  const namespace = 'lazy:cold-history';
  const options = { database, namespace, blockTurnSize: 1, summarizer, maxHydratedBlockPayloads: 0, maxHydratedMessagePayloads: 0 };
  const storage = new SqliteStorage({ filename: database });
  let nextId = 0;
  const memory = await StrataGate.openWithStorage({ ...options, storage, idFactory: prefix => `${prefix}_${++nextId}` });
  for (const label of ['first', 'second']) {
    await memory.appendTurn({ threadId: label, user: `question ${label}`, assistant: `answer ${label}`,
      assistantToolCalls: [{ name: 'read', arguments: { label }, result: `result ${label}` }] });
  }
  const durable = async () => (await storage.load(namespace))!.snapshot;
  const original = await durable();
  return { memory, storage, options, original, durable };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SQLite lazy loading and on-demand hydration', () => {
  it('preserves NUL-prefixed and NUL-only contents through lazy reads, export, and a full save', async () => {
    const database = await databasePath();
    const namespace = 'lazy:nul-content';
    const expected = ['\0abc', '\0'];
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const block = (await seed.appendTurn({ user: expected[0]!, assistant: expected[1]! })).sealedBlock!;
    await seed.close();

    const storage = new SqliteStorage({ filename: database });
    try {
      const loaded = (await storage.load(namespace, { lazy: true }))!;
      expect(loaded.deferredContentMessageIds).toEqual(block.l5Raw.map(m => m.id));
      expect(loaded.snapshot.blocks[0]!.l5Raw.map(m => m.content)).toEqual(['', '']);
    } finally { await storage.close(); }

    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const messages = reader.listBlocks()[0]!.l5Raw;
      expect(messages.every(m => isDeferred(m, 'content'))).toBe(true);
      expect(messages[0]!.content).toBe(expected[0]);
      expect(reader.exportSnapshot().blocks[0]!.l5Raw.map(m => m.content)).toEqual(expected);
    } finally { await reader.close(); }

    const changed = await StrataGate.open({ database, namespace, blockTurnSize: 2, summarizer });
    await changed.close();
    const reopened = await StrataGate.open({ database, namespace, blockTurnSize: 2, summarizer });
    try { expect(reopened.exportSnapshot().blocks[0]!.l5Raw.map(m => m.content)).toEqual(expected); }
    finally { await reopened.close(); }
  });

  it('falls back to a full load for custom adapters without content hydration on open and reload', async () => {
    const database = await databasePath();
    const namespace = 'lazy:adapter-content-fallback';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    await seed.appendTurn({ user: 'original', assistant: 'answer' });
    await seed.close();
    const storage = new SqliteStorage({ filename: database });
    const load = vi.fn(storage.load.bind(storage));
    const adapter = {
      load, save: storage.save.bind(storage),
      loadBlockPayloads: storage.loadBlockPayloads.bind(storage),
      loadMessageToolCalls: storage.loadMessageToolCalls.bind(storage),
    };
    const reader = await StrataGate.openWithStorage({ storage: adapter, namespace, blockTurnSize: 1, summarizer });
    try {
      expect(load.mock.calls.map(call => call[1])).toEqual([{ lazy: true }, undefined]);
      expect(reader.exportSnapshot().blocks[0]!.l5Raw.map(m => m.content)).toEqual(['original', 'answer']);
      const full = (await storage.load(namespace))!;
      full.snapshot.blocks[0]!.l5Raw[0]!.content = 'updated';
      await storage.save(namespace, full.snapshot, full.revision);
      load.mockClear();
      expect(await reader.reloadFromStorage()).toBe(true);
      expect(load.mock.calls.map(call => call[1])).toEqual([{ lazy: true }, undefined]);
      expect(reader.exportSnapshot().blocks[0]!.l5Raw[0]!.content).toBe('updated');
    } finally { await reader.close(); await storage.close(); }
  });
  it('cleans deleted deferred block and message payloads and restores them after a failed mutation', async () => {
    const database = await databasePath();
    const namespace = 'lazy:delete-rollback';
    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const kept = (await writer.appendTurn({ user: 'keep', assistant: 'kept', assistantToolCalls: [{ name: 'read', arguments: {}, result: 'kept output' }] })).sealedBlock!;
    const removed = (await writer.appendTurn({ user: 'remove', assistant: 'removed', assistantToolCalls: [{ name: 'read', arguments: {}, result: 'removed output' }] })).sealedBlock!;
    await writer.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const internal = reader as unknown as {
        blocks: Array<typeof removed>;
        deferredContentMessageIds: Set<string>;
        markRawMessagesDeleted(ids: Set<string>): void;
        commitMutation(fn: () => void): Promise<void>;
      };
      const remove = () => {
        const index = internal.blocks.findIndex(block => block.id === removed.id);
        const [block] = internal.blocks.splice(index, 1);
        internal.markRawMessagesDeleted(new Set(block!.l5Raw.map(message => message.id)));
      };
      const save = vi.spyOn(SqliteStorage.prototype, 'saveChanges').mockRejectedValueOnce(new Error('injected save failure'));
      await expect(internal.commitMutation(remove)).rejects.toThrow('injected save failure');
      const restored = reader.listBlocks().find(block => block.id === removed.id)!;
      expect(isDeferred(restored, 'l3Condensed')).toBe(true);
      expect(restored.l5Raw.some(message => isDeferred(message, 'toolCalls'))).toBe(true);
      expect(restored.l5Raw.every(message => internal.deferredContentMessageIds.has(message.id))).toBe(true);
      save.mockRestore();
      await internal.commitMutation(remove);
      expect(removed.l5Raw.every(message => !internal.deferredContentMessageIds.has(message.id))).toBe(true);
      const snapshot = reader.exportSnapshot();
      expect(snapshot.blocks[0]!.l5Raw.map(message => message.content)).toEqual(kept.l5Raw.map(message => message.content));
      expect(snapshot.blocks.map(block => block.id)).toEqual([kept.id]);
      expect(snapshot.blocks[0]!.l3Condensed).toBe(kept.l3Condensed);
      expect(snapshot.blocks[0]!.l4Readable).toBe(kept.l4Readable);
      expect(snapshot.blocks[0]!.l5Raw.find(message => message.role === 'assistant')!.toolCalls).toEqual(kept.l5Raw.find(message => message.role === 'assistant')!.toolCalls);
    } finally { await reader.close(); }
  });
  it('keeps deferred records intact after a failed deletion and still rejects missing live tool payloads', async () => {
    const database = await databasePath();
    const namespace = 'lazy:failed-delete';
    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const original = (await writer.appendTurn({ user: 'keep', assistant: 'answer', assistantToolCalls: [{ name: 'read', arguments: {}, result: 'original output' }] })).sealedBlock!;
    await writer.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const internal = reader as unknown as { blocks: Array<typeof original>; markRawMessagesDeleted(ids: Set<string>): void; commitMutation(fn: () => void): Promise<void> };
      vi.spyOn(SqliteStorage.prototype, 'saveChanges').mockRejectedValueOnce(new Error('injected save failure'));
      await expect(internal.commitMutation(() => {
        const [block] = internal.blocks.splice(0, 1);
        internal.markRawMessagesDeleted(new Set(block!.l5Raw.map(message => message.id)));
      })).rejects.toThrow('injected save failure');
      const missing = vi.spyOn(SqliteStorage.prototype, 'loadMessageToolCalls').mockReturnValueOnce(new Map());
      expect(() => reader.exportSnapshot()).toThrow('Missing deferred tool calls');
      missing.mockRestore();
      const restored = reader.exportSnapshot().blocks[0]!;
      expect(restored.l3Condensed).toBe(original.l3Condensed);
      expect(restored.l4Readable).toBe(original.l4Readable);
      expect(restored.l5Raw.find(message => message.role === 'assistant')!.toolCalls).toEqual(original.l5Raw.find(message => message.role === 'assistant')!.toolCalls);
    } finally { await reader.close(); }
  });
  it('prunes removed content IDs even when other deferred sets are empty', async () => {
    const database = await databasePath();
    const namespace = 'lazy:content-prune';
    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const kept = (await writer.appendTurn({ user: 'kept content', assistant: 'kept answer' })).sealedBlock!;
    const removed = (await writer.appendTurn({ user: 'deleted content', assistant: 'deleted answer' })).sealedBlock!;
    await writer.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const internal = reader as unknown as { blocks: Array<typeof removed>; deferredBlockPayloadIds: Set<string>; deferredToolCallMessageIds: Set<string>; deferredContentMessageIds: Set<string>; hydrateBlockPayloads(ids: string[]): void; hydrateMessageToolCalls(ids: string[]): void; commitMutation(fn: () => void): Promise<void> };
      internal.hydrateBlockPayloads([...internal.deferredBlockPayloadIds]);
      internal.hydrateMessageToolCalls([...internal.deferredToolCallMessageIds]);
      await internal.commitMutation(() => { internal.blocks.splice(internal.blocks.findIndex(block => block.id === removed.id), 1); });
      expect(removed.l5Raw.every(message => !internal.deferredContentMessageIds.has(message.id))).toBe(true);
      expect(reader.exportSnapshot().blocks[0]!.l5Raw.map(message => message.content)).toEqual(kept.l5Raw.map(message => message.content));
    } finally { await reader.close(); }
  });
  it('does not overwrite content when hydration fails during open-time settings save', async () => {
    const database = await databasePath();
    const namespace = 'lazy:open-save-failure';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    await seed.appendTurn({ user: 'save original', assistant: 'save answer' });
    await seed.close();
    const spy = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents').mockReturnValueOnce(new Map());
    await expect(StrataGate.open({ database, namespace, blockTurnSize: 2, summarizer })).rejects.toThrow('Missing deferred message content');
    spy.mockRestore();
    const storage = new SqliteStorage({ filename: database });
    try { expect((await storage.load(namespace))!.snapshot.blocks[0]!.l5Raw.map(m => m.content)).toEqual(['save original', 'save answer']); }
    finally { await storage.close(); }
  });

  it('fails closed on incomplete content hydration and survives reload with stale references', async () => {
    const database = await databasePath();
    const namespace = 'lazy:content-failure';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    await seed.appendTurn({ user: 'original content', assistant: 'original answer' });
    await seed.close();
    const first = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const second = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const old = first.listBlocks()[0]!.l5Raw[0]!;
      const load = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents').mockReturnValueOnce(new Map());
      expect(() => old.content).toThrow('Missing deferred message content');
      expect(isDeferred(old, 'content')).toBe(true);
      expect(old.content).toBe('original content');
      load.mockRestore();
      const stale = first.listBlocks()[0]!.l5Raw[1]!;
      await second.appendTurn({ user: 'new turn', assistant: 'new answer' });
      await first.reloadFromStorage();
      expect(() => stale.content).toThrow('Stale deferred message reference');
      expect(first.listBlocks()[0]!.l5Raw[1]!.content).toBe('original answer');
    } finally { await first.close(); await second.close(); }
  });

  it('preserves direct content edits and other deferred contents through a save', async () => {
    const database = await databasePath();
    const namespace = 'lazy:content-edit';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    await seed.appendTurn({ user: 'before edit', assistant: 'keep answer' });
    await seed.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const block = reader.listBlocks()[0]!;
      block.l5Raw[0]!.content = 'after edit';
      await reader.addEvent({ title: 'save', summary: 'save', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
    } finally { await reader.close(); }
    const storage = new SqliteStorage({ filename: database });
    try { expect((await storage.load(namespace))!.snapshot.blocks[0]!.l5Raw.map(m => m.content)).toEqual(['after edit', 'keep answer']); }
    finally { await storage.close(); }
  });

  it('keeps a failed batch hydration retryable without partially replacing getters', async () => {
    const database = await databasePath();
    const namespace = 'lazy:partial-content';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    await seed.appendTurn({ user: 'batch first', assistant: 'batch second' });
    await seed.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const messages = reader.listBlocks()[0]!.l5Raw;
      const spy = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents').mockReturnValueOnce(new Map([[messages[0]!.id, 'batch first']]));
      expect(() => reader.hydrateMessages(messages.map(m => m.id))).toThrow('Missing deferred message content');
      expect(messages.every(m => isDeferred(m, 'content'))).toBe(true);
      reader.hydrateMessages(messages.map(m => m.id));
      expect(messages.map(m => m.content)).toEqual(['batch first', 'batch second']);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { await reader.close(); }
  });

  it('hydrates historical payloads after an unrelated concurrent revision and rejects stale writes', async () => {
    const database = await databasePath();
    const namespace = 'lazy:revision';
    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const original = (await seed.appendTurn({ user: 'one', assistant: 'one', assistantToolCalls: [{ name: 'read', arguments: {}, result: 'data' }] })).sealedBlock!;
    await seed.close();
    const first = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const second = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const block = first.listBlocks()[0]!;
      await second.appendTurn({ user: 'two', assistant: 'two' });
      expect(block.l3Condensed).toBe(original.l3Condensed);
      expect(block.l4Readable).toBe(original.l4Readable);
      expect(block.l5Raw.find(m => m.role === 'assistant')!.toolCalls).toEqual(original.l5Raw.find(m => m.role === 'assistant')!.toolCalls);
      await expect(first.appendTurn({ user: 'stale', assistant: 'write' })).rejects.toThrow();
      await first.reloadFromStorage();
      expect(first.listBlocks()).toHaveLength(2);
    } finally { await first.close(); await second.close(); }
  });
  it('keeps property operations transparent and fails closed when deferred rows are unavailable', async () => {
    const database = await databasePath();
    const namespace = 'lazy:properties';
    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const original = (await writer.appendTurn({ user: 'test', assistant: 'ok', assistantToolCalls: [{ name: 'test', arguments: {}, result: 'payload' }] })).sealedBlock!;
    await writer.close();
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      const block = reader.listBlocks()[0]!;
      expect(Object.keys(block)).toContain('l3Condensed');
      expect('l3Condensed' in block).toBe(true);
      expect(Object.hasOwn(block, 'l3Condensed')).toBe(true);
      const load = vi.spyOn(SqliteStorage.prototype, 'loadBlockPayloads').mockReturnValueOnce(new Map());
      expect(() => block.l3Condensed).toThrow('Missing deferred block payload');
      expect(isDeferred(block, 'l3Condensed')).toBe(true);
      expect(({ ...block }).l3Condensed).toBe(original.l3Condensed);
      expect(JSON.parse(JSON.stringify(block)).l4Readable).toBe(original.l4Readable);
      expect(load).toHaveBeenCalledTimes(2);
      const message = block.l5Raw.find(m => 'toolCalls' in m)!;
      Reflect.set(message, 'toolCalls', undefined);
      expect(message.toolCalls).toBeUndefined();
      await reader.addEvent({ title: 'persist', summary: 'persist', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
    } finally { await reader.close(); }
    const storage = new SqliteStorage({ filename: database });
    try {
      const saved = (await storage.load(namespace))!.snapshot.blocks[0]!;
      expect(saved.l3Condensed).toBe(original.l3Condensed);
      expect(saved.l5Raw.find(m => m.role === 'assistant')!.toolCalls).toBeUndefined();
    } finally { await storage.close(); }
  });
  it('defers sealed ready block L3/L4 and toolCalls on open while keeping pending blocks and openTail eager', async () => {
    const database = await databasePath();
    const namespace = 'lazy:basic';
    const readyToolCalls: ToolTrace[] = [
      { name: 'read_file', arguments: { path: 'src/app.ts' }, result: 'const x = 1;\n[Attachment: spec-doc.pdf | id=att_1]' },
    ];
    const pendingToolCalls: ToolTrace[] = [
      { name: 'bash', arguments: { cmd: 'ls' }, result: 'README.md' },
    ];
    const tailToolCalls: ToolTrace[] = [
      { name: 'grep', arguments: { pattern: 'TODO' }, result: 'src/index.ts:10' },
    ];

    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 2, summarizer });
    await writer.appendTurn({ threadId: 't1', user: 'First ready turn', assistant: 'Done first', assistantToolCalls: readyToolCalls });
    const readySeal = await writer.appendTurn({ threadId: 't1', user: 'Second ready turn', assistant: 'Done second' });
    const readyBlockId = readySeal.sealedBlock!.id;

    // Pending block (deferred summarization)
    await writer.appendTurn({ threadId: 't2', user: 'Pending turn 1', assistant: 'Ack 1', assistantToolCalls: pendingToolCalls }, { deferDerivation: true });
    const pendingSeal = await writer.appendTurn({ threadId: 't2', user: 'Pending turn 2', assistant: 'Ack 2' }, { deferDerivation: true });
    const pendingBlockId = pendingSeal.sealedBlock!.id;

    // Open tail message
    await writer.appendTurn({ threadId: 't3', user: 'Open tail turn', assistant: 'Tail reply', assistantToolCalls: tailToolCalls });

    await writer.close();

    // Direct storage.load(namespace) without lazy flag still returns full snapshot
    const directStorage = new SqliteStorage({ filename: database });
    let expectedFull;
    try {
      expectedFull = (await directStorage.load(namespace))!.snapshot;
      const directReady = expectedFull.blocks.find((b) => b.id === readyBlockId)!;
      expect(directReady.l3Condensed.length).toBeGreaterThan(0);
      expect(directReady.l4Readable.length).toBeGreaterThan(0);
      expect(directReady.l5Raw.find((m) => m.role === 'assistant')!.toolCalls).toEqual(readyToolCalls);
    } finally {
      await directStorage.close();
    }

    // StrataGate.open uses lazy loading
    const blockPayloadSpy = vi.spyOn(SqliteStorage.prototype, 'loadBlockPayloads');
    const toolCallSpy = vi.spyOn(SqliteStorage.prototype, 'loadMessageToolCalls');
    const contentSpy = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents');
    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 2, summarizer });
    try {
      expect(blockPayloadSpy).not.toHaveBeenCalled();
      expect(toolCallSpy).not.toHaveBeenCalled();
      expect(contentSpy).not.toHaveBeenCalled();

      const readyBlock = reader.listBlocks().find((b) => b.id === readyBlockId)!;
      const pendingBlock = reader.listBlocks().find((b) => b.id === pendingBlockId)!;
      const tailAssistant = reader.listOpenTail().find((m) => m.role === 'assistant')!;

      // Sealed ready block has heavy payloads (L3/L4, toolCalls, and message content) deferred
      expect(isDeferred(readyBlock, 'l3Condensed')).toBe(true);
      expect(isDeferred(readyBlock, 'l4Readable')).toBe(true);
      expect(readyBlock.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);
      expect(readyBlock.l5Raw.every((m) => isDeferred(m, 'content'))).toBe(true);
      expect(blockPayloadSpy).not.toHaveBeenCalled();
      expect(toolCallSpy).not.toHaveBeenCalled();
      expect(contentSpy).not.toHaveBeenCalled();

      // Pending block and openTail remain eagerly loaded
      expect(pendingBlock.l3Condensed.length).toBeGreaterThan(0);
      expect(pendingBlock.l4Readable.length).toBeGreaterThan(0);
      expect(pendingBlock.l5Raw.some((m) => m.toolCalls?.length === 1)).toBe(true);
      expect(pendingBlock.l5Raw.every((m) => !isDeferred(m, 'content'))).toBe(true);
      expect(isDeferred(tailAssistant, 'content')).toBe(false);
      expect(tailAssistant.toolCalls).toEqual(tailToolCalls);

      // exportSnapshot hydrates everything and matches the full snapshot identically
      const exported = reader.exportSnapshot();
      expect(withoutRetiredTopics(exported)).toEqual(withoutRetiredTopics(expectedFull));
      expect(blockPayloadSpy).toHaveBeenCalledTimes(1);
      expect(toolCallSpy).toHaveBeenCalledTimes(1);
      expect(contentSpy).toHaveBeenCalledTimes(1);

      // Second exportSnapshot does not hit SQLite again
      reader.exportSnapshot();
      expect(blockPayloadSpy).toHaveBeenCalledTimes(1);
      expect(toolCallSpy).toHaveBeenCalledTimes(1);
      expect(contentSpy).toHaveBeenCalledTimes(1);
    } finally {
      await reader.close();
    }
  });

  it('hydrates toolCalls on demand for getBlockContext, expandBlock, getRawMessagesByIds, searchRawMemory, and hydrateBlock without hydrating unrelated threads', async () => {
    const database = await databasePath();
    const namespace = 'lazy:ondemand';
    const makeTools = (label: string): ToolTrace[] => [
      { name: 'read_file', arguments: { path: `${label}.ts` }, result: `payload-${label}\n[Attachment: ${label}.pdf]` },
    ];

    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    const b1 = (await writer.appendTurn({ threadId: 't1', user: 'alpha keyword one', assistant: 'reply one', assistantToolCalls: makeTools('one') })).sealedBlock!;
    const b2 = (await writer.appendTurn({ threadId: 't2', user: 'beta keyword two', assistant: 'reply two', assistantToolCalls: makeTools('two') })).sealedBlock!;
    const b3 = (await writer.appendTurn({ threadId: 't3', user: 'gamma keyword three', assistant: 'reply three', assistantToolCalls: makeTools('three') })).sealedBlock!;
    const b4 = (await writer.appendTurn({ threadId: 't4', user: 'delta keyword four', assistant: 'reply four', assistantToolCalls: makeTools('four') })).sealedBlock!;
    const expectedB1L5 = renderBlock(b1, 5);
    const expectedB2L5 = renderBlock(b2, 5);
    await writer.close();

    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      // 1. getBlockContext('t1') hydrates t1 toolCalls (preserving attachment refs) without touching t2/t3/t4
      const ctx1 = reader.getBlockContext('t1');
      expect(ctx1).toHaveLength(1);
      expect(ctx1[0]!.content).toContain('one.pdf');
      expect(reader.listBlocks().find((b) => b.id === b2.id)!.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);
      expect(reader.listBlocks().find((b) => b.id === b3.id)!.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);
      expect(reader.listBlocks().find((b) => b.id === b4.id)!.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);

      // 2. expandBlock(b2.id, 5) hydrates b2 toolCalls and renders identical L5 transcript
      const expanded = await reader.expandBlock(b2.id, 5, 'user');
      expect(expanded.content).toBe(expectedB2L5);
      expect(reader.listBlocks().find((b) => b.id === b3.id)!.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);

      // 3. getRawMessagesByIds hydrates requested message in b3 without touching b4
      const b3AssistantId = b3.l5Raw.find((m) => m.role === 'assistant')!.id;
      const rawMsgs = reader.getRawMessagesByIds([b3AssistantId]);
      expect(rawMsgs).toHaveLength(1);
      expect(rawMsgs[0]!.toolCalls).toEqual(makeTools('three'));
      expect(reader.listBlocks().find((b) => b.id === b4.id)!.l5Raw.some((m) => isDeferred(m, 'toolCalls'))).toBe(true);

      // 4. searchRawMemory hydrates returned hits + nearby messages in b4
      const hits = reader.searchRawMemory('delta four', 2);
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits.every((h) => h.blockId === b4.id)).toBe(true);
      expect(hits[0]!.nearby.some((m) => m.toolCalls?.[0]?.arguments?.path === 'four.ts')).toBe(true);

      // 5. hydrateBlock hydrates l3Condensed/l4Readable/toolCalls for b1
      const hydratedB1 = reader.hydrateBlock(b1.id)!;
      expect(hydratedB1.l3Condensed.length).toBeGreaterThan(0);
      expect(hydratedB1.l4Readable.length).toBeGreaterThan(0);
      expect(renderBlock(hydratedB1, 5)).toBe(expectedB1L5);
    } finally {
      await reader.close();
    }
  });

  it('never overwrites deferred SQLite payloads during saveChanges, block metadata updates, settings changes, or rollback', async () => {
    const database = await databasePath();
    const namespace = 'lazy:persistence-safety';
    const tools: ToolTrace[] = [
      { name: 'edit_file', arguments: { file: 'core.ts', lines: [1, 20] }, result: 'applied patch cleanly' },
    ];

    const seed = await StrataGate.open({ database, namespace, blockTurnSize: 1, blockDecayLambda: 0.4, summarizer });
    const b1 = (await seed.appendTurn({ threadId: 't1', user: 'Build parser', assistant: 'Parser built', assistantToolCalls: tools })).sealedBlock!;
    const b2 = (await seed.appendTurn({ threadId: 't2', user: 'Build lexer', assistant: 'Lexer built', assistantToolCalls: tools })).sealedBlock!;
    const originalB1L3 = b1.l3Condensed;
    const originalB1L4 = b1.l4Readable;
    const originalB2L3 = b2.l3Condensed;
    const originalB2L4 = b2.l4Readable;
    await seed.close();

    // 1. Reopen lazily, append an unrelated turn (saveChanges) + update surface level on b1
    const session = await StrataGate.open({ database, namespace, blockTurnSize: 1, blockDecayLambda: 0.4, summarizer });
    const blockPayloadSpy = vi.spyOn(SqliteStorage.prototype, 'loadBlockPayloads');
    const contentSpy = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents');
    await session.appendTurn({ threadId: 't3', user: 'Unrelated turn', assistant: 'Unrelated reply' });
    // Unrelated append should NOT have hydrated b1 or b2 payloads or contents
    expect(blockPayloadSpy).not.toHaveBeenCalled();
    expect(contentSpy).not.toHaveBeenCalled();

    // Update block metadata on b1 (both fast commitRecords and full saveChanges path via addEvent + pointer change)
    await session.setBlockSurfaceLevel(b1.id, 3);
    await session.addEvent({
      title: 'Parser completed',
      summary: 'Built parser in t1',
      sourceBlockId: b1.id,
      sourceMessageIds: [b1.l5Raw[0]!.id],
    });
    await session.close();

    // Verify SQLite still holds the exact original l3Condensed, l4Readable, and toolCalls for both b1 and b2
    const check1 = new SqliteStorage({ filename: database });
    try {
      const snap = (await check1.load(namespace))!.snapshot;
      const savedB1 = snap.blocks.find((b) => b.id === b1.id)!;
      const savedB2 = snap.blocks.find((b) => b.id === b2.id)!;
      expect(savedB1.l3Condensed).toBe(originalB1L3);
      expect(savedB1.l4Readable).toBe(originalB1L4);
      expect(savedB1.l5Raw.find((m) => m.role === 'assistant')!.toolCalls).toEqual(tools);
      expect(savedB2.l3Condensed).toBe(originalB2L3);
      expect(savedB2.l4Readable).toBe(originalB2L4);
      expect(savedB2.l5Raw.find((m) => m.role === 'assistant')!.toolCalls).toEqual(tools);
    } finally {
      await check1.close();
    }

    // 2. Reopen with changed blockDecayLambda (triggers full storage.save() in openWithStorage)
    const reconfigured = await StrataGate.open({ database, namespace, blockTurnSize: 1, blockDecayLambda: 0.55, summarizer });
    await reconfigured.close();

    const check2 = new SqliteStorage({ filename: database });
    try {
      const snap = (await check2.load(namespace))!.snapshot;
      expect(snap.blockDecayLambda).toBe(0.55);
      const savedB1 = snap.blocks.find((b) => b.id === b1.id)!;
      const savedB2 = snap.blocks.find((b) => b.id === b2.id)!;
      expect(savedB1.l3Condensed).toBe(originalB1L3);
      expect(savedB1.l4Readable).toBe(originalB1L4);
      expect(savedB1.l5Raw.find((m) => m.role === 'assistant')!.toolCalls).toEqual(tools);
      expect(savedB2.l3Condensed).toBe(originalB2L3);
      expect(savedB2.l4Readable).toBe(originalB2L4);
      expect(savedB2.l5Raw.find((m) => m.role === 'assistant')!.toolCalls).toEqual(tools);
    } finally {
      await check2.close();
    }
  });

  it('scales cleanly across 120 sealed blocks with large tool payloads and preserves exact round-trip equivalence', async () => {
    const database = await databasePath();
    const namespace = 'lazy:scale';
    const bigResult = 'x'.repeat(4_000);

    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    for (let i = 0; i < 120; i += 1) {
      const threadId = `thread-${i % 12}`;
      await writer.appendTurn({
        threadId,
        user: `User task ${i} in ${threadId}`,
        assistant: `Completed task ${i}`,
        assistantToolCalls: [{ name: 'read_file', arguments: { index: i }, result: `${i}:${bigResult}` }],
      });
    }
    await writer.close();

    const fullStorage = new SqliteStorage({ filename: database });
    let expectedSnapshot;
    try {
      expectedSnapshot = (await fullStorage.load(namespace))!.snapshot;
    } finally {
      await fullStorage.close();
    }

    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer });
    try {
      // All 120 sealed ready blocks start unhydrated (L3/L4, toolCalls, and message contents)
      const unhydratedBlocks = reader.listBlocks().filter((b) => isDeferred(b, 'l3Condensed') && isDeferred(b, 'l4Readable'));
      expect(unhydratedBlocks).toHaveLength(120);
      expect(reader.listBlocks().every((b) => b.l5Raw.some((m) => isDeferred(m, 'toolCalls')))).toBe(true);
      expect(reader.listBlocks().every((b) => b.l5Raw.every((m) => isDeferred(m, 'content')))).toBe(true);

      // FTS-backed searchRawMemory hydrates ONLY the matched message(s), leaving >115 blocks' contents untouched
      const searchHits = reader.searchRawMemory('117', 2);
      expect(searchHits.length).toBeGreaterThanOrEqual(1);
      expect(searchHits[0]!.message.content).toContain('117');
      const stillDeferredAfterSearch = reader.listBlocks().filter((b) => b.l5Raw.every((m) => isDeferred(m, 'content')));
      expect(stillDeferredAfterSearch.length).toBeGreaterThanOrEqual(118);

      // Reading thread-0 hydrates only thread-0's 10 blocks; the other threads stay deferred
      const thread0Context = reader.getBlockContext('thread-0');
      expect(thread0Context).toHaveLength(10);
      const hydratedToolBlocks = reader.listBlocks().filter((b) => b.l5Raw.every((m) => !isDeferred(m, 'toolCalls')));
      expect(hydratedToolBlocks.length).toBeLessThanOrEqual(12);
      // Direct property access on a still-deferred block transparently hydrates L3 and content on demand
      const directBlock = reader.listBlocks().find((b) => b.threadId === 'thread-1')!;
      expect(isDeferred(directBlock, 'l3Condensed')).toBe(true);
      expect(isDeferred(directBlock.l5Raw[0]!, 'content')).toBe(true);
      expect(directBlock.l3Condensed.length).toBeGreaterThan(0);
      expect(directBlock.l5Raw[0]!.content).toContain('User task');
      expect(isDeferred(directBlock, 'l3Condensed')).toBe(false);
      expect(isDeferred(directBlock.l5Raw[0]!, 'content')).toBe(false);

      // Exported block payloads match canonical full load 100% identically
      const exported = reader.exportSnapshot();
      expect(exported.blocks.map(({ id, l3Condensed, l4Readable, l5Raw }) => ({ id, l3Condensed, l4Readable, l5Raw })))
        .toEqual(expectedSnapshot.blocks.map(({ id, l3Condensed, l4Readable, l5Raw }) => ({ id, l3Condensed, l4Readable, l5Raw })));
    } finally {
      await reader.close();
    }
  }, 30_000);

  it('enforces bounded LRU hydration caps across long-running reads, post-export reclamation, and newly sealed blocks without data loss', async () => {
    const database = await databasePath();
    const namespace = 'lazy:lru';
    const makeTools = (idx: number): ToolTrace[] => [
      { name: 'read_file', arguments: { idx }, result: `tool-result-${idx}` },
    ];

    // 1. Long-running writer sealing 12 blocks with tight LRU caps (max 3 blocks, max 4 messages)
    const writer = await StrataGate.open({
      database,
      namespace,
      blockTurnSize: 1,
      summarizer,
      maxHydratedBlockPayloads: 3,
      maxHydratedMessagePayloads: 4,
    });
    const blockIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const sealed = (await writer.appendTurn({
        threadId: `t-${i % 3}`,
        user: `User message ${i}`,
        assistant: `Assistant reply ${i}`,
        assistantToolCalls: makeTools(i),
      })).sealedBlock!;
      blockIds.push(sealed.id);
    }
    try {
      // Cold blocks sealed earlier in the same session are automatically evicted back to deferred getters
      const hydratedBlocksNow = writer.listBlocks().filter((b) => !isDeferred(b, 'l3Condensed'));
      const hydratedContentMsgsNow = writer.listBlocks().flatMap((b) => b.l5Raw).filter((m) => !isDeferred(m, 'content'));
      const hydratedToolMsgsNow = writer.listBlocks().flatMap((b) => b.l5Raw).filter((m) => !isDeferred(m, 'toolCalls') && m.role === 'assistant');
      expect(hydratedBlocksNow.length).toBeLessThanOrEqual(3);
      expect(hydratedContentMsgsNow.length).toBeLessThanOrEqual(4);
      expect(hydratedToolMsgsNow.length).toBeLessThanOrEqual(4);

      // Evicted oldest block (block 0) still transparently re-hydrates on demand with exact data
      const oldest = writer.listBlocks().find((b) => b.id === blockIds[0])!;
      expect(isDeferred(oldest, 'l3Condensed')).toBe(true);
      expect(isDeferred(oldest.l5Raw[0]!, 'content')).toBe(true);
      expect(oldest.l3Condensed).toContain('User message 0');
      expect(oldest.l5Raw[0]!.content).toBe('User message 0');
      expect(oldest.l5Raw[1]!.toolCalls).toEqual(makeTools(0));

      // exportSnapshot hydrates everything for the clone, then immediately reclaims cold payloads back to LRU bounds
      const exported = writer.exportSnapshot();
      expect(exported.blocks).toHaveLength(12);
      for (let i = 0; i < 12; i += 1) {
        const expBlock = exported.blocks[i]!;
        expect(expBlock.l3Condensed).toContain(`User message ${i}`);
        expect(expBlock.l5Raw[0]!.content).toBe(`User message ${i}`);
        expect(expBlock.l5Raw[1]!.toolCalls).toEqual(makeTools(i));
      }
      expect(writer.listBlocks().filter((b) => !isDeferred(b, 'l3Condensed')).length).toBeLessThanOrEqual(3);
      expect(writer.listBlocks().flatMap((b) => b.l5Raw).filter((m) => !isDeferred(m, 'content')).length).toBeLessThanOrEqual(4);

      // Appending another turn after eviction preserves all 12 previous blocks intact in SQLite
      await writer.appendTurn({ threadId: 't-new', user: 'After eviction', assistant: 'Still intact' });
    } finally {
      await writer.close();
    }

    // Full SQLite check confirms zero data loss across all 13 blocks
    const verifyStorage = new SqliteStorage({ filename: database });
    try {
      const full = (await verifyStorage.load(namespace))!.snapshot;
      expect(full.blocks).toHaveLength(13);
      for (let i = 0; i < 12; i += 1) {
        expect(full.blocks[i]!.l3Condensed).toContain(`User message ${i}`);
        expect(full.blocks[i]!.l5Raw[0]!.content).toBe(`User message ${i}`);
        expect(full.blocks[i]!.l5Raw[1]!.toolCalls).toEqual(makeTools(i));
      }
    } finally {
      await verifyStorage.close();
    }
  });

  it('restores evicted history after failed undo and preserves it on retry', async () => {
    const { memory, storage, original, durable } = await coldHistory();
    try {
      const imported = await memory.importExternalMemory({ text: 'Imported fact',
        extractor: async () => ({ candidates: [{ title: 'Import', summary: 'Imported fact' }] }),
        decider: async () => ({ action: 'ADD', confidence: 1 }) });
      const before = await durable();
      const cold = memory.listBlocks()[0]!;
      expect(isDeferred(cold, 'l3Condensed')).toBe(true);
      vi.spyOn(storage, 'saveChanges').mockImplementationOnce(async () => {
        memory.hydrateBlock(cold.id);
        expect(memory.evictColdPayloads()).toEqual({ blocks: 0, contents: 0, toolCalls: 0 });
        throw new Error('undo save failed');
      });
      await expect(memory.undoExternalMemoryImport(imported.sourceBlockId)).rejects.toThrow('undo save failed');
      expect(await durable()).toEqual(before);
      expect(isDeferred(memory.listBlocks()[0]!, 'l3Condensed')).toBe(true);
      const loadBlocks = vi.spyOn(storage, 'loadBlockPayloads');
      await memory.undoExternalMemoryImport(imported.sourceBlockId);
      expect(loadBlocks).not.toHaveBeenCalled();
      expect((await durable()).blocks).toEqual(original.blocks);
    } finally { await memory.close(); }
  });

  it('keeps cold baselines aligned across adjacent block and settings writes', async () => {
    const { memory, storage, original, durable } = await coldHistory();
    try {
      const [first, second] = memory.listBlocks();
      const loadBlocks = vi.spyOn(storage, 'loadBlockPayloads');
      const loadContents = vi.spyOn(storage, 'loadMessageContents');
      second!.l0Title = 'updated title';
      await memory.setBlockDecayLambda(0.55);
      expect(loadBlocks.mock.calls.map(([, ids]) => ids)).toEqual([[second!.id]]);
      expect(loadContents).not.toHaveBeenCalled();
      expect(isDeferred(first!, 'l4Readable')).toBe(true);
      const saved = await durable();
      expect(saved.blockDecayLambda).toBe(0.55);
      expect(saved.blocks).toEqual([original.blocks[0], { ...original.blocks[1], l0Title: 'updated title' }]);
    } finally { await memory.close(); }
  });

  it('fences competing edits and reloads the winning cold payloads', async () => {
    const { memory, options, original, durable } = await coldHistory();
    const peer = await StrataGate.open(options);
    try {
      const writers = [memory, peer];
      const stale = writers.map(writer => writer.listBlocks()[1]!);
      const writes = writers.map((writer, i) => {
        const block = writer.listBlocks()[0]!;
        block.l3Condensed = `edit ${i}`;
        block.l5Raw[1]!.content = `reply ${i}`;
        writer.evictColdPayloads();
        return writer.setBlockDecayLambda(0.51 + i);
      });
      const outcomes = await Promise.allSettled(writes);
      expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const winner = outcomes.findIndex(result => result.status === 'fulfilled');
      const loser = writers[1 - winner]!;
      const expected = structuredClone(original.blocks);
      expected[0]!.l3Condensed = `edit ${winner}`;
      expected[0]!.l5Raw[1]!.content = `reply ${winner}`;
      expect((await durable()).blocks).toEqual(expected);
      expect(await loser.reloadFromStorage()).toBe(true);
      expect(() => stale[1 - winner]!.l4Readable).toThrow('Stale deferred block reference');
      expect(loser.exportSnapshot().blocks).toEqual(expected);
      await loser.setBlockDecayLambda(0.75);
      expect((await durable()).blocks).toEqual(expected);
    } finally { await peer.close(); await memory.close(); }
  });

  it('preserves edits made while a SQLite save is awaiting acknowledgement', async () => {
    const { memory, storage, durable, original } = await coldHistory();
    try {
      const block = memory.listBlocks()[0]!;
      const save = storage.saveChanges.bind(storage);
      vi.spyOn(storage, 'saveChanges').mockImplementationOnce(async (...args) => {
        const revision = await save(...args);
        block.l3Condensed = 'late edit';
        block.l5Raw[1]!.content = 'late reply';
        block.l5Raw[1]!.toolCalls = [{ name: 'late', result: 'pending' }];
        return revision;
      });
      await memory.setBlockDecayLambda(0.51);
      expect((await durable()).blocks).toEqual(original.blocks);
      expect(block.l3Condensed).toBe('late edit');
      expect(block.l5Raw[1]!.content).toBe('late reply');
      await memory.setBlockDecayLambda(0.52);
      const expected = structuredClone(original.blocks);
      expected[0]!.l3Condensed = 'late edit';
      Object.assign(expected[0]!.l5Raw[1]!, { content: 'late reply', toolCalls: [{ name: 'late', result: 'pending' }] });
      expect((await durable()).blocks).toEqual(expected);
    } finally { await memory.close(); }
  });

  it('rehydrates and edits cold rows with exact timestamps, tools and NUL payloads', async () => {
    const { memory, original, durable } = await coldHistory();
    try {
      const block = memory.listBlocks()[0]!;
      const expected = original.blocks[0]!;
      block.l3Condensed = expected.l3Condensed = '\0摘要';
      block.l4Readable = expected.l4Readable = '前\0后';
      await memory.setBlockDecayLambda(0.51);
      expect(isDeferred(block, 'l4Readable')).toBe(true);
      expect(memory.hydrateBlock(block.id)).toEqual(expected);
      expect(isDeferred(block.l5Raw[1]!, 'content')).toBe(false);
      expect(isDeferred(block.l5Raw[1]!, 'toolCalls')).toBe(false);
      memory.evictColdPayloads();
      const edit = { content: '\0new reply', createdAt: '2026-12-08T12:34:56.789+08:00', toolCalls: [{ name: 'edit', result: 'saved' }] };
      Object.assign(block.l5Raw[1]!, edit);
      Object.assign(expected.l5Raw[1]!, edit);
      block.l0Title = expected.l0Title = 'edited title';
      memory.evictColdPayloads();
      await memory.setBlockDecayLambda(0.52);
      expect((await durable()).blocks).toEqual(original.blocks);
      expect(memory.exportSnapshot().blocks).toEqual(original.blocks);
    } finally { await memory.close(); }
  });

  it('reclaims after export and keeps repeated snapshots detached across saves', async () => {
    const { memory, storage, original, durable } = await coldHistory();
    try {
      vi.spyOn(storage, 'loadMessageContents').mockReturnValueOnce(new Map());
      expect(() => memory.exportSnapshot()).toThrow('Missing deferred message content');
      expect(memory.listBlocks().every(block => isDeferred(block, 'l3Condensed'))).toBe(true);
      const exported = memory.exportSnapshot();
      expect(withoutRetiredTopics(exported)).toEqual(withoutRetiredTopics(original));
      for (const block of memory.listBlocks()) {
        expect(isDeferred(block, 'l4Readable')).toBe(true);
        expect(block.l5Raw.every(message => isDeferred(message, 'content'))).toBe(true);
        expect(isDeferred(block.l5Raw[1]!, 'toolCalls')).toBe(true);
      }
      exported.blocks[0]!.l3Condensed = '';
      exported.blocks[0]!.l5Raw[1]!.toolCalls!.length = 0;
      expect(withoutRetiredTopics(memory.exportSnapshot())).toEqual(withoutRetiredTopics(original));
      await memory.setBlockDecayLambda(0.51);
      const saved = await durable();
      expect(saved.blocks).toEqual(original.blocks);
      expect(withoutRetiredTopics(memory.exportSnapshot())).toEqual(withoutRetiredTopics(saved));
    } finally { await memory.close(); }
  });

  it('hydrates cold rows for adapters that implement saveChanges with a full snapshot write', async () => {
    const { memory, storage, options, original, durable } = await coldHistory();
    try {
      const adapter = {
        load: storage.load.bind(storage), save: storage.save.bind(storage),
        loadBlockPayloads: storage.loadBlockPayloads.bind(storage),
        loadMessageToolCalls: storage.loadMessageToolCalls.bind(storage),
        loadMessageContents: storage.loadMessageContents.bind(storage),
        saveChanges: (...[namespace, , snapshot, revision]: Parameters<SqliteStorage['saveChanges']>) =>
          storage.save(namespace, snapshot, revision),
      };
      const writer = await StrataGate.openWithStorage({ ...options, storage: adapter });
      try {
        expect(isDeferred(writer.listBlocks()[0]!, 'l4Readable')).toBe(true);
        await writer.setBlockDecayLambda(0.51);
        expect((await durable()).blocks).toEqual(original.blocks);
      } finally { await writer.close(); }
    } finally { await memory.close(); }
  });

  it('settleStaleFailedJobs dismisses stale failed jobs without hydrating deferred block or message payloads', async () => {
    const database = await databasePath();
    const namespace = 'lazy-settle-stale-jobs';
    const bigResult = 'y'.repeat(2_000);

    const writer = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer, graphEnabled: true });
    for (let i = 0; i < 6; i += 1) {
      await writer.appendTurn({
        threadId: 'thread-stale',
        user: `Stale job test message ${i}`,
        assistant: `Reply ${i}`,
        assistantToolCalls: [{ name: 'inspect', arguments: { i }, result: bigResult }],
      });
    }
    const readyBlockId = writer.listBlocks()[0]!.id;
    const snap = writer.exportSnapshot();
    const now = '2026-04-01T10:00:00+08:00';
    // Inject a stale failed summaryJob for an already-ready block and a stale failed graphProjectionJob for a missing event
    snap.summaryJobs = [
      ...snap.summaryJobs.filter((job) => job.blockId !== readyBlockId),
      {
        blockId: readyBlockId,
        status: 'failed' as const,
        attempts: 3,
        lastError: 'old transient error',
        nextRetryAt: null,
        updatedAt: now,
      },
    ];
    snap.graphProjectionJobs = [
      ...snap.graphProjectionJobs,
      {
        id: 'graph-job-stale-missing-event',
        sourceEventIds: ['evt-does-not-exist'],
        projectorVersion: 1,
        status: 'failed',
        attempts: 3,
        priority: 0,
        nodeIds: [],
        edgeIds: [],
        reason: null,
        lastError: 'missing event',
        nextRetryAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    await writer.close();

    const seedStorage = new SqliteStorage({ filename: database });
    try {
      const loaded = await seedStorage.load(namespace);
      await seedStorage.save(namespace, snap, loaded!.revision);
    } finally {
      await seedStorage.close();
    }

    const reader = await StrataGate.open({ database, namespace, blockTurnSize: 1, summarizer, graphEnabled: true });
    try {
      // Confirm all 6 blocks start with deferred L3/L4, toolCalls, and message contents
      expect(reader.listBlocks()).toHaveLength(6);
      expect(reader.listBlocks().every((b) => isDeferred(b, 'l3Condensed') && isDeferred(b, 'l4Readable'))).toBe(true);
      expect(reader.listBlocks().every((b) => b.l5Raw.some((m) => isDeferred(m, 'toolCalls')))).toBe(true);
      expect(reader.listBlocks().every((b) => b.l5Raw.every((m) => isDeferred(m, 'content')))).toBe(true);

      // Keep one block hot and the others cold to detect LRU churn as well.
      reader.hydrateBlock(readyBlockId);
      const payloadState = () => reader.listBlocks().map(block => ({
        block: isDeferred(block, 'l3Condensed') && isDeferred(block, 'l4Readable'),
        tools: block.l5Raw.map(message => isDeferred(message, 'toolCalls')),
        contents: block.l5Raw.map(message => isDeferred(message, 'content')),
      }));
      const before = payloadState();

      const loadBlocks = vi.spyOn(SqliteStorage.prototype, 'loadBlockPayloads');
      const loadTools = vi.spyOn(SqliteStorage.prototype, 'loadMessageToolCalls');
      const loadContents = vi.spyOn(SqliteStorage.prototype, 'loadMessageContents');

      // First call dismisses both stale failed jobs
      const settled = await reader.settleStaleFailedJobs();
      expect(settled).toBe(2);

      // Neither classification nor dismissal may load cold data or evict the hot block.
      expect(payloadState()).toEqual(before);
      expect(await reader.settleStaleFailedJobs()).toBe(0);
      expect(loadBlocks).not.toHaveBeenCalled();
      expect(loadTools).not.toHaveBeenCalled();
      expect(loadContents).not.toHaveBeenCalled();
      expect(payloadState()).toEqual(before);

      // Verify dismissal persisted cleanly
      const summaryJob = reader.listSummaryJobs().find((j) => j.blockId === readyBlockId);
      expect(summaryJob?.dismissedAt).toBeTruthy();
    } finally {
      await reader.close();
    }
  });
});
