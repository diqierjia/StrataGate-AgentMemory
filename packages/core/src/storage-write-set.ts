import { isDeepStrictEqual } from 'node:util';
import type { MemoryBlock, RawMessage } from './types.js';
import type { RawMessageIndexDelta, StrataGateSnapshot } from './storage.js';

/** Business-unit change set. SQLite still owns transactions and rollback. */
export const RECORD_COLLECTIONS = ['blocks', 'summaryJobs', 'events', 'agentEvents', 'elements',
  'extractionJobs', 'elementProjectionJobs', 'usageReceipts', 'ingestionReceipts',
  'externalMemoryImportJobs', 'successfulModelResponses', 'experiences'] as const;
export type RecordCollection = typeof RECORD_COLLECTIONS[number];
export const recordId = (record: { id?: string; blockId?: string }): string => record.id ?? record.blockId!;

/** Tool payloads are immutable owned values; freezing happens once per payload.
 * Message scalars remain editable for legacy integrations, and are compared
 * independently of the potentially large tool graph.
 */
const ownedToolRoots = new WeakSet<object>();
function freezeToolValue(value: unknown, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value) || seen.has(value)) return;
  seen.add(value);
  if (ArrayBuffer.isView(value)) return;
  for (const child of Object.values(value)) freezeToolValue(child, seen);
  Object.freeze(value);
}
function isDeferredProperty(target: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(target, key)?.get !== undefined;
}

export function copyBlockWithoutRaw(block: MemoryBlock): Omit<MemoryBlock, 'l5Raw'> & { l5Raw: RawMessage[] } {
  if (!isDeferredProperty(block, 'l3Condensed') && !isDeferredProperty(block, 'l4Readable')) {
    const { l5Raw: _raw, ...rest } = block;
    return { ...rest, l5Raw: [] };
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(block)) {
    if (key === 'l5Raw') continue;
    if ((key === 'l3Condensed' || key === 'l4Readable') && isDeferredProperty(block, key)) {
      copy[key] = '';
    } else {
      copy[key] = (block as unknown as Record<string, unknown>)[key];
    }
  }
  copy.l5Raw = [];
  return copy as unknown as Omit<MemoryBlock, 'l5Raw'> & { l5Raw: RawMessage[] };
}

