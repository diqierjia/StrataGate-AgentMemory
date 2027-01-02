import { BLOCK_DECAY_LAMBDA } from './blocks.js';
import { normalizeEventMetadata, normalizeEventTemporal, normalizeStandardEventType } from './events.js';
import { DEFAULT_EVENT_DECAY_LAMBDA } from './weights.js';
import type { ElementCard, EventCard, ExtractionCheckpoint, ExternalMemoryImportJob, GraphEdge, GraphNode, MemoryBlock, RawMessage, ToolTrace } from './types.js';
import type { MemoryTopicState, StoredMemoryTopic } from './topics.js';
export type { StoredMemoryTopic } from './topics.js';

export const STRATAGATE_STORAGE_SCHEMA_VERSION = 16;
export const KNOWLEDGE_GRAPH_PROJECTOR_VERSION = 1;
export const DERIVATION_MAX_ATTEMPTS = 3;
export const MAX_EXTRACTION_PAUSE_WAVES = 8;
export const DERIVATION_LEASE_MS = 5 * 60_000;

/**
 * Thread-id prefixes of synthetic provenance blocks whose turns are not real
 * conversation turns (external memory imports, agent-recorded facts). Events
 * citing these blocks fall back to the current turn for their lifecycle clock.
 */
export const SYNTHETIC_SOURCE_THREAD_PREFIXES = ['external-import:', 'agent-memory:'] as const;

export function isSyntheticSourceThreadId(threadId: string | undefined | null): boolean {
  return !!threadId && SYNTHETIC_SOURCE_THREAD_PREFIXES.some((prefix) => threadId.startsWith(prefix));
}

export type ExtractionJobStatus = 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed';

export interface ExtractionJob {
  dismissedAt?: string | undefined;
  blockId: string;
  status: ExtractionJobStatus;
  attempts: number;
  lastError: string | null;
  nextRetryAt: string | null;
  updatedAt: string;
  leaseUntil?: string | null;
  checkpoint?: ExtractionCheckpoint;
}

export type BlockSummaryJobStatus = 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed';

export interface BlockSummaryJob {
  dismissedAt?: string | undefined;
  blockId: string;
  status: BlockSummaryJobStatus;
  attempts: number;
  lastError: string | null;
  nextRetryAt: string | null;
  updatedAt: string;
  leaseUntil?: string | null;
}

export type SuccessfulModelResponseKind = 'summarizer' | 'extractor' | 'projector' | 'graphProjector' | 'topicProjector' | 'externalMemoryExtractor' | 'externalMemoryDecider' | 'profileMaintenance' | 'dreamingStep' | 'dailyLetter' | 'eventDuplicateDecider';

export interface SuccessfulModelResponse {
  id: string;
  kind: SuccessfulModelResponseKind;
  response: string;
  createdAt: string;
}

