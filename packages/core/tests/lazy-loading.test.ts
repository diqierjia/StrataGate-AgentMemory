import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrataGate, renderBlock } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';
import type { BlockSummarizer, ToolTrace } from '../src/types.js';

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
      expect(exported).toEqual(expectedFull);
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
});