export function captureRawMessage(message: RawMessage): RawMessage {
  const deferredTools = isDeferredProperty(message, 'toolCalls');
  const deferredContent = isDeferredProperty(message, 'content');
  if (deferredTools || deferredContent) {
    const toolCalls = deferredTools ? undefined : message.toolCalls;
    if (toolCalls && !ownedToolRoots.has(toolCalls)) {
      message.toolCalls = JSON.parse(JSON.stringify(toolCalls)) as NonNullable<RawMessage['toolCalls']>;
      freezeToolValue(message.toolCalls);
      ownedToolRoots.add(message.toolCalls);
    }
    return {
      id: message.id,
      role: message.role,
      content: deferredContent ? '' : message.content,
      createdAt: message.createdAt,
      ...(message.threadId !== undefined ? { threadId: message.threadId } : {}),
      ...(!deferredTools && message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    };
  }
  if (message.toolCalls && !ownedToolRoots.has(message.toolCalls)) {
    // Use the exact JSON representation stored by SQLite (including Date and
    // typed-array inputs). Never freeze or retain the caller's object graph.
    message.toolCalls = JSON.parse(JSON.stringify(message.toolCalls)) as NonNullable<RawMessage['toolCalls']>;
    freezeToolValue(message.toolCalls);
    ownedToolRoots.add(message.toolCalls);
  }
  return { ...message };
}

/** Copy message scalars and containers for undo, without cloning historical tool payloads.
 * When `reuseTopics` is true and `state.memoryTopicState` is already an owned
 * immutable baseline, keep its reference instead of deep-cloning megabytes of
 * unchanged topic state on every mutation.
 * Public export/import continues to use detached, fully cloned snapshots.
 */
export function captureMutationState(state: StrataGateSnapshot, reuseTopics = false): StrataGateSnapshot {
  const { memoryTopicState, ...rest } = state;
  const copy: StrataGateSnapshot = structuredClone({
    ...rest,
    openTail: [],
    blocks: state.blocks.map(copyBlockWithoutRaw),
    ...(reuseTopics ? {} : memoryTopicState !== undefined ? { memoryTopicState } : {}),
  });
  if (reuseTopics && memoryTopicState !== undefined) copy.memoryTopicState = memoryTopicState;
  copy.openTail = state.openTail.map(captureRawMessage);
  copy.blocks.forEach((block, index) => { block.l5Raw = state.blocks[index]!.l5Raw.map(captureRawMessage); });
  return copy;
}

function metadata(record: unknown, collection: RecordCollection): unknown {
  if (collection !== 'blocks') return record;
  const block = record as MemoryBlock;
  if (!isDeferredProperty(block, 'l3Condensed') && !isDeferredProperty(block, 'l4Readable')) {
    const { l5Raw: _raw, ...rest } = block;
    return rest;
  }
  const { l5Raw: _raw, ...rest } = copyBlockWithoutRaw(block);
  return rest;
}

export interface MessageWrite { message: RawMessage; blockId: string | null; position: number }
export interface SnapshotWriteSet {
  changed: Map<RecordCollection, Set<string>>;
  removed: Map<RecordCollection, Set<string>>;
  messages: MessageWrite[];
  deletedMessages: Set<string>;
  graph: boolean;
  topics: boolean;
}
function messageLocations(state: StrataGateSnapshot): Map<string, MessageWrite> {
  const rows = new Map<string, MessageWrite>();
  const add = (messages: readonly RawMessage[], blockId: string | null): void => {
    messages.forEach((message, position) => rows.set(message.id, { message, blockId, position }));
  };
  add(state.openTail, null);
  for (const block of state.blocks) add(block.l5Raw, block.id);
  return rows;
}

export function snapshotWriteSet(before: StrataGateSnapshot, after: StrataGateSnapshot, rawDelta?: RawMessageIndexDelta): SnapshotWriteSet {
  const changed = new Map<RecordCollection, Set<string>>();
  const removed = new Map<RecordCollection, Set<string>>();
  for (const collection of RECORD_COLLECTIONS) {
    const previous = new Map((before[collection] ?? []).map((record, position) => [recordId(record), { record, position }]));
    const ids = new Set<string>();
    (after[collection] ?? []).forEach((record, position) => {
      const id = recordId(record);
      const old = previous.get(id);
      if (!old || old.position !== position || (old.record !== record && !isDeepStrictEqual(metadata(old.record, collection), metadata(record, collection)))) ids.add(id);
      previous.delete(id);
    });
    changed.set(collection, ids);
    removed.set(collection, new Set(previous.keys()));
  }
  const previous = messageLocations(before);
  const forced = new Set(rawDelta?.upsert.map(message => message.id));
  const messages: MessageWrite[] = [];
  for (const [id, row] of messageLocations(after)) {
    const old = previous.get(id);
    if (!old || forced.has(id) || old.blockId !== row.blockId || old.position !== row.position
      || (!isDeferredProperty(row.message, 'content') && !isDeferredProperty(old.message, 'content') && old.message.content !== row.message.content)
      || old.message.role !== row.message.role
      || old.message.createdAt !== row.message.createdAt || old.message.threadId !== row.message.threadId
      || (!isDeferredProperty(row.message, 'toolCalls') && !isDeferredProperty(old.message, 'toolCalls')
        && old.message.toolCalls !== row.message.toolCalls && !isDeepStrictEqual(old.message.toolCalls, row.message.toolCalls))) messages.push(row);
    previous.delete(id);
  }
  return { changed, removed, messages, deletedMessages: new Set([...previous.keys(), ...(rawDelta?.deleteIds ?? [])]),
    graph: !(before.graphNodes === after.graphNodes && before.graphEdges === after.graphEdges && before.graphProjectionJobs === after.graphProjectionJobs)
      && !isDeepStrictEqual([before.graphNodes, before.graphEdges, before.graphProjectionJobs], [after.graphNodes, after.graphEdges, after.graphProjectionJobs]),
    topics: before.memoryTopicState !== after.memoryTopicState && !isDeepStrictEqual(before.memoryTopicState, after.memoryTopicState) };
}

function rawMessageEqual(before: RawMessage, after: RawMessage): boolean {
  if (before === after) return true;
  if (before.id !== after.id || before.role !== after.role || before.createdAt !== after.createdAt || before.threadId !== after.threadId) return false;
  if (!isDeferredProperty(after, 'content') && !isDeferredProperty(before, 'content') && before.content !== after.content) return false;
  if (!isDeferredProperty(after, 'toolCalls') && !isDeferredProperty(before, 'toolCalls')
    && before.toolCalls !== after.toolCalls && !isDeepStrictEqual(before.toolCalls, after.toolCalls)) return false;
  return true;
}

function blockMetadataEqual(before: MemoryBlock, after: MemoryBlock): boolean {
  if (before === after) return true;
  if (before.id !== after.id || before.threadId !== after.threadId || before.sequence !== after.sequence
    || before.startTurn !== after.startTurn || before.endTurn !== after.endTurn
    || before.createdAt !== after.createdAt || before.processingStatus !== after.processingStatus
    || before.shouldExtract !== after.shouldExtract || before.l0Title !== after.l0Title
    || before.l1Summary !== after.l1Summary || before.pointerCurrentLevel !== after.pointerCurrentLevel
    || before.surfaceCurrentLevel !== after.surfaceCurrentLevel || before.pointerAnchorLevel !== after.pointerAnchorLevel
    || before.pointerAnchorBlockPosition !== after.pointerAnchorBlockPosition
    || before.lastLiftedAt !== after.lastLiftedAt || before.lastLiftedBy !== after.lastLiftedBy) return false;
  if (!isDeferredProperty(after, 'l3Condensed') && !isDeferredProperty(before, 'l3Condensed') && before.l3Condensed !== after.l3Condensed) return false;
  if (!isDeferredProperty(after, 'l4Readable') && !isDeferredProperty(before, 'l4Readable') && before.l4Readable !== after.l4Readable) return false;
  if (before.l0Tags !== after.l0Tags && !isDeepStrictEqual(before.l0Tags, after.l0Tags)) return false;
  if (before.l2Keypoints !== after.l2Keypoints && !isDeepStrictEqual(before.l2Keypoints, after.l2Keypoints)) return false;
  return true;
}

/** Zero-allocation fast-path check for whether any persisted record mutated since `before`. */
export function hasRecordChanges(before: StrataGateSnapshot, after: StrataGateSnapshot): boolean {
  if (before.openTail.length !== after.openTail.length) return true;
  for (let i = 0; i < before.openTail.length; i++) {
    if (!rawMessageEqual(before.openTail[i]!, after.openTail[i]!)) return true;
  }
  if (before.blocks.length !== after.blocks.length) return true;
  for (let i = 0; i < before.blocks.length; i++) {
    const prevBlock = before.blocks[i]!;
    const nextBlock = after.blocks[i]!;
    if (!blockMetadataEqual(prevBlock, nextBlock)) return true;
    if (prevBlock.l5Raw.length !== nextBlock.l5Raw.length) return true;
    for (let j = 0; j < prevBlock.l5Raw.length; j++) {
      if (!rawMessageEqual(prevBlock.l5Raw[j]!, nextBlock.l5Raw[j]!)) return true;
    }
  }
  for (const collection of RECORD_COLLECTIONS) {
    if (collection === 'blocks') continue;
    const prev = before[collection] ?? [];
    const next = after[collection] ?? [];
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i]!;
      const b = next[i]!;
      if (a === b) continue;
      if (recordId(a) !== recordId(b) || !isDeepStrictEqual(a, b)) return true;
    }
  }
  if (!(before.graphNodes === after.graphNodes && before.graphEdges === after.graphEdges && before.graphProjectionJobs === after.graphProjectionJobs)
    && !isDeepStrictEqual([before.graphNodes, before.graphEdges, before.graphProjectionJobs], [after.graphNodes, after.graphEdges, after.graphProjectionJobs])) {
    return true;
  }
  return false;
}