export type ElementProjectionJobStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface ElementProjectionJob {
  id: string;
  sourceEventIds: string[];
  status: ElementProjectionJobStatus;
  attempts: number;
  elementIds: string[];
  reason: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type GraphProjectionJobStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface GraphProjectionJob {
  dismissedAt?: string | undefined;
  id: string;
  sourceEventIds: string[];
  projectorVersion: number;
  status: GraphProjectionJobStatus;
  attempts: number;
  priority: number;
  nodeIds: string[];
  edgeIds: string[];
  reason: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  /** Issue #113 recovery applied (or job created by the fixed projector). */
  nameProvenanceRecoveryVersion?: 1;
  createdAt: string;
  updatedAt: string;
  leaseUntil?: string | null;
  /** Epoch captured at claim time; used to reject late model results. */
  claimEpoch?: number;
  /** Unique lease/attempt fence; prevents a late result from an earlier claim
   * of the same job id from completing a later retry in the same epoch. */
  claimToken?: string;
  /** Epoch in which this job was created while Graph processing was enabled.
   * Missing means a legacy job that must be explicitly approved before reuse. */
  createdEpoch?: number;
}

/** Shared by scheduling and claiming: current incremental work or explicitly
 * approved history, always restricted to exposable Event sources. */
export function graphProjectionSourceIds(job: GraphProjectionJob, events: ReadonlyMap<string, EventCard>,
  epoch: number, approved: ReadonlySet<string>): string[] {
  return job.sourceEventIds.filter((id) => {
    const event = events.get(id);
    return (event?.status === 'active' || event?.status === 'superseded')
      && (job.createdEpoch === epoch || approved.has(id));
  });
}

/** The one-time legacy recovery rule shared by writer-open and its derived index. */
export function graphProjectionNeedsRecovery(job: GraphProjectionJob, events: readonly EventCard[]): boolean {
  const signature = /^StrataGate model did not produce a valid stratagate_project_knowledge_graph call after 2 attempts: StrataGate stratagate_project_knowledge_graph arguments were invalid: "nodes\[\d+\]\.metadataProvenance\.name\[\d+\]" must be a string(?:; "nodes\[\d+\]\.metadataProvenance\.name\[\d+\]" must be a string)*$/;
  return job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION
    && job.nameProvenanceRecoveryVersion === undefined && job.status === 'failed'
    && !(job.attempts < DERIVATION_MAX_ATTEMPTS && job.nextRetryAt !== null)
    && signature.test((job.lastError ?? '').split('\n')[0]!.trim())
    && job.sourceEventIds.length > 0
    && job.sourceEventIds.every((id) => events.some((event) => event.id === id
      && (event.status === 'active' || event.status === 'superseded')));
}

export interface UsageReceipt {
  id: string;
  eventIds: string[];
  elementIds: string[];
  audit?: UsageAudit;
  createdAt: string;
}

export interface UsageAudit {
  sessionId?: string;
  turn?: number;
  source?: 'inline-cite';
  batchId?: string;
  evidenceRefs?: string[];
  citations?: MemoryCitation[];
  verdict?: 'sufficient' | 'partial' | 'wrong';
  fit?: string;
  missing?: string;
  nextStrategy?: string;
}

export interface MemoryCitation {
  kind: 'event' | 'graph' | 'block';
  id: string;
  title: string;
  evidenceRef: string;
  batchId: string;
  detailKind: 'eventId' | 'nodeId' | 'elementId' | 'blockId';
  namespace?: string;
  workspace?: string;
  level?: number;
  expanded?: boolean;
}

export interface IngestionReceipt {
  id: string;
  createdAt: string;
}

export interface StrataGateSnapshot {
  schemaVersion: typeof STRATAGATE_STORAGE_SCHEMA_VERSION;
  currentTurn: number;
  blockTurnSize: number;
  blockDecayLambda: number;
  eventDecayLambda?: number;
  /** Durable per-namespace Graph policy. Absent in pre-toggle snapshots. */
  graphEnabled?: boolean;
  graphEpoch?: number;
  /** Finite SDK approval, persisted across reopen; host policies can override it. */
  graphBackfillEventIds?: string[];
  openTail: RawMessage[];
  blocks: MemoryBlock[];
  summaryJobs: BlockSummaryJob[];
  events: EventCard[];
  agentEvents: EventCard[];
  graphNodes: GraphNode[];
  graphEdges: GraphEdge[];
  graphProjectionJobs: GraphProjectionJob[];
  elements: ElementCard[];
  extractionJobs: ExtractionJob[];
  elementProjectionJobs: ElementProjectionJob[];
  usageReceipts: UsageReceipt[];
  ingestionReceipts: IngestionReceipt[];
  externalMemoryImportJobs: ExternalMemoryImportJob[];
  experiences?: import('./types.js').Experience[];
  successfulModelResponses?: SuccessfulModelResponse[];
  /** Optional rebuildable projection; schema-12 snapshots without it stay valid. */
  memoryTopicState?: MemoryTopicState;
}

export interface LoadedBlockPayloads {
  l3Condensed: string;
  l4Readable: string;
}

export interface LoadedGraphState {
  graphNodes: GraphNode[];
  graphEdges: GraphEdge[];
  graphProjectionJobs: GraphProjectionJob[];
  elements: ElementCard[];
  elementProjectionJobs: ElementProjectionJob[];
}

export interface LoadedStrataGateState {
  /** True when Graph/Elements rows were omitted by loadLazy while graphEnabled is false. */
  deferredGraph?: boolean;
  snapshot: StrataGateSnapshot;
  revision: number;
  /** True when the adapter returned a freshly constructed, unshared snapshot graph. */
  owned?: boolean;
  /** Sealed ready block IDs whose l3Condensed/l4Readable were omitted by loadLazy. */
  deferredBlockPayloadIds?: string[];
  /** Message IDs in sealed ready blocks whose toolCalls were omitted by loadLazy. */
  deferredToolCallMessageIds?: string[];
  /** Message IDs in sealed ready blocks whose content was omitted by loadLazy. */
  deferredContentMessageIds?: string[];
}

/** Read projection, deliberately not a persistable/exportable snapshot. */
export type AdminReadModel = Omit<StrataGateSnapshot, 'schemaVersion'> & { storedSchemaVersion?: number };
export interface AdminBlockPage {
  model: AdminReadModel;
  revision: number;
  threadId: string | null;
  blockIds: string[];
  total: number;
}
export interface AdminReadEntry { namespace: string; revision: number; snapshot: AdminReadModel }

export interface RawMessageIndexDelta {
  upsert: Array<Pick<RawMessage, 'id' | 'content'>>;
  deleteIds: string[];
}

export interface DerivationLeaseGuard {
  kind: 'summary' | 'extraction' | 'graph' | 'topic';
  id: string;
  attempts: number;
  leaseUntil: string | null;
}

/** Host-owned durable policy. Epoch changes revoke in-flight Graph writes. */
export interface GraphRuntimePolicy {
  enabled: boolean;
  paused: boolean;
  epoch: number;
  /** A finite, explicitly approved historical set; absent means no historical backfill. */
  backfillEventIds?: readonly string[];
}

export interface LoadedDerivationLeases {
  revision: number;
  jobs: Array<DerivationLeaseGuard & { updatedAt: string }>;
}

export interface EventVectorEntry {
  vector: Float32Array;
  norm: number;
  contentHash: string | null;
}

/** Small business transactions; prepared values are published in memory only after COMMIT. */
export type RecordMutation =
  | { kind: 'append'; messages: RawMessage[]; receipt?: IngestionReceipt; updatedAt: string }
  | { kind: 'block-pointers'; blocks: Array<Pick<MemoryBlock, 'id'> & Partial<Pick<MemoryBlock,
      'surfaceCurrentLevel' | 'pointerCurrentLevel' | 'pointerAnchorLevel' | 'pointerAnchorBlockPosition' | 'lastLiftedAt' | 'lastLiftedBy'>>>; updatedAt: string }
  | { kind: 'pin-event'; id: string; agent: boolean; pinned: boolean; updatedAt: string }
  | { kind: 'event-retrieved'; eventIds: string[]; agentEventIds: string[]; lastRetrievedAt: string; updatedAt: string }
  | { kind: 'memory-use'; eventIds: string[]; agentEventIds: string[]; elementIds: string[];
      receipt?: UsageReceipt; updatedAt: string }
  | { kind: 'derivation-job'; block?: Pick<MemoryBlock, 'id' | 'shouldExtract' | 'l0Title' | 'l0Tags' | 'l1Summary' | 'l2Keypoints' | 'pointerCurrentLevel' | 'surfaceCurrentLevel' | 'pointerAnchorBlockPosition' | 'lastLiftedBy' | 'processingStatus'>;
      summaryJob?: BlockSummaryJob; extractionJob?: ExtractionJob; leaseGuard?: DerivationLeaseGuard; updatedAt: string }
  | { kind: 'extraction-complete'; block: Pick<MemoryBlock, 'id' | 'shouldExtract' | 'l0Title' | 'l0Tags' | 'l1Summary' | 'l2Keypoints' | 'pointerCurrentLevel' | 'surfaceCurrentLevel' | 'pointerAnchorBlockPosition' | 'lastLiftedBy' | 'processingStatus'>;
      extractionJob: ExtractionJob; events: EventCard[]; elementProjectionJob?: ElementProjectionJob; graphProjectionJobs?: GraphProjectionJob[];
      graphEpoch?: number; leaseGuard?: DerivationLeaseGuard; markIncrementalTopicDue: boolean; updatedAt: string };
export interface RecordMutationResult { revision: number; changed: boolean; suppressedGraphJobs?: boolean }

export interface StorageAdapter {
  listLegacyTopicNamespaces?(): Array<{ namespace: string; topics: StoredMemoryTopic[] }>;
  dropRetiredLegacyTopicTables?(): boolean;
  loadGraphState?(namespace: string): LoadedGraphState;
  listDreamingReports?(namespace: string): import('./dreaming.js').DreamingReport[];
  /** Read-only adapters never initialize or recover writer-owned state. */
  readonly readonly?: boolean;
  /** Load durable state. When options.lazy is true, adapters may omit heavy sealed-ready block payloads (and disabled Graph/Elements state when deferGraph is true) and report deferred flags/IDs for on-demand hydration. */
  load(namespace: string, options?: { lazy?: boolean; deferGraph?: boolean }): Promise<LoadedStrataGateState | null>;
  /** Synchronously hydrate l3Condensed and l4Readable for specific block IDs. */
  loadBlockPayloads?(namespace: string, blockIds: readonly string[]): Map<string, LoadedBlockPayloads>;
  /** Synchronously hydrate toolCalls for specific message IDs. */
  loadMessageToolCalls?(namespace: string, messageIds: readonly string[]): Map<string, ToolTrace[]>;
  /** Synchronously hydrate content for specific message IDs. */
  loadMessageContents?(namespace: string, messageIds: readonly string[]): Map<string, string>;
  /** One-time upgrade marker for deterministic historical Event quote repair. */
  eventQuoteBackfillPending?(namespace: string): boolean;
  markEventQuoteBackfillComplete?(namespace: string): void;
  /** Read running claim metadata at one durable revision, without memory history. */
  loadDerivationLeases?(namespace: string, options?: { omitGraph?: boolean }): Promise<LoadedDerivationLeases | null>;
  save(
    namespace: string,
    snapshot: StrataGateSnapshot,
    expectedRevision: number,
    rawMessageIndexDelta?: RawMessageIndexDelta,
    /** The pre-mutation claims fence transitions against concurrent heartbeats. */
    leaseGuards?: readonly DerivationLeaseGuard[],
    graphEpoch?: number,
  ): Promise<number>;
  /** Optional Unit of Work: persist changed records, retaining the full-save contract for adapters. */
  saveChanges?(
    namespace: string, before: StrataGateSnapshot, snapshot: StrataGateSnapshot,
    expectedRevision: number, rawMessageIndexDelta?: RawMessageIndexDelta,
    leaseGuards?: readonly DerivationLeaseGuard[], graphEpoch?: number,
    topicWakeTimes?: { incremental: number | null; bootstrap: number | null },
  ): Promise<number>;
  /** saveChanges writes only changed rows and can omit unchanged historical payloads from both snapshots. */
  readonly supportsDeferredChanges?: boolean;
  commitRecords?(namespace: string, expectedRevision: number, mutation: RecordMutation): Promise<RecordMutationResult>;
  /** Renew only the still-owned running attempt, without loading memory history. */
  renewDerivationLease?(
    namespace: string, kind: 'summary' | 'extraction' | 'graph' | 'topic', id: string,
    attempts: number, claimedAt: string, now: number,
  ): Promise<string | null>;
  /**
   * Return a bounded set of raw-message ids for lexical candidate recall.
   * Implementations may return null when an index is unavailable; callers
   * must then use their exhaustive in-memory ranking path.
   */
  searchRawMessageIds?(
    namespace: string,
    tokens: readonly string[],
    limit: number,
    threadId?: string,
    includeUnthreaded?: boolean,
  ): string[] | null;
  close?(): Promise<void>;
}

export class StorageConflictError extends Error {
  constructor(
    readonly namespace: string,
    readonly expectedRevision: number,
    readonly actualRevision: number | null,
  ) {
    super(`Storage revision conflict for ${namespace}: expected ${expectedRevision}, found ${actualRevision ?? 'missing'}`);
    this.name = 'StorageConflictError';
  }
}

export function cloneSnapshot(snapshot: StrataGateSnapshot): StrataGateSnapshot {
  return structuredClone(snapshot);
}

type LegacyMemoryBlock = Omit<MemoryBlock, 'pointerAnchorBlockPosition' | 'lastLiftedBy'> & { pointerAnchorTurn: number };
type LegacySnapshotBase = Omit<StrataGateSnapshot, 'schemaVersion' | 'blockDecayLambda' | 'blocks'> & {
  blocks: LegacyMemoryBlock[];
};

interface LegacySnapshotV1 extends Omit<LegacySnapshotBase, 'elements' | 'elementProjectionJobs' | 'usageReceipts' | 'ingestionReceipts'> {
  schemaVersion: 1;
  usageReceipts: Array<Omit<UsageReceipt, 'elementIds'>>;
}

interface LegacySnapshotV2 extends Omit<LegacySnapshotBase, 'ingestionReceipts'> {
  schemaVersion: 2;
}

interface LegacySnapshotV3 extends Omit<LegacySnapshotBase, 'usageReceipts'> {
  schemaVersion: 3;
  usageReceipts: Array<Omit<UsageReceipt, 'audit'>>;
}

interface LegacySnapshotV4 extends LegacySnapshotBase {
  schemaVersion: 4;
}

interface LegacySnapshotV5 extends LegacySnapshotBase {
  schemaVersion: 5;
}

interface LegacySnapshotV6 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'blocks'> {
  schemaVersion: 6;
  blocks: Array<Omit<MemoryBlock, 'lastLiftedBy'>>;
}

interface LegacySnapshotV7 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'graphNodes' | 'graphEdges' | 'graphProjectionJobs'> {
  schemaVersion: 7;
}

interface LegacySnapshotV8 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'summaryJobs' | 'blocks' | 'extractionJobs'> {
  schemaVersion: 8;
  blocks: Array<Omit<MemoryBlock, 'processingStatus'>>;
  extractionJobs: Array<Omit<ExtractionJob, 'nextRetryAt'>>;
}

interface LegacySnapshotV9 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'externalMemoryImportJobs'> {
  schemaVersion: 9;
}

interface LegacySnapshotV10 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'agentEvents'> {
  schemaVersion: 10;
}

interface LegacySnapshotV11 extends Omit<StrataGateSnapshot, 'schemaVersion' | 'agentEvents'> {
  schemaVersion: 11;
}

function readyLegacyBlocks<T extends Omit<MemoryBlock, 'processingStatus'>>(blocks: readonly T[]): MemoryBlock[] {
  return blocks.map((block) => ({ ...structuredClone(block), processingStatus: 'ready' }));
}

function legacyExtractionJobs<T extends Omit<ExtractionJob, 'nextRetryAt'>>(jobs: readonly T[]): ExtractionJob[] {
  return jobs.map((job) => ({ ...structuredClone(job), nextRetryAt: null }));
}

function emptyGraph(): { graphNodes: GraphNode[]; graphEdges: GraphEdge[]; graphProjectionJobs: GraphProjectionJob[] } {
  return { graphNodes: [], graphEdges: [], graphProjectionJobs: [] };
}

function migrateLegacyBlocks(blocks: readonly LegacyMemoryBlock[]): MemoryBlock[] {
  return blocks.map((block) => {
    const { pointerAnchorTurn, ...current } = block;
    const position = blocks.filter((candidate) =>
      candidate.threadId === block.threadId && candidate.endTurn <= pointerAnchorTurn).length;
    return { ...current, processingStatus: 'ready', pointerAnchorBlockPosition: Math.max(1, position), lastLiftedBy: null };
  });
}

/** Normalize and validate the same Block fields used by snapshot loading. */
export function normalizeSnapshotBlock(block: MemoryBlock, summarySkipped: boolean): void {
  if (block.processingStatus !== 'pending' && block.processingStatus !== 'ready') {
    throw new TypeError('Invalid StrataGate snapshot: Block processingStatus must be pending or ready');
  }
  if (block.processingStatus === 'ready' && !summarySkipped
    && (!block.l0Title || !block.l1Summary || !Array.isArray(block.l0Tags) || !Array.isArray(block.l2Keypoints)
      || typeof block.shouldExtract !== 'boolean')) {
    throw new TypeError('Invalid StrataGate snapshot: ready Block must contain validated L0-L2 layers');
  }
  if (!Number.isSafeInteger(block.pointerAnchorBlockPosition) || block.pointerAnchorBlockPosition < 1) {
    throw new TypeError('Invalid StrataGate snapshot: pointerAnchorBlockPosition must be a positive integer');
  }
  if (block.surfaceCurrentLevel === undefined) block.surfaceCurrentLevel = block.pointerCurrentLevel;
  if (!Number.isSafeInteger(block.surfaceCurrentLevel) || block.surfaceCurrentLevel < 0 || block.surfaceCurrentLevel > 5) {
    throw new TypeError('Invalid StrataGate snapshot: surfaceCurrentLevel must be a Block level');
  }
  if (block.lastLiftedBy !== null && block.lastLiftedBy !== 'user' && block.lastLiftedBy !== 'agent') {
    throw new TypeError('Invalid StrataGate snapshot: lastLiftedBy must be user, agent, or null');
  }
}

/** Normalize one Event with the source Block used by snapshot migration. */
export function normalizeSnapshotEvent(event: EventCard, sourceBlock?: MemoryBlock): void {
  const metadata = normalizeEventMetadata(event);
  delete event.catalogHints;
  delete event.extractorVersion;
  delete event.quotesOrigin;
  Object.assign(event, metadata);
  delete (event as EventCard & { narrative?: string }).narrative;
  delete (event as EventCard & { confidence?: number }).confidence;
  const temporal = normalizeEventTemporal(event.temporal);
  event.temporal = { ...temporal, eventType: normalizeStandardEventType(temporal.eventType) };
  if (event.formedTurn === undefined) {
    const reliableSource = sourceBlock && !isSyntheticSourceThreadId(sourceBlock.threadId)
      && Number.isSafeInteger(sourceBlock.endTurn) && sourceBlock.endTurn >= 0;
    if (reliableSource) event.formedTurn = sourceBlock.endTurn;
  } else if (!Number.isSafeInteger(event.formedTurn) || event.formedTurn < 0) {
    throw new TypeError('Invalid StrataGate snapshot: Event formedTurn must be a non-negative integer');
  }
}

export function normalizeSnapshot(value: unknown, options?: { clone?: boolean }): StrataGateSnapshot {
  if (!value || typeof value !== 'object') throw new TypeError('Invalid StrataGate snapshot: expected an object');
  const schemaVersion = (value as { schemaVersion?: unknown }).schemaVersion;
  let snapshot: StrataGateSnapshot;
  if (schemaVersion === 1) {
    const legacy = value as LegacySnapshotV1;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blockDecayLambda: BLOCK_DECAY_LAMBDA,
      blocks: migrateLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      elements: [],
      elementProjectionJobs: [],
      usageReceipts: Array.isArray(legacy.usageReceipts)
        ? legacy.usageReceipts.map((receipt) => ({ ...receipt, elementIds: [] }))
        : [],
      ingestionReceipts: [],
      ...emptyGraph(),
    };
  } else if (schemaVersion === 2) {
    const legacy = value as LegacySnapshotV2;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blockDecayLambda: BLOCK_DECAY_LAMBDA,
      blocks: migrateLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ingestionReceipts: [],
      ...emptyGraph(),
    };
  } else if (schemaVersion === 3) {
    const legacy = value as LegacySnapshotV3;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blockDecayLambda: BLOCK_DECAY_LAMBDA,
      blocks: migrateLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ...emptyGraph(),
    };
  } else if (schemaVersion === 4) {
    const legacy = value as LegacySnapshotV4;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blockDecayLambda: BLOCK_DECAY_LAMBDA,
      blocks: migrateLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ...emptyGraph(),
    };
  } else if (schemaVersion === 5) {
    const legacy = value as LegacySnapshotV5;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blockDecayLambda: BLOCK_DECAY_LAMBDA,
      blocks: migrateLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ...emptyGraph(),
    };
  } else if (schemaVersion === 6) {
    const legacy = value as LegacySnapshotV6;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blocks: readyLegacyBlocks(legacy.blocks.map((block) => ({ ...structuredClone(block), lastLiftedBy: null }))),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ...emptyGraph(),
    };
  } else if (schemaVersion === 7) {
    const legacy = value as LegacySnapshotV7;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blocks: readyLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      ...emptyGraph(),
    };
  } else if (schemaVersion === 8) {
    const legacy = value as LegacySnapshotV8;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      blocks: readyLegacyBlocks(legacy.blocks),
      summaryJobs: [],
      extractionJobs: legacyExtractionJobs(legacy.extractionJobs),
      externalMemoryImportJobs: [],
    };
  } else if (schemaVersion === 9) {
    const legacy = value as LegacySnapshotV9;
    snapshot = {
      ...structuredClone(legacy),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      externalMemoryImportJobs: [],
    };
  } else if (schemaVersion === 10) {
    snapshot = {
      ...structuredClone(value as LegacySnapshotV10),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      agentEvents: [],
    };
  } else if (schemaVersion === 11) {
    snapshot = {
      ...structuredClone(value as LegacySnapshotV11),
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      agentEvents: [],
    };
  } else if (schemaVersion === 12 || schemaVersion === 13 || schemaVersion === 14 || schemaVersion === 15) {
    snapshot = { ...structuredClone(value as StrataGateSnapshot), schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION };
  } else if (schemaVersion === STRATAGATE_STORAGE_SCHEMA_VERSION) {
    snapshot = options?.clone === false ? (value as StrataGateSnapshot) : (structuredClone(value) as StrataGateSnapshot);
  } else {
    throw new TypeError(`Unsupported StrataGate snapshot schema: ${String(schemaVersion)}`);
  }
  if (!Number.isSafeInteger(snapshot.currentTurn) || (snapshot.currentTurn ?? -1) < 0) {
    throw new TypeError('Invalid StrataGate snapshot: currentTurn must be a non-negative integer');
  }
  if (!Number.isSafeInteger(snapshot.blockTurnSize) || (snapshot.blockTurnSize ?? 0) < 1) {
    throw new TypeError('Invalid StrataGate snapshot: blockTurnSize must be a positive integer');
  }
  if (!Number.isFinite(snapshot.blockDecayLambda) || snapshot.blockDecayLambda < 0) {
    throw new TypeError('Invalid StrataGate snapshot: blockDecayLambda must be a non-negative finite number');
  }
  if (snapshot.eventDecayLambda === undefined) snapshot.eventDecayLambda = DEFAULT_EVENT_DECAY_LAMBDA;
  if (!Number.isFinite(snapshot.eventDecayLambda) || snapshot.eventDecayLambda < 0) {
    throw new TypeError('Invalid StrataGate snapshot: eventDecayLambda must be a non-negative finite number');
  }
  snapshot.graphEnabled = snapshot.graphEnabled === true;
  snapshot.graphEpoch = Number.isSafeInteger(snapshot.graphEpoch) && snapshot.graphEpoch! >= 0 ? snapshot.graphEpoch! : 0;
  if (snapshot.graphBackfillEventIds === undefined) snapshot.graphBackfillEventIds = [];
  if (!Array.isArray(snapshot.graphBackfillEventIds) || !snapshot.graphBackfillEventIds.every(id => typeof id === 'string')) {
    throw new TypeError('Invalid StrataGate snapshot: graphBackfillEventIds must be a string array');
  }
  if (!Array.isArray(snapshot.externalMemoryImportJobs)) snapshot.externalMemoryImportJobs = [];
  for (const key of ['openTail', 'blocks', 'summaryJobs', 'events', 'agentEvents', 'graphNodes', 'graphEdges', 'graphProjectionJobs', 'elements', 'extractionJobs', 'elementProjectionJobs', 'usageReceipts', 'ingestionReceipts', 'externalMemoryImportJobs'] as const) {
    if (!Array.isArray(snapshot[key])) throw new TypeError(`Invalid StrataGate snapshot: ${key} must be an array`);
  }
  if (!Array.isArray(snapshot.experiences)) snapshot.experiences = [];
  if (!Array.isArray(snapshot.successfulModelResponses)) snapshot.successfulModelResponses = [];
  for (const job of snapshot.graphProjectionJobs) {
    // Schema 10 stored Graph jobs as JSON. Treat legacy failures without an
    // explicit retry time as terminal so upgrading cannot restart a cost loop.
    if (job.nextRetryAt === undefined) job.nextRetryAt = null;
  }
  const sourceBlockMap = new Map(snapshot.blocks.map((block) => [block.id, block]));
  for (const event of [...snapshot.events, ...snapshot.agentEvents]) {
    normalizeSnapshotEvent(event, event.sourceBlockId !== undefined ? sourceBlockMap.get(event.sourceBlockId) : undefined);
  }
  const skippedSummaryBlockIds = new Set(
    snapshot.summaryJobs.filter((job) => job.status === 'skipped').map((job) => job.blockId),
  );
  for (const block of snapshot.blocks) {
    normalizeSnapshotBlock(block, skippedSummaryBlockIds.has(block.id));
  }
  if (snapshot.successfulModelResponses.length > 5) {
    snapshot.successfulModelResponses = snapshot.successfulModelResponses.slice(-5);
  }
  if (schemaVersion !== STRATAGATE_STORAGE_SCHEMA_VERSION) {
    // Legacy ready anchors used a ready-only clock. Preserve its elapsed age
    // at cutover instead of guessing which pending blocks existed at anchoring.
    // Pending anchors already use sealed positions and must not be shifted.
    const pendingCounts = new Map<string | undefined, number>();
    for (const block of snapshot.blocks) {
      if (block.processingStatus === 'pending') {
        pendingCounts.set(block.threadId, (pendingCounts.get(block.threadId) ?? 0) + 1);
      }
    }
    for (const block of snapshot.blocks) {
      if (block.processingStatus === 'ready') {
        block.pointerAnchorBlockPosition += pendingCounts.get(block.threadId) ?? 0;
        if (!Number.isSafeInteger(block.pointerAnchorBlockPosition)) {
          throw new TypeError('Invalid StrataGate snapshot: migrated Block anchor exceeds safe integer range');
        }
      }
    }
  }
  return snapshot;
}

export function assertValidSnapshot(value: unknown): asserts value is StrataGateSnapshot {
  normalizeSnapshot(value);
}
