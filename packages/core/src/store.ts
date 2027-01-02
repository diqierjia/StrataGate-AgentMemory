function replaceArray<T>(target: T[], items: readonly T[]): void {
  target.length = 0;
  for (const item of items) target.push(item);
}

import { isTerminalModelError } from './model-error.js';
const TERMINAL_ELEMENT_REASON = 'Automatic retry stopped because the model reported a terminal error.';
import { createHash, randomUUID } from 'node:crypto';
import {
  BLOCK_DECAY_LAMBDA,
  DEFAULT_BLOCK_TURN_SIZE,
  blockLevelLabel,
  buildBlockTimeline,
  deterministicBlockLayers,
  formatRawTranscript,
  getBlockDecayView,
  hasBlockSummaryLayers,
  isBlockLayeredReady,
  normalizeBlockLevel,
  preserveAttachmentReferences,
} from './blocks.js';
import { applyElementChanges, elementViewAt } from './elements.js';
import { EVENT_DUPLICATE_AUTO_CONFIDENCE, eventDuplicateCompatible, eventDuplicateMergeCompatible, eventDuplicateStructuralCompatible, eventDuplicateManualMergeBlockReason, eventDuplicateFingerprint, eventDuplicateSimilarity, isExactEventDuplicate, validEventMergeDraft, type EventMergeDraft, type EventDuplicatePair, type EventDuplicateDecider } from './event-duplicates.js';
import { normalizeEventMetadata, normalizeEventTemporal, normalizeStandardEventType, previewMemoryTitle } from './events.js';
import { dreamingTopicVersion, type DreamingEventRollbackRecord, type DreamingEventSnapshotEntry, type DreamingRun } from './dreaming.js';
import { discoverDreaming, dreamingEventVersion, dreamingPhaseActivity, recordDreamingChange, DREAMING_AUTO_INTERVAL, hasEnoughChangesForAutomaticDreaming, type DreamingClaim, type DreamingEditResult,
  type DreamingEventEdit, type DreamingExperienceEdit } from './dreaming-v2.js';
import { externalMemoryJsonExtractor, parseExternalMemoryExport } from './external-memory.js';
import { findBestVerbatimQuote } from './event-quotes.js';
import { applyGraphProjection, buildGraphViewIndex, effectiveGraphNodeView } from './graph.js';
import { searchGraphNodeViews } from './graph-search.js';
import { normalizeRetrievalAssessment, type RetrievalAssessment, type RetrievalAssessmentInput } from './retrieval.js';
import { SqliteStorage } from './sqlite.js';
import { EventSearchCache } from './event-search.js';
import { captureMutationState, captureRawMessage, copyBlockWithoutRaw, hasRecordChanges, snapshotWriteSet } from './storage-write-set.js';
import { isDeepStrictEqual } from 'node:util';
import {
  bm25Rank,
  fuzzySearchMatch,
  normalizeSearchText,
  rrfRank,
  searchTokens,
  weightedSearchTokens,
} from './search.js';
import {
  STRATAGATE_STORAGE_SCHEMA_VERSION,
  KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
  DERIVATION_MAX_ATTEMPTS,
  MAX_EXTRACTION_PAUSE_WAVES,
  DERIVATION_LEASE_MS,
  graphProjectionNeedsRecovery,
  graphProjectionSourceIds,
  StorageConflictError,
  cloneSnapshot,
  isSyntheticSourceThreadId,
  normalizeSnapshot,
  type ElementProjectionJob,
  type DerivationLeaseGuard,
  type ExtractionJob,
  type BlockSummaryJob,
  type GraphProjectionJob,
  type GraphRuntimePolicy,
  type IngestionReceipt,
  type SuccessfulModelResponse,
  type RecordMutation,
  type StorageAdapter,
  type StrataGateSnapshot,
  type UsageAudit,
  type UsageReceipt,
} from './storage.js';
import {
  ExtractionPausedError,
  type AppendTurnResult,
  type AgentEventRecordOptions,
  type AgentEventRecordResult,
  type AgentEventCardInput,
  type AgentMemoryCategory,
  type BlockLevel,
  type BlockLiftSource,
  type BlockSummarizer,
  type ElementCard,
  type MemoryCriticality,
  type ElementProjectionContext,
  type ElementProjectionResult,
  type ElementProjector,
  type ElementSearchOptions,
  type ElementSearchResult,
  type EventCard,
  type EventCardInput,
  type EventExtractor,
  type EventSearchResult,
  type EventTemporal,
  type ExtractionCheckpoint,
  ExternalMemoryAction,
  ExternalMemoryCandidate,
  ExternalMemoryCommitOptions,
  ExternalMemoryDecision,
  ExternalMemoryExtractionResult,
  ExternalMemoryImportDecision,
  ExternalMemoryImportJob,
  ExternalMemoryImportOptions,
  ExternalMemoryImportPreview,
  ExternalMemoryImportResult,
  ExternalMemoryImportWorkItem,
  ExternalMemoryMatch,
  ExternalMemoryPreviewDecision,
  ExternalMemoryUndoResult,
  GraphEdge,
  GraphNode,
  GraphNodeSearchResult,
  GraphProjectionContext,
  GraphProjectionResult,
  GraphProjector,
  MemoryBlock,
  MemoryScope,
  RawMessage,
  RawSearchOptions,
  RawSearchHit,
  SearchOptions,
  ToolTrace,
} from './types.js';
import { DEFAULT_EVENT_DECAY_LAMBDA, criticalityFloor, memoryWeightAt } from './weights.js';
import { toUtc8Iso } from './time.js';
import { staleFailedJobs, type FailedJobRef } from './failed-jobs.js';
import { MEMORY_TOPIC_PROJECTOR_VERSION, TOPIC_LEASE_MS, MemoryTopicDirectory, type MemoryTopic, type MemoryTopicState, type TopicBootstrapState, type TopicProjectionContext, type TopicProjectionJob, type TopicProjectionMode, type TopicProjectionResult } from './topics.js';

export interface StrataGateOptions {
  blockTurnSize?: number;
  blockDecayLambda?: number;
  eventDecayLambda?: number;
  graphEnabled?: boolean;
  /** Installation-wide policy, synchronously read at every Graph boundary. */
  graphPolicy?: () => GraphRuntimePolicy;
  /** Whether sealed conversation turns run L0-L2 session compression; defaults to true. */
  sessionMemoryEnabled?: boolean | (() => boolean);
  summarizer?: BlockSummarizer;
  extractor?: EventExtractor;
  eventDuplicateDecider?: EventDuplicateDecider;
  elementProjector?: ElementProjector;
  /** Prevents creation of legacy Element projection jobs for graph-native hosts. */
  disableElementProjection?: boolean;
  graphProjector?: GraphProjector;
  now?: () => Date;
  idFactory?: (prefix: 'msg' | 'blk' | 'evt') => string;
  elementIdFactory?: (prefix: 'elem' | 'fact' | 'proj') => string;
  graphIdFactory?: (prefix: 'node' | 'edge' | 'gfact' | 'gproj') => string;
  /** Maximum sealed ready blocks whose L3/L4 payloads stay hydrated in RAM (LRU). */
  maxHydratedBlockPayloads?: number;
  /** Maximum sealed ready messages whose content/toolCalls stay hydrated in RAM (LRU). */
  maxHydratedMessagePayloads?: number;
}

export const DEFAULT_MAX_HYDRATED_BLOCK_PAYLOADS = 64;
export const DEFAULT_MAX_HYDRATED_MESSAGE_PAYLOADS = 512;

export interface PersistentStrataGateOptions extends StrataGateOptions {
  storage: StorageAdapter;
  namespace: string;
}

export interface SqliteStrataGateOptions extends StrataGateOptions {
  database: string;
  namespace: string;
  timeoutMs?: number;
}

export interface TurnInput {
  user: string;
  assistant: string;
  createdAt?: string;
  threadId?: string;
  /** Stable id reserved for the current user message before the turn ends. */
  userMessageId?: string;
  userToolCalls?: ToolTrace[];
  assistantToolCalls?: ToolTrace[];
  receiptId?: string;
}

export interface AppendTurnOptions {
  /**
   * Persist the raw turn and its ingestion receipt without sealing blocks or
   * running model-backed derivation. A separate worker can later call
   * resumePendingWork(). This keeps host lifecycle hooks short and crash-safe.
   */
  deferProcessing?: boolean;
  /** Seal deterministic L3-L5 now, but leave model-backed work to resumePendingWork(). */
  deferDerivation?: boolean;
}

export interface BlockContextEntry {
  id: string;
  threadId?: string;
  turnRange: [number, number];
  age: number;
  level: BlockLevel;
  /** The persisted layer currently injected into the host surface, when known. */
  surfaceLevel?: BlockLevel;
  label: string;
  content: string;
}

export interface RecordMemoryUseOptions {
  receiptId?: string;
  audit?: UsageAudit;
}

export interface MemoryUseRefs {
  eventIds?: readonly string[];
  elementIds?: readonly string[];
}

export interface ResumePendingResult {
  sealedBlocks: MemoryBlock[];
  readyBlocks: MemoryBlock[];
  extractedEvents: EventCard[];
  projectedElements: ElementCard[];
}

export interface ResumePendingOptions {
  /** @deprecated Valid empty extraction is terminal; retained as a no-op for API compatibility. */
  retrySkipped?: boolean;
  /** Bypass a failed job's backoff, while still respecting the hard attempt cap. */
  retryFailed?: boolean;
  /** Limit model-backed work to one host conversation route. */
  threadId?: string;
  /** Seal every complete tail, but do not start model-backed jobs. */
  deferDerivation?: boolean;
  /** Stop before starting the next pending unit of work when the caller yields control. */
  shouldYield?: () => boolean;
}

function defaultIdFactory(prefix: 'msg' | 'blk' | 'evt'): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function defaultElementIdFactory(prefix: 'elem' | 'fact' | 'proj'): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function defaultGraphIdFactory(prefix: 'node' | 'edge' | 'gfact' | 'gproj'): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function renderBlock(block: MemoryBlock, level: BlockLevel): string {
  if (!isBlockLayeredReady(block)) {
    throw new Error(`Block ${block.id} is not ready for rendering`);
  }
  const hasSummary = hasBlockSummaryLayers(block);
  if (level < 3 && !hasSummary) {
    throw new Error(`Block ${block.id} is not ready for rendering`);
  }
  let body: string;
  if (level === 0) body = `${block.l0Title}\nTags: ${block.l0Tags!.join(', ') || 'none'}`;
  else if (level === 1) body = block.l1Summary!;
  else if (level === 2) body = block.l2Keypoints!.map((point) => `- ${point}`).join('\n') || block.l1Summary!;
  else {
    const deterministic = deterministicBlockLayers(block.l5Raw);
    body = level === 3 ? deterministic.l3Condensed
      : level === 4 ? deterministic.l4Readable
        : formatRawTranscript(block.l5Raw);
  }
  return preserveAttachmentReferences(body, block.l5Raw);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** A reserved user message is not a turn until its assistant reply is stored. */
function userTurnHasAssistant(messages: readonly RawMessage[], userIndex: number): boolean {
  for (let index = userIndex + 1; index < messages.length; index += 1) {
    const role = messages[index]!.role;
    if (role === 'user') return false;
    if (role === 'assistant') return true;
  }
  return false;
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'fullMessage' in error) {
    const fullMessage = (error as { fullMessage?: unknown }).fullMessage;
    if (typeof fullMessage === 'string') return fullMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

const STRATAGATE_CONSTRUCTOR_TOKEN = Symbol('StrataGate constructor');
const EXTERNAL_MEMORY_AUTO_APPLY_CONFIDENCE = 0.85;

function externalMemoryFingerprint(value: Pick<ExternalMemoryCandidate, 'title' | 'summary'>): string {
  return `${normalizeSearchText(value.title)}\u0000${normalizeSearchText(value.summary)}`;
}
const AGENT_EVENT_AMBIGUOUS = 0.35;
const AGENT_EVENT_MIN_SHARED_TOKENS = 2;
/** Cap on real conversation messages cited as agent-event provenance. */
const AGENT_EVENT_PROVENANCE_LIMIT = 6;

/** Phase-1/2 boundary of the recordAgentEvent gate. */
type AgentEventGateOutcome =
  | { phase: 'done'; result: AgentEventRecordResult }
  | {
      phase: 'adjudicate';
      candidate: ExternalMemoryCandidate;
      matches: ExternalMemoryMatch[];
      ambiguous: string[];
      matchedEventIds: string[];
      fallbackConflicts: boolean;
      now: string;
    };

/**
 * Share of the shorter side's unique search tokens contained in the other
 * side. Fewer than `AGENT_EVENT_MIN_SHARED_TOKENS` shared tokens counts as
 * zero so short queries never match everything.
 */
export function tokenContainment(candidateTokens: readonly string[], existingTokens: readonly string[]): number {
  const candidate = new Set(candidateTokens);
  const existing = new Set(existingTokens);
  if (candidate.size === 0 || existing.size === 0) return 0;
  const shared = [...candidate].filter((token) => existing.has(token)).length;
  if (shared < AGENT_EVENT_MIN_SHARED_TOKENS) return 0;
  return shared / Math.min(candidate.size, existing.size);
}

const AGENT_MEMORY_TAG = 'agent-recorded';

function agentEventCandidate(
  content: string,
  explicitTitle: string | undefined,
  category: AgentMemoryCategory | undefined,
  now: string,
  threadId: string | undefined,
): ExternalMemoryCandidate {
  const summary = content.replace(/\s+/gu, ' ').trim().slice(0, 2_000);
  const firstSentence = summary.split(/[。．!！?？;；]/u).map((part) => part.trim()).find(Boolean);
  const title = explicitTitle ?? (previewMemoryTitle(firstSentence ?? summary, 80) || 'Agent memory');
  return {
    title,
    summary,
    tags: [AGENT_MEMORY_TAG, ...(category ? [`category:${category}`] : [])],
    scope: 'user',
    confidence: 1,
    memoryKind: category === 'preference' ? 'preference' : category === 'decision' ? 'event' : 'fact',
    ...(category ? { category: category === 'preference' ? 'preference' : 'project' } : {}),
    temporal: {
      mentionedAt: now,
      eventType: category === 'decision' ? 'decision' : category === 'correction' ? 'change' : 'other',
      ...(threadId ? { threadId } : {}),
    },
  };
}

const DERIVATION_BACKOFF_MS = 1_000;
const GRAPH_PROJECTION_BATCH_SIZE = 8;

function restrictExtractionRelations(temporal: EventTemporal, allowedIds: ReadonlySet<string>): EventTemporal {
  const result = { ...temporal };
  if (typeof result.sameEventId !== 'string' || !allowedIds.has(result.sameEventId)) {
    delete result.sameEventId;
  }
  for (const field of ['beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds'] as const) {
    const values = temporal[field];
    const ids = Array.isArray(values)
      ? [...new Set(values.filter((id): id is string => typeof id === 'string' && allowedIds.has(id)))]
      : [];
    if (ids.length > 0) result[field] = ids;
    else delete result[field];
  }
  return result;
}

type DuplicateUndoCollection = 'events' | 'agentEvents' | 'elementProjectionJobs' | 'graphProjectionJobs' | 'experiences';
export interface DuplicateReviewUndo {
  version: 1;
  changes: Array<{ collection: DuplicateUndoCollection; id: string; before: unknown; after: unknown }>;
  derivedFingerprint: string;
  affectedEventIds: string[];
  projectionFingerprint: string;
  topicBefore: StrataGateSnapshot['memoryTopicState'];
  topicAfter: StrataGateSnapshot['memoryTopicState'];
}

const undoJson = (value: unknown): string => JSON.stringify(value ?? null, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const undoHash = (value: unknown): string => createHash('sha256').update(undoJson(value)).digest('hex');
type DuplicateReviewSlice = Pick<StrataGateSnapshot, 'events' | 'agentEvents' | 'elementProjectionJobs' | 'graphProjectionJobs' | 'experiences' | 'memoryTopicState' | 'elements' | 'graphNodes' | 'graphEdges'>;
function durableDreamingState(state: StrataGateSnapshot['memoryTopicState']): unknown {
  if (!state) return {};
  const watermark = { ...state.dreamingWatermark };
  for (const [id, version] of Object.entries(state.projectedVersions ?? {})) if (watermark[`event:${id}`] === undefined) watermark[`event:${id}`] = version;
  const failedJobDeferrals = Object.fromEntries(Object.entries(state.failedJobDeferrals ?? {}).filter(([key]) => !key.startsWith('topic-projection\u0000')));
  return { ...(state.dreaming ? { dreaming: state.dreaming } : {}), ...(Object.keys(watermark).length ? { dreamingWatermark: watermark } : {}),
    ...(state.lastAutoDreamingAt ? { lastAutoDreamingAt: state.lastAutoDreamingAt } : {}), ...(state.dreamingSnapshots?.length ? { dreamingSnapshots: state.dreamingSnapshots } : {}),
    ...(Object.keys(failedJobDeferrals).length ? { failedJobDeferrals } : {}) };
}

function duplicateUndoProjections(snapshot: DuplicateReviewSlice, ids: string[]): string {
  return undoHash([snapshot.elementProjectionJobs, snapshot.graphProjectionJobs].map(jobs => jobs
    .filter(job => job.sourceEventIds.some(id => ids.includes(id))).sort((a, b) => a.id.localeCompare(b.id))));
}
function duplicateUndoDerived(snapshot: DuplicateReviewSlice, ids: string[]): string {
  return undoHash([snapshot.elements, snapshot.graphNodes, snapshot.graphEdges].map(values => values
    .filter(value => value.sourceEventIds.some(id => ids.includes(id))).sort((a, b) => a.id.localeCompare(b.id))));
}

/**
 * Structured filters (participants / event type / happened range) that every
 * retrieval lane must honour.
 *
 * The lexical lanes apply these while ranking. The semantic lane, however,
 * receives bare Event ids from the host: without this predicate a vector hit
 * would bypass the user's filters and mix Events with the wrong participants,
 * type or date range into the result. Sharing one predicate keeps the two
 * lanes from drifting apart.
 */
export function eventMatchesSearchFilters(event: EventCard, options: SearchOptions): boolean {
  if (options.eventIds !== undefined && !options.eventIds.includes(event.id)) return false;
  const temporal = normalizeEventTemporal(event.temporal);
  const participants = (options.participants ?? []).map(normalizeSearchText).filter(Boolean);
  if (participants.length > 0 && !participants.every((person) =>
    (temporal.participants ?? []).some((candidate) => fuzzySearchMatch(candidate, person)))) return false;
  const eventType = normalizeSearchText(options.eventType ?? '');
  if (eventType && !(fuzzySearchMatch(temporal.eventType ?? '', eventType)
    || fuzzySearchMatch(`${event.title} ${event.summary} ${event.tags.join(' ')}`, eventType))) return false;
  if (options.happenedFrom || options.happenedTo) {
    const from = options.happenedFrom ? Date.parse(options.happenedFrom) : Number.NEGATIVE_INFINITY;
    const to = options.happenedTo ? Date.parse(options.happenedTo) : Number.POSITIVE_INFINITY;
    const start = Date.parse(temporal.happenedStart ?? temporal.happenedEnd ?? '');
    const end = Date.parse(temporal.happenedEnd ?? temporal.happenedStart ?? '');
    if (!(Number.isFinite(start) && Number.isFinite(end) && start <= to && end >= from)) return false;
  }
  return true;
}

export function eventSearchTime(event: EventCard) {
  for (const basis of ['happenedStart', 'happenedEnd', 'mentionedAt', 'createdAt'] as const) {
    const time = basis === 'createdAt' ? event.createdAt : event.temporal[basis];
    if (!time) continue;
    const timestamp = Date.parse(time);
    if (Number.isFinite(timestamp)) return { time, basis, timestamp };
  }
  return undefined;
}

function orderEventHits<T extends { item: EventCard }>(hits: T[], intent: SearchOptions['temporalIntent']): T[] {
  if (intent !== 'first' && intent !== 'latest') return hits;
  const direction = intent === 'first' ? 1 : -1;
  const times = new Map(hits.map(({ item }) => [item.id, eventSearchTime(item)?.timestamp]));
  return hits.sort((left, right) => {
    const leftTime = times.get(left.item.id);
    const rightTime = times.get(right.item.id);
    if (leftTime === undefined || rightTime === undefined) return Number(leftTime === undefined) - Number(rightTime === undefined);
    return direction * (leftTime - rightTime);
  });
}

export class StrataGate {
  private blockTurnSizeValue: number;
  private blockDecayLambdaValue: number;
  private eventDecayLambdaValue: number;
  private graphEnabledValue: boolean;
  private graphEpoch = 0;
  private graphApprovedEventIds: string[] = [];
  private readonly graphPolicy: (() => GraphRuntimePolicy) | undefined;
  private readonly sessionMemoryPolicy: boolean | (() => boolean) | undefined;
  private readonly summarizer: BlockSummarizer | undefined;
  private readonly extractor: EventExtractor | undefined;
  private readonly eventDuplicateDecider: EventDuplicateDecider | undefined;
  private readonly elementProjector: ElementProjector | undefined;
  private readonly disableElementProjection: boolean;
  private readonly graphProjector: GraphProjector | undefined;
  private readonly now: () => Date;
  private readonly idFactory: (prefix: 'msg' | 'blk' | 'evt') => string;
  private readonly elementIdFactory: (prefix: 'elem' | 'fact' | 'proj') => string;
  private readonly graphIdFactory: (prefix: 'node' | 'edge' | 'gfact' | 'gproj') => string;
  private readonly openTail: RawMessage[] = [];
  private readonly blocks: MemoryBlock[] = [];
  private readonly events: EventCard[] = [];
  private readonly eventSearchCache = new EventSearchCache();
  private readonly agentEvents: EventCard[] = [];
  private readonly elements: ElementCard[] = [];
  private deferredGraph = false;
  private activeMutationBefore: StrataGateSnapshot | undefined;
  private readonly graphNodes: GraphNode[] = [];
  private readonly graphEdges: GraphEdge[] = [];
  private readonly extractionJobs = new Map<string, ExtractionJob>();
  private readonly summaryJobs = new Map<string, BlockSummaryJob>();
  private readonly elementProjectionJobs = new Map<string, ElementProjectionJob>();
  private readonly graphProjectionJobs = new Map<string, GraphProjectionJob>();
  private readonly topicDirectory = new MemoryTopicDirectory();
  private readonly manualRetryRuns = new Map<string, Promise<unknown>>();
  private readonly usageReceipts = new Map<string, UsageReceipt>();
  private readonly experiences: import('./types.js').Experience[] = [];
  private readonly successfulModelResponses: SuccessfulModelResponse[] = [];
  private readonly ingestionReceipts = new Map<string, IngestionReceipt>();
  private readonly externalMemoryImportJobs = new Map<string, ExternalMemoryImportJob>();
  private readonly rawMessageLookup = new Map<string, { block: MemoryBlock; index: number; message: RawMessage }>();
  private readonly pendingRawUpserts = new Map<string, RawMessage>();
  private readonly pendingRawDeletes = new Set<string>();
  private readonly deferredBlockPayloadIds = new Set<string>();
  private readonly deferredToolCallMessageIds = new Set<string>();
  private readonly deferredContentMessageIds = new Set<string>();
  private readonly hydratedBlockPayloadLru = new Set<string>();
  private readonly hydratedToolCallMessageLru = new Set<string>();
  private readonly hydratedContentMessageLru = new Set<string>();
  private readonly maxHydratedBlockPayloads: number;
  private readonly maxHydratedMessagePayloads: number;
  private mutationDepth = 0;
  private currentTurn = 0;
  private readonly inMemoryDreamingReports = new Map<string, import('./dreaming.js').DreamingReport>();
  private storage: StorageAdapter | undefined;
  private namespace: string | undefined;
  private revision = 0;
  private committedMetadata: StrataGateSnapshot | undefined;
  private committedTopicRevision = -1;
  private savingMetadata: StrataGateSnapshot | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();
  private cachedTopicWakeTimes: { incremental: number | null; bootstrap: number | null } | null = null;

  private constructor(options: StrataGateOptions, token: symbol) {
    if (token !== STRATAGATE_CONSTRUCTOR_TOKEN) {
      throw new TypeError('Use StrataGate.open() for SQLite or StrataGate.inMemory() for explicit ephemeral storage');
    }
    this.blockTurnSizeValue = Math.max(1, Math.floor(options.blockTurnSize ?? DEFAULT_BLOCK_TURN_SIZE));
    const blockDecayLambda = options.blockDecayLambda ?? BLOCK_DECAY_LAMBDA;
    if (!Number.isFinite(blockDecayLambda) || blockDecayLambda < 0) {
      throw new TypeError('blockDecayLambda must be a non-negative finite number');
    }
    this.blockDecayLambdaValue = blockDecayLambda;
    const eventDecayLambda = options.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA;
    if (!Number.isFinite(eventDecayLambda) || eventDecayLambda < 0) {
      throw new TypeError('eventDecayLambda must be a non-negative finite number');
    }
    this.eventDecayLambdaValue = eventDecayLambda;
    this.graphEnabledValue = options.graphEnabled === true;
    this.graphPolicy = options.graphPolicy;
    this.sessionMemoryPolicy = options.sessionMemoryEnabled;
    this.summarizer = options.summarizer;
    this.extractor = options.extractor;
    this.eventDuplicateDecider = options.eventDuplicateDecider;
    this.elementProjector = options.elementProjector;
    this.disableElementProjection = options.disableElementProjection ?? false;
    this.graphProjector = options.graphProjector;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? defaultIdFactory;
    this.elementIdFactory = options.elementIdFactory ?? defaultElementIdFactory;
    this.graphIdFactory = options.graphIdFactory ?? defaultGraphIdFactory;
    this.maxHydratedBlockPayloads = options.maxHydratedBlockPayloads !== undefined
      ? Math.max(0, Math.floor(options.maxHydratedBlockPayloads))
      : DEFAULT_MAX_HYDRATED_BLOCK_PAYLOADS;
    this.maxHydratedMessagePayloads = options.maxHydratedMessagePayloads !== undefined
      ? Math.max(0, Math.floor(options.maxHydratedMessagePayloads))
      : DEFAULT_MAX_HYDRATED_MESSAGE_PAYLOADS;
  }

  static inMemory(options: StrataGateOptions = {}): StrataGate {
    const memory = new StrataGate(options, STRATAGATE_CONSTRUCTOR_TOKEN);
    memory.topicDirectory.initializeBootstrap([], toUtc8Iso(memory.now()));
    return memory;
  }

  static async open(options: SqliteStrataGateOptions): Promise<StrataGate> {
    const database = options.database.trim();
    if (!database) throw new TypeError('SQLite database path must not be empty');
    const storage = new SqliteStorage({
      filename: database,
      ...(options.graphPolicy ? { graphPolicy: options.graphPolicy } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    try {
      return await StrataGate.openWithStorage({
        storage,
        namespace: options.namespace,
        ...(options.blockTurnSize !== undefined ? { blockTurnSize: options.blockTurnSize } : {}),
        ...(options.blockDecayLambda !== undefined ? { blockDecayLambda: options.blockDecayLambda } : {}),
        ...(options.eventDecayLambda !== undefined ? { eventDecayLambda: options.eventDecayLambda } : {}),
        ...(options.graphEnabled !== undefined ? { graphEnabled: options.graphEnabled } : {}),
        ...(options.graphPolicy ? { graphPolicy: options.graphPolicy } : {}),
        ...(options.sessionMemoryEnabled !== undefined ? { sessionMemoryEnabled: options.sessionMemoryEnabled } : {}),
        ...(options.summarizer ? { summarizer: options.summarizer } : {}),
        ...(options.extractor ? { extractor: options.extractor } : {}),
        ...(options.eventDuplicateDecider ? { eventDuplicateDecider: options.eventDuplicateDecider } : {}),
        ...(options.elementProjector ? { elementProjector: options.elementProjector } : {}),
        ...(options.disableElementProjection !== undefined ? { disableElementProjection: options.disableElementProjection } : {}),
        ...(options.graphProjector ? { graphProjector: options.graphProjector } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.idFactory ? { idFactory: options.idFactory } : {}),
        ...(options.elementIdFactory ? { elementIdFactory: options.elementIdFactory } : {}),
        ...(options.graphIdFactory ? { graphIdFactory: options.graphIdFactory } : {}),
        ...(options.maxHydratedBlockPayloads !== undefined ? { maxHydratedBlockPayloads: options.maxHydratedBlockPayloads } : {}),
        ...(options.maxHydratedMessagePayloads !== undefined ? { maxHydratedMessagePayloads: options.maxHydratedMessagePayloads } : {}),
      });
    } catch (error) {
      await storage.close();
      throw error;
    }
  }

  static async openWithStorage(options: PersistentStrataGateOptions): Promise<StrataGate> {
    const namespace = options.namespace.trim();
    if (!namespace) throw new TypeError('Storage namespace must not be empty');
    let loaded = await options.storage.load(namespace, options.disableElementProjection === true ? { lazy: true, deferGraph: true } : { lazy: true });
    if (loaded && ((loaded.deferredGraph && !options.storage.loadGraphState)
      || (loaded.deferredBlockPayloadIds?.length && !options.storage.loadBlockPayloads)
      || (loaded.deferredToolCallMessageIds?.length && !options.storage.loadMessageToolCalls)
      || (loaded.deferredContentMessageIds?.length && !options.storage.loadMessageContents))) {
      loaded = await options.storage.load(namespace);
    }
    const loadedSnapshot = loaded ? normalizeSnapshot(loaded.snapshot, { clone: !loaded.owned }) : null;
    let deferredBlockIds = loaded?.deferredBlockPayloadIds ?? [];
    let deferredToolCallIds = loaded?.deferredToolCallMessageIds ?? [];
    let deferredContentIds = loaded?.deferredContentMessageIds ?? [];
    let loadedRevision = loaded?.revision ?? 0;
    if (loaded && loadedSnapshot && !options.storage.readonly) {
      let settingsChanged = false;
      if (options.blockTurnSize !== undefined) {
        const requested = Math.max(1, Math.floor(options.blockTurnSize));
        if (requested !== loadedSnapshot.blockTurnSize) {
          loadedSnapshot.blockTurnSize = requested;
          settingsChanged = true;
        }
      }
      if (options.blockDecayLambda !== undefined) {
        const requested = options.blockDecayLambda;
        if (!Number.isFinite(requested) || requested < 0) {
          throw new TypeError('blockDecayLambda must be a non-negative finite number');
        }
        if (requested !== loadedSnapshot.blockDecayLambda) {
          loadedSnapshot.blockDecayLambda = requested;
          settingsChanged = true;
        }
      }
      if (options.eventDecayLambda !== undefined) {
        const requested = options.eventDecayLambda;
        if (!Number.isFinite(requested) || requested < 0) {
          throw new TypeError('eventDecayLambda must be a non-negative finite number');
        }
        if (requested !== loadedSnapshot.eventDecayLambda) {
          loadedSnapshot.eventDecayLambda = requested;
          settingsChanged = true;
        }
      }
      if (settingsChanged) {
        if ((deferredBlockIds.length && !options.storage.loadBlockPayloads) || (deferredToolCallIds.length && !options.storage.loadMessageToolCalls)
          || (deferredContentIds.length && !options.storage.loadMessageContents)) {
          throw new Error('Storage returned deferred payloads without a hydration method');
        }
        if (deferredBlockIds.length > 0 && options.storage.loadBlockPayloads) {
          const payloads = options.storage.loadBlockPayloads(namespace, deferredBlockIds);
          for (const id of deferredBlockIds) if (!payloads.has(id)) throw new Error(`Missing deferred block payload: ${id}`);
          for (const block of loadedSnapshot.blocks) {
            const payload = payloads.get(block.id);
            if (payload) {
              block.l3Condensed = payload.l3Condensed;
              block.l4Readable = payload.l4Readable;
            }
          }
          deferredBlockIds = [];
        }
        if (deferredToolCallIds.length > 0 && options.storage.loadMessageToolCalls) {
          const tools = options.storage.loadMessageToolCalls(namespace, deferredToolCallIds);
          for (const id of deferredToolCallIds) if (!tools.has(id)) throw new Error(`Missing deferred tool calls: ${id}`);
          for (const block of loadedSnapshot.blocks) {
            for (const message of block.l5Raw) {
              const toolCalls = tools.get(message.id);
              if (toolCalls) message.toolCalls = toolCalls;
            }
          }
          deferredToolCallIds = [];
        }
        if (deferredContentIds.length > 0 && options.storage.loadMessageContents) {
          const contents = options.storage.loadMessageContents(namespace, deferredContentIds);
          for (const id of deferredContentIds) if (!contents.has(id)) throw new Error(`Missing deferred message content: ${id}`);
          for (const block of loadedSnapshot.blocks) {
            for (const message of block.l5Raw) {
              const content = contents.get(message.id);
              if (content !== undefined) message.content = content;
            }
          }
          deferredContentIds = [];
        }
        if (loaded.deferredGraph && options.storage.loadGraphState) {
          Object.assign(loadedSnapshot, options.storage.loadGraphState(namespace));
          loaded.deferredGraph = false;
        }
        loadedRevision = await options.storage.save(namespace, loadedSnapshot, loadedRevision);
      }
    }
    const memoryOptions: StrataGateOptions = {};
    if (options.graphPolicy) memoryOptions.graphPolicy = options.graphPolicy;
    if (options.sessionMemoryEnabled !== undefined) memoryOptions.sessionMemoryEnabled = options.sessionMemoryEnabled;
    if (loadedSnapshot) memoryOptions.blockTurnSize = loadedSnapshot.blockTurnSize;
    else if (options.blockTurnSize !== undefined) memoryOptions.blockTurnSize = options.blockTurnSize;
    if (loadedSnapshot) memoryOptions.blockDecayLambda = loadedSnapshot.blockDecayLambda;
    else if (options.blockDecayLambda !== undefined) memoryOptions.blockDecayLambda = options.blockDecayLambda;
    if (loadedSnapshot) memoryOptions.eventDecayLambda = loadedSnapshot.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA;
    else if (options.eventDecayLambda !== undefined) memoryOptions.eventDecayLambda = options.eventDecayLambda;
    if (loadedSnapshot) memoryOptions.graphEnabled = loadedSnapshot.graphEnabled === true;
    else if (options.graphEnabled !== undefined) memoryOptions.graphEnabled = options.graphEnabled;
    if (options.summarizer) memoryOptions.summarizer = options.summarizer;
    if (options.extractor) memoryOptions.extractor = options.extractor;
    if (options.eventDuplicateDecider) memoryOptions.eventDuplicateDecider = options.eventDuplicateDecider;
    if (options.elementProjector) memoryOptions.elementProjector = options.elementProjector;
    if (options.disableElementProjection !== undefined) memoryOptions.disableElementProjection = options.disableElementProjection;
    if (options.graphProjector) memoryOptions.graphProjector = options.graphProjector;
    if (options.now) memoryOptions.now = options.now;
    if (options.idFactory) memoryOptions.idFactory = options.idFactory;
    if (options.elementIdFactory) memoryOptions.elementIdFactory = options.elementIdFactory;
    if (options.graphIdFactory) memoryOptions.graphIdFactory = options.graphIdFactory;
    if (options.maxHydratedBlockPayloads !== undefined) memoryOptions.maxHydratedBlockPayloads = options.maxHydratedBlockPayloads;
    if (options.maxHydratedMessagePayloads !== undefined) memoryOptions.maxHydratedMessagePayloads = options.maxHydratedMessagePayloads;
    const memory = new StrataGate(memoryOptions, STRATAGATE_CONSTRUCTOR_TOKEN);
    memory.storage = options.storage;
    memory.namespace = namespace;
    if (loaded && loadedSnapshot) {
      memory.restoreSnapshot(loadedSnapshot, true, true, Boolean(loaded.deferredGraph));
      memory.setDeferredPayloads(deferredBlockIds, deferredToolCallIds, deferredContentIds);
      memory.graphEnabledValue = loadedSnapshot.graphEnabled === true;
      memory.revision = loadedRevision;
    }
    // Freeze historical sources before returning a writer to ingestion or
    // running any resumed derivation. New spaces freeze an empty, completed set.
    if (options.storage.readonly) return memory;
    if (loaded && loadedSnapshot) {
      await memory.recoverExpiredDerivations();
      if (options.storage.eventQuoteBackfillPending?.(namespace)) {
        await memory.backfillMissingEventQuotes();
        options.storage.markEventQuoteBackfillComplete?.(namespace);
      }
    }
    if (!loaded) await memory.commitMutation(() => memory.topicDirectory.initializeBootstrap([], toUtc8Iso(memory.now())));
    if (!loaded && options.storage.eventQuoteBackfillPending?.(namespace)) {
      options.storage.markEventQuoteBackfillComplete?.(namespace);
    }
    if (loaded && loadedSnapshot) {
      /* Legacy element projection has no concurrent DSH worker. */
      const interruptedProjections = memory.disableElementProjection ? [] : [...memory.elementProjectionJobs.values()]
        .filter((job) => job.status === 'running');
      if (interruptedProjections.length > 0) {
        await memory.commitMutation(() => {
          const now = toUtc8Iso(memory.now());
          for (const job of interruptedProjections) {
            memory.elementProjectionJobs.set(job.id, {
              ...job, status: 'failed', lastError: 'Element projection was interrupted before completion.', updatedAt: now,
            });
          }
        });
      }
      const graphPolicy = memory.currentGraphPolicy();
      const covered = new Set((graphPolicy.enabled ? memory.listGraphProjectionJobs() : [])
        .filter((job) => job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION).flatMap((job) => job.sourceEventIds));
      const eventById = new Map(memory.listAllEvents().map(event => [event.id, event]));
      const approved = new Set(graphPolicy.backfillEventIds ?? []);
      if (memory.graphCanProcess() && memory.graphProjector && (memory.listGraphProjectionJobs().some((job) => graphProjectionNeedsRecovery(job, memory.listAllEvents())
        && graphProjectionSourceIds(job, eventById, graphPolicy.epoch, approved).length > 0)
        || graphPolicy.backfillEventIds?.some(id => !covered.has(id)))) await memory.commitMutation(() => {
        memory.assertGraphEpoch(graphPolicy.epoch);
        memory.recoverGraphNameProvenanceFailures();
        memory.queueMissingGraphProjections();
      }, graphPolicy.epoch);
    }
    return memory;
  }

  private async recoverExpiredDerivations(): Promise<void> {
    await this.refreshExpiredDerivationLeases();
    const expired = (job: { status: string; leaseUntil?: string | null }): boolean => job.status === 'running'
      && (!job.leaseUntil || Date.parse(job.leaseUntil) <= this.now().getTime());
    const interruptedSummaries = [...this.summaryJobs.values()].filter(expired);
    if (interruptedSummaries.length > 0) {
      await this.commitMutation(() => {
        const now = toUtc8Iso(this.now());
        for (const job of interruptedSummaries) {
          this.summaryJobs.set(job.blockId, {
            ...job,
            status: 'failed',
            lastError: 'Block summarization was interrupted before completion.',
            nextRetryAt: now,
            updatedAt: now,
          });
        }
      });
    }
    const interrupted = [...this.extractionJobs.values()].filter(expired);
    if (interrupted.length > 0) {
      await this.commitMutation(() => {
        const now = toUtc8Iso(this.now());
        for (const job of interrupted) {
          this.extractionJobs.set(job.blockId, {
            ...job,
            status: 'failed',
            lastError: 'Extraction was interrupted before completion.',
            nextRetryAt: now,
            updatedAt: now,
          });
        }
      });
    }
    const interruptedGraphProjections = this.graphCanProcess() ? [...this.graphProjectionJobs.values()].filter(expired) : [];
    if (interruptedGraphProjections.length > 0) {
      const epoch = this.currentGraphPolicy().epoch;
      await this.commitMutation(() => {
        this.assertGraphEpoch(epoch);
        const now = toUtc8Iso(this.now());
        for (const job of interruptedGraphProjections) {
          this.graphProjectionJobs.set(job.id, {
            ...job,
            status: 'failed',
            lastError: 'Graph projection was interrupted before completion.',
            nextRetryAt: this.retryAt(job.attempts),
            updatedAt: now,
          });
        }
      }, epoch);
    }
  }

  get turn(): number {
    return this.currentTurn;
  }

  get storageRevision(): number {
    return this.revision;
  }

  get storageNamespace(): string | undefined {
    return this.namespace;
  }

  private async refreshExpiredDerivationLeases(): Promise<void> {
    if (!this.storage?.loadDerivationLeases) return;
    const now = this.now().getTime();
    if ([...this.summaryJobs.values(), ...this.extractionJobs.values(), ...this.graphProjectionJobs.values(), ...this.topicDirectory.jobs()]
      .some((job) => job.status === 'running' && (!job.leaseUntil || Date.parse(job.leaseUntil) <= now))) await this.reloadFromStorage();
  }

  /** Refresh heartbeats even at the same revision; replace history only when needed. */
  async reloadFromStorage(): Promise<boolean> {
    if (!this.storage || !this.namespace) return false;
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      let forceSameRevision = false;
      if (this.storage.loadDerivationLeases) {
        const durable = await this.storage.loadDerivationLeases(this.namespace, { omitGraph: this.deferredGraph });
        if (!durable) return false;
        if (durable.revision === this.revision) {
          const running = [];
          for (const kind of ['summary', 'extraction', 'graph', 'topic'] as const) {
            const jobs = kind === 'summary' ? [...this.summaryJobs.values()] : kind === 'extraction' ? [...this.extractionJobs.values()]
              : kind === 'graph' ? [...this.graphProjectionJobs.values()] : this.topicDirectory.jobs();
            for (const job of jobs) if (job.status === 'running') running.push({ kind, id: 'blockId' in job ? job.blockId : job.id, job });
          }
          const byId = new Map(durable.jobs.map((job) => [`${job.kind}\u0000${job.id}`, job]));
          if (running.length === durable.jobs.length && running.every(({ kind, id, job }) => {
            const persisted = byId.get(`${kind}\u0000${id}`);
            return persisted?.attempts === job.attempts && persisted.updatedAt === job.updatedAt;
          })) {
            let changed = false;
            for (const { kind, id, job } of running) {
              const until = byId.get(`${kind}\u0000${id}`)!.leaseUntil;
              changed ||= (job.leaseUntil ?? null) !== until;
              if (kind === 'topic') this.topicDirectory.renewLease(id, job.attempts, job.updatedAt, until);
              else job.leaseUntil = until;
            }
            return changed;
          }
          // A claim changed identity/status outside the revision protocol:
          // adopt its authoritative snapshot rather than guess business state.
          forceSameRevision = true;
        }
      }
      let loaded = await this.storage.load(this.namespace, this.disableElementProjection ? { lazy: true, deferGraph: true } : { lazy: true });
      if (loaded && ((loaded.deferredGraph && !this.storage.loadGraphState)
        || (loaded.deferredBlockPayloadIds?.length && !this.storage.loadBlockPayloads)
        || (loaded.deferredToolCallMessageIds?.length && !this.storage.loadMessageToolCalls)
        || (loaded.deferredContentMessageIds?.length && !this.storage.loadMessageContents))) {
        loaded = await this.storage.load(this.namespace);
      }
      if (!loaded || (loaded.revision === this.revision && !forceSameRevision)) return false;
      this.restoreSnapshot(loaded.snapshot, true, loaded.owned === true, Boolean(loaded.deferredGraph));
      this.setDeferredPayloads(loaded.deferredBlockPayloadIds ?? [], loaded.deferredToolCallMessageIds ?? [], loaded.deferredContentMessageIds ?? []);
      this.revision = loaded.revision;
      return true;
    } finally {
      release();
    }
  }

  get blockTurnSize(): number {
    return this.blockTurnSizeValue;
  }

  async setBlockTurnSize(value: number): Promise<void> {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError('blockTurnSize must be a positive integer');
    }
    if (value === this.blockTurnSizeValue) return;
    await this.commitMutation(() => {
      this.blockTurnSizeValue = value;
    }, undefined, { skipTopicSync: true });
  }

  get blockDecayLambda(): number {
    return this.blockDecayLambdaValue;
  }

  async setBlockDecayLambda(value: number): Promise<void> {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError('blockDecayLambda must be a non-negative finite number');
    }
    if (value === this.blockDecayLambdaValue) return;
    await this.commitMutation(() => {
      this.blockDecayLambdaValue = value;
    }, undefined, { skipTopicSync: true });
  }

  get eventDecayLambda(): number {
    return this.eventDecayLambdaValue;
  }

  async setEventDecayLambda(value: number): Promise<void> {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError('eventDecayLambda must be a non-negative finite number');
    }
    if (value === this.eventDecayLambdaValue) return;
    await this.commitMutation(() => {
      this.eventDecayLambdaValue = value;
    });
  }

  listBlocks(): readonly MemoryBlock[] {
    return this.blocks;
  }

  currentTime(): Date {
    return this.now();
  }

  listEvents(): readonly EventCard[] {
    return this.events;
  }

  /** Agent-recorded memories (isolated pool; see recordAgentEvent). */
  listAgentEvents(): readonly EventCard[] {
    return this.agentEvents;
  }

  /** Both pools in one read-only view — the merge point for retrieval and graph work. */
  listAllEvents(): readonly EventCard[] {
    return [...this.events, ...this.agentEvents];
  }

  /**
   * Persist one embedding vector for an Event (the semantic-recall side table).
   * Covers both pools, because the table has no foreign key to either one.
   * A no-op when this space has no persistent storage or its adapter has no
   * vector support, so callers never branch on storage kind.
   */
  setEventVector(eventId: string, model: string, dimension: number, vector: ArrayLike<number>, contentHash?: string | null): void {
    const storage = this.eventVectorStorage();
    if (!storage?.setEventVector || !this.namespace) return;
    storage.setEventVector(this.namespace, eventId, model, dimension, vector, contentHash);
  }

  /** Drop one stored vector (body rewrite / merge invalidation). Returns deleted rows. */
  deleteEventVector(eventId: string, model?: string): number {
    const storage = this.eventVectorStorage();
    if (!storage?.deleteEventVector || !this.namespace) return 0;
    return storage.deleteEventVector(this.namespace, eventId, model);
  }

  /**
   * Every stored Event vector under one model in this namespace, keyed by
   * event id (one query for a whole retrieval pass). Empty when unavailable.
   */
  listEventVectors(model: string): Map<string, number[]> {
    const records = this.listEventVectorRecords(model);
    const result = new Map<string, number[]>();
    for (const [id, record] of records) result.set(id, record.vector);
    return result;
  }

  /**
   * Zero-copy Float32Array view backed by the storage adapter's in-memory cache.
   * Falls back to adapting listEventVectorRecords for custom adapters.
   */
  listEventFloat32Vectors(model: string): ReadonlyMap<string, import('./storage.js').EventVectorEntry> {
    const storage = this.eventVectorStorage();
    if (!storage || !this.namespace) return new Map();
    if (storage.listEventFloat32Vectors) return storage.listEventFloat32Vectors(this.namespace, model);
    if (!storage.listEventVectorRecords) return new Map();
    const adapted = new Map<string, import('./storage.js').EventVectorEntry>();
    for (const [id, record] of storage.listEventVectorRecords(this.namespace, model)) {
      const float32 = Float32Array.from(record.vector);
      let sum = 0;
      for (let i = 0; i < float32.length; i++) sum += float32[i]! * float32[i]!;
      adapted.set(id, { vector: float32, norm: Math.sqrt(sum), contentHash: record.contentHash });
    }
    return adapted;
  }

  /**
   * Same rows as listEventVectors, plus the content fingerprint each vector was
   * computed from. A row whose fingerprint no longer matches the current card
   * body describes text that has since been rewritten (edit / merge), so the
   * caller must treat it as missing and re-embed rather than score it.
   */
  listEventVectorRecords(model: string): Map<string, { vector: number[]; contentHash: string | null }> {
    const storage = this.eventVectorStorage();
    if (!storage?.listEventVectorRecords || !this.namespace) return new Map();
    return storage.listEventVectorRecords(this.namespace, model);
  }

  /** Event vectors are optional: adapters that cannot store them are skipped. */
  private eventVectorStorage(): {
    setEventVector?: (namespace: string, eventId: string, model: string, dimension: number, vector: ArrayLike<number>, contentHash?: string | null) => void;
    listEventVectors?: (namespace: string, model: string) => Map<string, number[]>;
    listEventVectorRecords?: (namespace: string, model: string) => Map<string, { vector: number[]; contentHash: string | null }>;
    listEventFloat32Vectors?: (namespace: string, model: string) => ReadonlyMap<string, import('./storage.js').EventVectorEntry>;
    deleteEventVector?: (namespace: string, eventId: string, model?: string) => number;
  } | undefined {
    return this.storage as unknown as {
      setEventVector?: (namespace: string, eventId: string, model: string, dimension: number, vector: ArrayLike<number>, contentHash?: string | null) => void;
      listEventVectors?: (namespace: string, model: string) => Map<string, number[]>;
      listEventVectorRecords?: (namespace: string, model: string) => Map<string, { vector: number[]; contentHash: string | null }>;
      listEventFloat32Vectors?: (namespace: string, model: string) => ReadonlyMap<string, import('./storage.js').EventVectorEntry>;
      deleteEventVector?: (namespace: string, eventId: string, model?: string) => number;
    } | undefined;
  }

  private findEvent(id: string): EventCard | undefined {
    return this.events.find((event) => event.id === id) ?? this.agentEvents.find((event) => event.id === id);
  }

  listElements(): readonly ElementCard[] {
    this.ensureGraphLoaded();
    return this.elements;
  }

  listGraphNodes(): readonly GraphNode[] {
    this.ensureGraphLoaded();
    return this.graphNodes;
  }

  listGraphEdges(): readonly GraphEdge[] {
    this.ensureGraphLoaded();
    return this.graphEdges;
  }

  listOpenTail(threadId?: string): readonly RawMessage[] {
    if (threadId === undefined) return this.openTail;
    return this.openTail.filter((message) => message.threadId === threadId);
  }

  listExtractionJobs(): readonly ExtractionJob[] {
    return [...this.extractionJobs.values()];
  }

  listSummaryJobs(): readonly BlockSummaryJob[] {
    return [...this.summaryJobs.values()];
  }

  listFailedJobDeferrals(): Readonly<Record<string, { version: string; reason: string; updatedAt: string }>> {
    return structuredClone(this.topicDirectory.peekState().failedJobDeferrals ?? {});
  }

  async deferFailedJob(ref: FailedJobRef, reason: string, version: string, claim: { id: string; owner: string; epoch: number }): Promise<boolean> {
    if (ref.kind === 'graph-projection') this.ensureGraphLoaded();
    return this.commitMutation(() => {
      const state = this.topicDirectory.snapshot();
      const run = state.dreaming;
      const now = toUtc8Iso(this.now());
      if (!run || run.id !== claim.id || run.owner !== claim.owner || run.epoch !== claim.epoch || run.status !== 'running'
        || !run.leaseUntil || !(Date.parse(run.leaseUntil) > Date.parse(now))) throw new Error('Dreaming claim changed or expired');
      const job = ref.kind === 'block-summary' ? this.summaryJobs.get(ref.id)
        : ref.kind === 'event-extraction' ? this.extractionJobs.get(ref.id)
        : ref.kind === 'graph-projection' ? this.graphProjectionJobs.get(ref.id)
        : state.jobs.find(item => item.id === ref.id);
      if (!job || job.status !== 'failed' || job.dismissedAt) throw new Error('未找到可暂留的失败任务');
      const key = `${ref.kind}\0${ref.id}`;
      const previous = state.failedJobDeferrals?.[key];
      if (previous?.version === version && previous.updatedAt === job.updatedAt && previous.reason === reason) return false;
      (state.failedJobDeferrals ??= {})[key] = { version, reason, updatedAt: job.updatedAt };
      this.topicDirectory.restore(state);
      return true;
    });
  }

  /** Mark failure notices as resolved while retaining their error and source data. */
  async dismissFailedJobs(refs?: readonly FailedJobRef[]): Promise<number> {
    if (!refs || refs.some(ref => ref.kind === 'graph-projection')) this.ensureGraphLoaded();
    return this.commitMutation(() => {
      const wanted = refs ? new Set(refs.map(ref => `${ref.kind}\0${ref.id}`)) : null;
      const matches = (kind: FailedJobRef['kind'], id: string) => !wanted || wanted.has(`${kind}\0${id}`);
      const now = toUtc8Iso(this.now());
      let count = 0;
      for (const [kind, jobs] of [['block-summary', this.summaryJobs], ['event-extraction', this.extractionJobs]] as const) {
        for (const job of jobs.values()) if (job.status === 'failed' && !job.dismissedAt && matches(kind, job.blockId)) {
          job.dismissedAt = now; count++;
        }
      }
      for (const job of this.graphProjectionJobs.values()) if (job.status === 'failed' && !job.dismissedAt && matches('graph-projection', job.id)) {
        job.dismissedAt = now; count++;
      }
      const topics = this.topicDirectory.snapshot();
      for (const job of topics.jobs) if (job.status === 'failed' && !job.dismissedAt && matches('topic-projection', job.id)) {
        job.dismissedAt = now; count++;
      }
      this.topicDirectory.restore(topics);
      return count;
    });
  }

  async settleStaleFailedJobs(): Promise<number> {
    this.ensureGraphLoaded();
    const stale = staleFailedJobs({
      ...this.snapshotView(false),
      memoryTopicState: this.topicDirectory.snapshot(this.listAllEvents()),
    });
    return stale.length ? this.dismissFailedJobs(stale) : 0;
  }

  async recordDreamingFailedJobRecovery(id: string, owner: string, epoch: number,
    result: NonNullable<DreamingRun['failedJobRecovery']>): Promise<void> {
    await this.commitMutation(() => {
      const state = this.topicDirectory.snapshot();
      const run = state.dreaming;
      if (!run || run.id !== id || run.owner !== owner || run.epoch !== epoch || run.status !== 'running') throw new Error('Dreaming run changed');
      run.failedJobRecovery = result;
      this.topicDirectory.saveMemoryDreamingRun(run);
    });
  }

  private runManualRetry<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.manualRetryRuns.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const run = operation().finally(() => {
      if (this.manualRetryRuns.get(key) === run) this.manualRetryRuns.delete(key);
    });
    this.manualRetryRuns.set(key, run);
    return run;
  }

  /** Give one failed Block Summary job a fresh, user-requested retry budget. */
  async retryBlockSummary(id: string, singleAttempt = false): Promise<ResumePendingResult> {
    const blockId = id.trim();
    if (!blockId) throw new TypeError('Block id must not be empty');
    return this.runManualRetry(`summary:${blockId}`, async () => {
      const block = this.blocks.find((candidate) => candidate.id === blockId);
      if (!block) throw new Error(`Unknown block: ${blockId}`);
      if (block.processingStatus !== 'pending') throw new Error(`Block ${blockId} is already ready`);
      await this.commitMutation(() => {
        const job = this.summaryJobs.get(blockId);
        if (!job) throw new Error(`Missing summary job for block: ${blockId}`);
        if (job.status !== 'failed') throw new Error(`Block ${blockId} Summary is ${job.status}, not failed`);
        this.summaryJobs.set(blockId, {
          ...job,
          status: 'pending',
          attempts: singleAttempt ? DERIVATION_MAX_ATTEMPTS - 1 : 0,
          dismissedAt: undefined,
          lastError: null,
          nextRetryAt: null,
          updatedAt: toUtc8Iso(this.now()),
        });
      });
      const extractedEvents = await this.processBlock(block, { retryFailed: false });
      const processed = this.blocks.find((candidate) => candidate.id === blockId);
      const readyBlocks = processed?.processingStatus === 'ready' ? [processed] : [];
      return { sealedBlocks: [], readyBlocks, extractedEvents, projectedElements: [] };
    });
  }

  /** Retry only Event extraction for one failed Block without rerunning its Summary. */
  async retryEventExtraction(id: string, singleAttempt = false): Promise<EventCard[]> {
    const blockId = id.trim();
    if (!blockId) throw new TypeError('Block id must not be empty');
    return this.runManualRetry(`extraction:${blockId}`, async () => {
      const block = this.blocks.find((candidate) => candidate.id === blockId);
      if (!block) throw new Error(`Unknown block: ${blockId}`);
      if (block.processingStatus !== 'pending' || block.shouldExtract !== true) {
        throw new Error(`Block ${blockId} is not waiting for Event extraction`);
      }
      await this.commitMutation(() => {
        const job = this.extractionJobs.get(blockId);
        if (!job) throw new Error(`Missing extraction job for block: ${blockId}`);
        if (job.status !== 'failed') throw new Error(`Event extraction ${blockId} is ${job.status}, not failed`);
        this.extractionJobs.set(blockId, {
          ...job,
          attempts: singleAttempt ? DERIVATION_MAX_ATTEMPTS - 1 : 0,
          dismissedAt: undefined,
          lastError: null,
          nextRetryAt: null,
          ...(job.checkpoint ? { checkpoint: { ...structuredClone(job.checkpoint), pauseCount: 0 } } : {}),
          updatedAt: toUtc8Iso(this.now()),
        });
      });
      return await this.extractEligibleBlock({ blockId, retryFailed: true }) ?? [];
    });
  }

  /** Retry exactly one failed Graph projection batch. */
  async retryGraphProjection(id: string, singleAttempt = false): Promise<{ nodeIds: string[]; edgeIds: string[] }> {
    this.ensureGraphLoaded();
    if (!this.graphCanProcess()) throw new Error('Knowledge Graph processing is disabled or paused');
    const jobId = id.trim();
    if (!jobId) throw new TypeError('Graph projection id must not be empty');
    return this.runManualRetry(`graph:${jobId}`, async () => {
      if (!this.graphProjector) throw new Error('Graph projector is not configured');
      const epoch = this.currentGraphPolicy().epoch;
      const retryId = await this.commitMutation(() => {
        this.assertGraphEpoch(epoch);
        let job = this.requireGraphProjectionJob(jobId);
        if (job.status !== 'failed') throw new Error(`Graph projection ${jobId} is ${job.status}, not failed`);
        const ids = job.sourceEventIds.filter(id => {
          const event = this.findEvent(id);
          return event?.status === 'active' || event?.status === 'superseded';
        });
        if (!ids.length) throw new Error('Graph projection has no available source events');
        // Every manual retry gets a fresh durable job id, even in the same
        // epoch. The old failed record remains an audit trail and can never
        // accept a late result from the previous lease.
        const replacement: GraphProjectionJob = {
          ...job,
          id: this.graphIdFactory('gproj'),
          sourceEventIds: ids,
          createdEpoch: epoch,
          status: 'pending',
          attempts: singleAttempt ? DERIVATION_MAX_ATTEMPTS - 1 : 0,
          dismissedAt: undefined,
          lastError: null,
          nextRetryAt: null,
          leaseUntil: null,
          updatedAt: toUtc8Iso(this.now()),
        };
        delete replacement.claimEpoch;
        delete replacement.claimToken;
        job.status = 'failed';
        job.lastError = 'Graph projection manually retried.';
        job.dismissedAt = toUtc8Iso(this.now());
        job.nextRetryAt = null;
        job.leaseUntil = null;
        job.updatedAt = toUtc8Iso(this.now());
        this.graphProjectionJobs.set(replacement.id, replacement);
        return replacement.id;
      }, epoch);
      const batch = await this.claimGraphProjection(retryId);
      if (!batch) throw new Error(`Graph projection ${jobId} could not be claimed`);
      try {
        return await this.completeGraphProjection(batch.jobId, await this.withDerivationLease('graph', batch.jobId, () => { batch.assertActive?.(); return this.graphProjector!(batch); }), batch.claimToken);
      } catch (error) {
        if (error instanceof StorageConflictError) throw error;
        await this.failGraphProjection(batch.jobId, error, batch.claimToken);
        throw error;
      }
    });
  }

  listElementProjectionJobs(): readonly ElementProjectionJob[] {
    this.ensureGraphLoaded();
    return [...this.elementProjectionJobs.values()];
  }

  listGraphProjectionJobs(): readonly GraphProjectionJob[] {
    this.ensureGraphLoaded();
    return [...this.graphProjectionJobs.values()];
  }


  /** Navigation only; this never updates retrieval or adoption weights. */
  listMemoryTopics(allowedEventIds?: readonly string[]): MemoryTopic[] {
    const allowed = allowedEventIds === undefined ? null : new Set(allowedEventIds);
    return this.topicDirectory.list(this.listAllEvents().filter((event) => allowed === null || allowed.has(event.id)));
  }

  getMemoryTopic(id: string): MemoryTopic | null {
    return this.listMemoryTopics().find((topic) => topic.id === id) ?? null;
  }

  async startMemoryDreaming(owner: string, trigger: 'manual' | 'automatic', notes: Record<string, string>,
    includeAgentEvents = true, options?: { bypassAutoInterval?: boolean; minAutoEvents?: number; terminalFailedJobs?: number; directoryNeedsInitOrReview?: boolean }): Promise<DreamingRun | null> {
    const current = this.topicDirectory.peekState();
    const now = this.now();
    if (trigger === 'automatic' && (current.dreaming && ['running', 'pausing', 'paused'].includes(current.dreaming.status)
      || (!options?.bypassAutoInterval && Date.parse(current.lastAutoDreamingAt ?? '') + DREAMING_AUTO_INTERVAL > now.getTime()))) return null;
    const messages = new Set(this.dreamingMessages().map(message => message.id));
    const blocks = this.blocks.filter(block => block.l5Raw.some(message => messages.has(message.id)));
    const events = (includeAgentEvents ? this.listAllEvents() : this.events).filter(event => event.status !== 'forgotten' && event.status !== 'archived');
    const reviewIds = this.listExperiences(true).filter(item => item.status === 'needs-review').map(item => item.id);
    const discovery = discoverDreaming(blocks, this.openTail.filter(message => messages.has(message.id)), events, current.dreamingWatermark, notes, reviewIds, current.projectedVersions);
    if (trigger === 'automatic') {
      if (!options?.bypassAutoInterval && !hasEnoughChangesForAutomaticDreaming(discovery.units[0], { minEvents: options?.minAutoEvents, terminalFailedJobs: options?.terminalFailedJobs, directoryNeedsInitOrReview: options?.directoryNeedsInitOrReview })) return null;
      if (!discovery.units.length && !options?.bypassAutoInterval && ((options?.terminalFailedJobs ?? 0) > 0 || options?.directoryNeedsInitOrReview)) discovery.units.push({ topicId: '', eventIds: [] });
      if (!discovery.units.length) return null;
    }
    return this.dreaming({ kind: 'start', owner, trigger, discovery, ...(includeAgentEvents ? {} : { allowedEventIds: events.map(event => event.id) }) });
  }

  canStartAutomaticMemoryDreaming(notes: Record<string, string>, includeAgentEvents = true, options?: { bypassAutoInterval?: boolean; minAutoEvents?: number; terminalFailedJobs?: number; directoryNeedsInitOrReview?: boolean }): boolean {
    const current = this.topicDirectory.peekState();
    if (current.dreaming && ['running', 'pausing', 'paused'].includes(current.dreaming.status)
      || (!options?.bypassAutoInterval && Date.parse(current.lastAutoDreamingAt ?? '') + DREAMING_AUTO_INTERVAL > this.now().getTime())) return false;
    const messages = new Set(this.dreamingMessages().map(message => message.id));
    const blocks = this.blocks.filter(block => block.l5Raw.some(message => messages.has(message.id)));
    const events = (includeAgentEvents ? this.listAllEvents() : this.events).filter(event => event.status !== 'forgotten' && event.status !== 'archived');
    const reviewIds = this.listExperiences(true).filter(item => item.status === 'needs-review').map(item => item.id);
    const discovery = discoverDreaming(blocks, this.openTail.filter(message => messages.has(message.id)), events, current.dreamingWatermark, notes, reviewIds, current.projectedVersions);
    return options?.bypassAutoInterval ? discovery.units.length > 0 : hasEnoughChangesForAutomaticDreaming(discovery.units[0], { minEvents: options?.minAutoEvents, terminalFailedJobs: options?.terminalFailedJobs, directoryNeedsInitOrReview: options?.directoryNeedsInitOrReview });
  }

  getDreamingTopicVersion(id: string): string | undefined {
    const topic = this.topicDirectory.peekState().topics.find(item => item.id === id && !item.invalidated);
    return topic && dreamingTopicVersion(topic);
  }

  getMemoryTopicState(): Readonly<MemoryTopicState> {
    return this.topicDirectory.peekState();
  }

  async seedDreamingWatermarkFromProjectedVersions(): Promise<number> {
    const state = this.topicDirectory.peekState();
    if (!Object.keys(state.projectedVersions).some(id => state.dreamingWatermark?.[`event:${id}`] === undefined)) return 0;
    return this.commitMutation(() => this.topicDirectory.seedDreamingWatermarkFromProjectedVersions());
  }

  async advanceDreamingWatermark(claim: DreamingClaim, eventIds: readonly string[]): Promise<{ advanced: number }> {
    return this.commitMutation(() => {
      const now = toUtc8Iso(this.now());
      const events = this.listAllEvents();
      const run = this.topicDirectory.dreaming({ kind: 'memory-write', ...claim }, events, now);
      if (run.scope !== 'memory' || run.status !== 'running') throw new Error('Dreaming is not running');
      const advanced = this.topicDirectory.advanceDreamingWatermark(run, events, eventIds);
      return { advanced };
    });
  }

  listDreamingReports(namespace = this.namespace ?? ''): import('./dreaming.js').DreamingReport[] {
    return this.storage?.listDreamingReports?.(namespace) ?? [...this.inMemoryDreamingReports.values()].sort((a, b) => b.finishedAt - a.finishedAt).map(report => structuredClone(report));
  }

  async dreaming(command: import('./dreaming.js').DreamingCommand): Promise<import('./dreaming.js').DreamingRun> {
    if (command.kind === 'prepare') {
      // Waiting polls observe other connections and lease-only projection heartbeats.
      // The existing runner heartbeat renews Dreaming; a no-op poll need not save it.
      await this.reloadFromStorage();
      const state = this.topicDirectory.peekState();
      const run = state.dreaming;
      const now = this.now().getTime();
      if (run?.id === command.id && run.owner === command.owner && run.epoch === command.epoch
        && run.status === 'running' && run.leaseUntil && Date.parse(run.leaseUntil) > now
        && run.waitingForProjection && state.jobs.some(job => job.status === 'running'
          && Date.parse(job.leaseUntil ?? job.updatedAt) > now)) return structuredClone(run);
    }
    const run = await this.commitMutation(() => this.topicDirectory.dreaming(command, this.listAllEvents(), toUtc8Iso(this.now())));
    const changes = run.changes;
    if (!this.storage && changes && ['completed', 'terminated'].includes(run.status) && (changes.editedEvents || changes.deletedEvents || changes.experiences || changes.items?.length || changes.summary || run.summary)) {
      this.inMemoryDreamingReports.set(run.id, { id: run.id, finishedAt: Date.parse(run.updatedAt), changes: structuredClone(changes) });
    }
    return run;
  }

  private async editDreaming(claim: DreamingClaim, operation: unknown, write: (run: DreamingRun, now: string) => DreamingEditResult): Promise<DreamingEditResult> {
    return this.commitMutation(() => {
      const now = toUtc8Iso(this.now());
      const run = this.topicDirectory.dreaming({ kind: 'memory-write', ...claim }, this.listAllEvents(), now);
      if (run.scope !== 'memory' || run.status !== 'running') throw new Error('Dreaming is not running');
      const key = dreamingTopicVersion(operation);
      const previous = run.appliedOperations?.[key];
      if (previous) return { ...previous, saved: false };
      const outcome = write(run, now);
      (run.appliedOperations ??= {})[key] = outcome;
      if (outcome.saved) {
        run.changedBatches++;
        run.idleCalls = 0;
        if (run.phase !== 'prune') {
          run.phase = 'consolidate';
          run.activity = dreamingPhaseActivity('consolidate');
        }
      }
      this.topicDirectory.saveMemoryDreamingRun(run);
      return outcome;
    });
  }

  private dreamingVisibleEvent(run: DreamingRun, id: string | undefined): EventCard {
    const event = id && this.findEvent(id);
    if (!event || event.status === 'forgotten' || event.status === 'archived') {
      throw new Error(`Event not found or unavailable: ${id ?? ''}`);
    }
    if (run.includeAgentEvents === false && this.agentEvents.includes(event)) {
      throw new Error(`Event not available in current run scope: ${id ?? ''}`);
    }
    return event;
  }

  private dreamingVisibleMessages(ids: string[]): Map<string, RawMessage> {
    const available = new Map(this.dreamingMessages().map(message => [message.id, message]));
    for (const id of ids) {
      if (!available.has(id)) throw new Error(`Raw message unavailable: ${id}`);
    }
    return available;
  }

  async editDreamingEvent(claim: DreamingClaim, edit: DreamingEventEdit): Promise<DreamingEditResult> {
    return this.editDreaming(claim, ['event', edit], (run, now) => {
      const target = edit.kind === 'create' ? undefined : this.dreamingVisibleEvent(run, edit.id);
      const previousTitle = target?.title;
      const previousSummary = target?.summary;
      const requestedIds = [...new Set(edit.sourceMessageIds ?? [])];
      const messages = this.dreamingVisibleMessages(requestedIds);
      const ids = requestedIds;
      const existingSourceIds = new Set(target?.sourceMessageIds ?? []);
      const newlyCitedIds = edit.kind === 'create'
        ? requestedIds
        : edit.kind === 'update'
          ? requestedIds.filter(id => !existingSourceIds.has(id))
          : edit.kind === 'delete' && target
            ? target.sourceMessageIds
            : [];
      const unreadSourceMessageIds = newlyCitedIds.filter(id => {
        const message = messages.get(id);
        return message && run.readVersions?.[`message:${id}`] !== dreamingTopicVersion(message);
      });
      const affected = new Set<string>();
      const removed = new Set<string>();
      const removedTitles = new Map<string, string>();
      const redirects = new Map<string, string>();
      const snapshotBefore = new Map<string, DreamingEventSnapshotEntry>();
      const captureBefore = (card: EventCard | undefined) => {
        if (!card || snapshotBefore.has(card.id)) return;
        snapshotBefore.set(card.id, {
          event: structuredClone(card),
          pool: this.agentEvents.includes(card) ? 'agentEvents' : 'events',
        });
      };
      const relate = ['beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds'] as const;
      const captureReferencing = (targetId: string) => {
        for (const candidate of this.listAllEvents()) {
          if (candidate.supersededBy === targetId
            || candidate.temporal.sameEventId === targetId
            || relate.some(key => candidate.temporal[key]?.includes(targetId))) {
            captureBefore(candidate);
          }
        }
      };
      let event = target;
      const requireBody = (fallback?: { title: string; summary: string }) => {
        const draft = {
          title: edit.title !== undefined ? edit.title : fallback?.title,
          summary: edit.summary !== undefined ? edit.summary : fallback?.summary,
        };
        if (!validEventMergeDraft(draft)) throw new Error('Event title (200 characters) and summary (12,000 characters) are required');
        return { title: draft.title.trim(), summary: draft.summary.trim() };
      };
      const refuseProtected = (card: EventCard, protectPinned = false) => {
        if (protectPinned && card.weight.pinned) {
          throw new Error(`Pinned Event is protected from automatic deletion or absorption: ${card.id}`);
        }
        if (this.listAllEvents().some(other => other.mergedFromEventIds?.includes(card.id))) {
          throw new Error(`Event is protected: ${card.id}`);
        }
      };
      const setSources = (card: EventCard, sourceIds: string[]) => {
        const isAgent = this.agentEvents.includes(card);
        const rawBlockIds = sourceIds.map(id => this.rawMessageLookup.get(id)?.block.id);
        const sealedBlockIds = [...new Set(rawBlockIds.filter((id): id is string => id !== undefined))];
        if (!sourceIds.length || sourceIds.some(id => !messages.has(id))) {
          throw new Error('Derived Events need visible evidence in sealed Blocks; open messages can still support experiences');
        }
        card.sourceMessageIds = sourceIds;
        if (sealedBlockIds.length > 0) card.sourceBlockId = sealedBlockIds[0]!;
        else if (isAgent) delete card.sourceBlockId;
        if (sealedBlockIds.length > 1) card.sourceBlockIds = sealedBlockIds;
        else delete card.sourceBlockIds;
      };
      if (edit.kind === 'create' || edit.kind === 'update') {
        const body = requireBody(target ? { title: target.title, summary: target.summary } : undefined);
        const temporal = normalizeEventTemporal(edit.temporal);
        if (temporal.sameEventId || temporal.participantNodeIds || relate.some(key => temporal[key]?.length)) {
          throw new Error('Keep existing relations when correcting text; use supersede for a real state change');
        }
        delete temporal.threadId;
        if (target) {
          refuseProtected(target, false);
          if (ids.length) {
            const threadId = target.temporal.threadId ?? this.blocks.find(block => block.id === target.sourceBlockId)?.threadId;
            if ((target.scope ?? 'session') === 'session' && ids.some(id => messages.get(id)?.threadId !== threadId)) {
              throw new Error('Session-scoped Events must cite only evidence from their own session');
            }
          }
          captureBefore(target);
          const old = target.temporal;
          Object.assign(target, body, { updatedAt: now, temporal: { ...old, ...temporal } });
          if (edit.status === 'active' && target.status === 'superseded') {
            const previousHolderId = target.supersededBy;
            target.status = 'active';
            target.supersededBy = null;
            target.weight.forcedCap = null;
            if (previousHolderId) {
              const holder = this.findEvent(previousHolderId);
              if (holder && holder.temporal.supersedesEventIds?.includes(target.id)) {
                captureBefore(holder);
                holder.temporal.supersedesEventIds = holder.temporal.supersedesEventIds.filter(id => id !== target.id);
                holder.updatedAt = now;
                affected.add(holder.id);
              }
            }
          }
          if (ids.length) setSources(target, ids);
        } else {
          if (!ids.length) throw new Error('Cite at least one visible raw message when creating an Event');
          const threadId = messages.get(ids[0]!)?.threadId;
          if ((edit.scope ?? 'session') === 'session' && ids.some(id => messages.get(id)?.threadId !== threadId)) {
            throw new Error('Session-scoped Events must cite only evidence from their own session');
          }
          const sealedBlock = this.rawMessageLookup.get(ids[0]!)?.block;
          if (sealedBlock && ids.every(id => this.rawMessageLookup.has(id))) {
            event = this.addEventInMemory({ ...body, sourceMessageIds: ids, sourceBlockId: sealedBlock.id,
              scope: edit.scope ?? 'session', temporal: { ...temporal, ...(threadId ? { threadId } : {}) } });
            setSources(event, ids);
          } else {
            const created: EventCard = {
              id: `event_${randomUUID()}`,
              title: body.title,
              summary: body.summary,
              tags: ['agent-recorded'],
              quotes: [],
              sourceMessageIds: ids,
              ...(sealedBlock ? { sourceBlockId: sealedBlock.id } : {}),
              temporal: normalizeEventTemporal({ ...temporal, ...(threadId ? { threadId } : {}) }),
              scope: edit.scope ?? 'session',
              criticality: 'routine',
              status: 'active',
              supersededBy: null,
              weight: { mentionCount: 1, lastAdoptedTurn: this.currentTurn, lastRetrievedAt: null, pinned: false, floorWeight: 0, forcedCap: null },
              createdAt: now,
              updatedAt: now,
            };
            this.agentEvents.push(created);
            event = created;
          }
        }
        affected.add(event!.id);
      } else if (edit.kind === 'delete') {
        refuseProtected(target!, true);
        if (!edit.reason?.trim()) {
          throw new Error('Explain why the Event is erroneous or redundant before deleting it');
        }
        captureBefore(target!);
        captureReferencing(target!.id);
        removed.add(target!.id);
        affected.add(target!.id);
      } else if (edit.kind === 'merge') {
        const keeper = target!;
        const body = requireBody({ title: keeper.title, summary: keeper.summary });
        refuseProtected(keeper, false);
        const mergeIds = [...new Set(edit.otherIds ?? [])].filter(id => id !== keeper.id);
        if (!mergeIds.length) throw new Error('Select at least one redundant Event');
        const duplicates = mergeIds.map(id => {
          const duplicate = this.dreamingVisibleEvent(run, id);
          refuseProtected(duplicate, true);
          return duplicate;
        });
        captureBefore(keeper);
        for (const duplicate of duplicates) {
          captureBefore(duplicate);
          captureReferencing(duplicate.id);
        }
        const union = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right])];
        const criticalities = ['routine', 'preference', 'identity', 'safety'] as const;
        const extraTemporal = edit.temporal ? normalizeEventTemporal(edit.temporal) : undefined;
        if (extraTemporal) delete extraTemporal.threadId;
        keeper.title = body.title;
        keeper.summary = body.summary;
        for (const duplicate of duplicates) {
          keeper.quotes = union(keeper.quotes, duplicate.quotes);
          keeper.tags = union(keeper.tags, duplicate.tags);
          keeper.sourceMessageIds = union(keeper.sourceMessageIds, duplicate.sourceMessageIds);
          const sealedBlocks = union(
            keeper.sourceBlockIds ?? (keeper.sourceBlockId ? [keeper.sourceBlockId] : []),
            duplicate.sourceBlockIds ?? (duplicate.sourceBlockId ? [duplicate.sourceBlockId] : []),
          );
          if (sealedBlocks.length > 0) keeper.sourceBlockId = sealedBlocks[0]!;
          if (sealedBlocks.length > 1) keeper.sourceBlockIds = sealedBlocks;
          else delete keeper.sourceBlockIds;
          keeper.criticality = criticalities[Math.max(criticalities.indexOf(keeper.criticality), criticalities.indexOf(duplicate.criticality))]!;
          const mergedTemporal = { ...duplicate.temporal, ...keeper.temporal };
          for (const key of ['happenedStart', 'happenedEnd', 'status', 'eventType', 'precision', 'basis', 'originalText'] as const) {
            const primary = keeper.temporal[key];
            const secondary = duplicate.temporal[key];
            if ((!primary || primary === 'unknown' || primary === 'other') && secondary && secondary !== 'unknown' && secondary !== 'other') {
              (mergedTemporal as Record<string, unknown>)[key] = secondary;
            }
          }
          for (const key of ['participants', 'participantNodeIds', ...relate] as const) {
            const values = union(keeper.temporal[key], duplicate.temporal[key]).filter(item => item !== keeper.id && item !== duplicate.id);
            if (values.length) mergedTemporal[key] = values;
            else delete mergedTemporal[key];
          }
          if (mergedTemporal.sameEventId === keeper.id || mergedTemporal.sameEventId === duplicate.id) delete mergedTemporal.sameEventId;
          keeper.temporal = mergedTemporal;
          keeper.weight.mentionCount = Math.max(keeper.weight.mentionCount, duplicate.weight.mentionCount);
          keeper.weight.lastAdoptedTurn = Math.max(keeper.weight.lastAdoptedTurn, duplicate.weight.lastAdoptedTurn);
          keeper.weight.floorWeight = Math.max(keeper.weight.floorWeight, duplicate.weight.floorWeight);
          for (const experience of this.experiences) {
            if (!experience.sourceEventIds.includes(duplicate.id)) continue;
            experience.sourceEventIds = [...new Set(experience.sourceEventIds.map(item => item === duplicate.id ? keeper.id : item))];
            experience.updatedAt = now;
          }
          redirects.set(duplicate.id, keeper.id);
          removed.add(duplicate.id);
          removedTitles.set(duplicate.id, duplicate.title);
          affected.add(duplicate.id);
        }
        if (extraTemporal) keeper.temporal = { ...keeper.temporal, ...extraTemporal };
        const archived = keeper.mergedFromEventIds?.filter(id => !removed.has(id)) ?? [];
        if (archived.length) keeper.mergedFromEventIds = archived;
        else delete keeper.mergedFromEventIds;
        keeper.updatedAt = now;
        affected.add(keeper.id);
      } else if (edit.kind === 'supersede') {
        const newer = target!;
        if (newer.status !== 'active' || !edit.reason?.trim()) throw new Error('Identify the active replacement and explain the change');
        const oldIds = [...new Set(edit.otherIds ?? [])].filter(id => id !== newer.id);
        const olds = oldIds.map(id => {
          const old = this.dreamingVisibleEvent(run, id);
          if (old.status !== 'active') throw new Error('Cannot replace this historical Event');
          const oldStart = old.temporal.happenedStart ? Date.parse(old.temporal.happenedStart) : Number.NaN;
          const newerStart = newer.temporal.happenedStart ? Date.parse(newer.temporal.happenedStart) : Number.NaN;
          if (Number.isFinite(oldStart) && Number.isFinite(newerStart) && oldStart > newerStart) {
            throw new Error('Replacement needs a later or equal supported timestamp');
          }
          return old;
        });
        if (!olds.length) throw new Error('Identify the earlier Event');
        captureBefore(newer);
        for (const old of olds) {
          captureBefore(old);
          old.status = 'superseded'; old.supersededBy = newer.id; old.updatedAt = now; old.weight.forcedCap = 0.1;
          if (old.temporal.conflictsWithEventIds?.includes(newer.id)) {
            old.temporal.conflictsWithEventIds = old.temporal.conflictsWithEventIds.filter(item => item !== newer.id);
          }
          newer.temporal.supersedesEventIds = [...new Set([...(newer.temporal.supersedesEventIds ?? []), old.id])];
          if (newer.temporal.conflictsWithEventIds?.includes(old.id)) {
            newer.temporal.conflictsWithEventIds = newer.temporal.conflictsWithEventIds.filter(item => item !== old.id);
          }
          affected.add(old.id);
        }
        newer.updatedAt = now;
        affected.add(newer.id);
      } else throw new Error('Unsupported Event operation');

      if (removed.size) {
        for (const id of removed) this.eventSearchCache.remove(id);
        replaceArray(this.events, this.events.filter(card => !removed.has(card.id)));
        replaceArray(this.agentEvents, this.agentEvents.filter(card => !removed.has(card.id)));
        for (const card of this.listAllEvents()) {
          const redirect = (id: string) => redirects.get(id) ?? (!removed.has(id) ? id : undefined);
          if (card.temporal.sameEventId && removed.has(card.temporal.sameEventId)) {
            const next = redirect(card.temporal.sameEventId);
            if (next && next !== card.id) card.temporal.sameEventId = next;
            else delete card.temporal.sameEventId;
            affected.add(card.id);
          }
          for (const key of relate) if (card.temporal[key]?.some(id => removed.has(id))) {
            card.temporal[key] = [...new Set(card.temporal[key]!.flatMap(id => redirect(id) ?? []).filter(id => id !== card.id))];
            affected.add(card.id);
          }
          if (card.supersededBy && removed.has(card.supersededBy)) {
            card.supersededBy = redirect(card.supersededBy) ?? null;
            if (card.status === 'superseded' && !card.supersededBy) { card.status = 'active'; card.weight.forcedCap = null; }
            affected.add(card.id);
          }
        }
        for (const receipt of this.usageReceipts.values()) receipt.eventIds = [...new Set(receipt.eventIds.flatMap(id => redirects.get(id) ?? (removed.has(id) ? [] : [id])))];
      }

      if (edit.kind !== 'supersede' && edit.kind !== 'create') {
        this.invalidateDreamingProjections(affected);
      }
      const experiencesToReview: string[] = [];
      for (const experience of this.experiences) {
        if ((edit.kind === 'update' || edit.kind === 'delete') && target && experience.sourceEventIds.includes(target.id)) {
          experience.status = 'needs-review';
          experience.updatedAt = now;
          if (removed.has(target.id)) experience.sourceEventIds = experience.sourceEventIds.filter(id => id !== target.id);
          experiencesToReview.push(experience.id);
        }
      }
      if (experiencesToReview.length) {
        const unit = run.units[run.cursor]!;
        unit.experienceIds = [...new Set([...(unit.experienceIds ?? []), ...experiencesToReview])];
      }
      const current = this.listAllEvents();
      this.topicDirectory.reconcileDreamingEvents(current, affected, redirects, now);
      const remaining = current.filter(card => affected.has(card.id) && (card.status === 'active' || card.status === 'superseded'));
      if (edit.kind !== 'supersede') {
        this.queueElementProjection(remaining.map(card => card.id));
        this.queueGraphProjection(remaining.map(card => card.id), 1_000);
      }
      for (const id of removed) delete run.discoveryVersions?.[`event:${id}`];
      for (const card of remaining) {
        (run.discoveryVersions ??= {})[`event:${card.id}`] = dreamingEventVersion(card);
        (run.readVersions ??= {})[`event:${card.id}`] = dreamingEventVersion(card);
      }
      const changeId = `chg_${randomUUID()}`;
      const existingSnapshots = this.topicDirectory.listDreamingSnapshots(run.id);
      const nextSeq = (existingSnapshots.reduce((max, item) => Math.max(max, item.seq), 0)) + 1;
      let primaryLabel = event?.title ?? target?.title ?? '';
      let primaryDetail: string | undefined;
      const primaryEventId = event?.id ?? target?.id ?? '';
      if (edit.kind === 'delete' && target) {
        primaryLabel = target.title;
        primaryDetail = edit.reason!.trim().slice(0, 400);
        recordDreamingChange(run, {
          deletedEvents: 1,
          items: [{ kind: 'event-delete', id: target.id, label: target.title, detail: primaryDetail, deleted: true, changeId, action: 'delete', runId: run.id, canRevert: true }],
        });
      } else if (edit.kind === 'merge' && target) {
        primaryLabel = target.title;
        primaryDetail = `合并 ${removed.size} 条重复记录。`;
        recordDreamingChange(run, {
          editedEvents: 1,
          deletedEvents: removed.size,
          items: [
            { kind: 'event-edit', id: target.id, label: target.title, detail: primaryDetail, changeId, action: 'merge', runId: run.id, canRevert: true },
            ...[...removedTitles].map(([id, label]) => ({ kind: 'event-delete' as const, id, label, detail: `合并到「${target.title}」。`, deleted: true, changeId, action: 'merge' as const, runId: run.id, canRevert: true })),
          ],
        });
      } else if ((edit.kind === 'create' || edit.kind === 'update' || edit.kind === 'supersede') && event) {
        primaryLabel = event.title;
        primaryDetail = edit.kind === 'create' ? `新建。${event.summary.slice(0, 220)}`
          : edit.kind === 'supersede' ? `标记为更新的记录。${edit.reason?.trim().slice(0, 220) ?? ''}`
          : [
              previousTitle !== event.title ? `原名「${previousTitle}」。` : '',
              previousSummary !== event.summary ? `摘要更新为：${event.summary.slice(0, 220)}` : '',
              edit.status === 'active' ? '已恢复为当前有效状态。' : '',
            ].join('') || '更新了事件的来源或属性。';
        recordDreamingChange(run, {
          editedEvents: 1,
          items: [{ kind: 'event-edit', id: event.id, label: event.title, detail: primaryDetail, changeId, action: edit.kind, runId: run.id, canRevert: true }],
        });
      }
      this.topicDirectory.recordDreamingSnapshot({
        changeId,
        runId: run.id,
        seq: nextSeq,
        action: edit.kind,
        primaryEventId,
        label: primaryLabel,
        ...(primaryDetail ? { detail: primaryDetail } : {}),
        beforeEvents: [...snapshotBefore.values()],
        createdEventIds: edit.kind === 'create' && event ? [event.id] : [],
        createdAt: now,
      });
      this.validateReferences();
      return {
        ...(event ? { id: event.id } : {}),
        saved: true,
        ...(experiencesToReview.length ? { experiencesToReview } : {}),
        ...(unreadSourceMessageIds.length ? {
          unreadSourceMessageIds,
          warning: `提醒：你尚未通过 dreaming_read(kind:"message") 完整查看以下原始消息的正文（${unreadSourceMessageIds.join(', ')}）。请按需读取正文核对事实，如有出入可用 dreaming_event(kind:"update") 修正。`,
        } : {}),
      };
    });
  }

  listDreamingSnapshots(runId?: string): DreamingEventRollbackRecord[] {
    return this.topicDirectory.listDreamingSnapshots(runId);
  }

  async revertDreamingEventChange(runId: string, changeId?: string): Promise<{
    runId: string;
    revertedCount: number;
    revertedChangeIds: string[];
    restoredEventIds: string[];
    removedEventIds: string[];
    alreadyReverted?: boolean;
  }> {
    return this.commitMutation(() => {
      const now = toUtc8Iso(this.now());
      const records = this.topicDirectory.listDreamingSnapshots(runId);
      const targets = (changeId ? records.filter(item => item.changeId === changeId) : records)
        .sort((left, right) => right.seq - left.seq);
      if (!targets.length) throw new Error('未找到可恢复的 Dreaming 快照记录');
      const pending = targets.filter(item => !item.revertedAt);
      if (!pending.length) {
        return { runId, revertedCount: 0, revertedChangeIds: [], restoredEventIds: [], removedEventIds: [], alreadyReverted: true };
      }
      const relate = ['beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds'] as const;
      const affected = new Set<string>();
      const restoredEventIds = new Set<string>();
      const removedEventIds = new Set<string>();
      for (const record of pending) {
        for (const createdId of record.createdEventIds) {
          this.eventSearchCache.remove(createdId);
          replaceArray(this.events, this.events.filter(card => card.id !== createdId));
          replaceArray(this.agentEvents, this.agentEvents.filter(card => card.id !== createdId));
          removedEventIds.add(createdId);
          affected.add(createdId);
        }
        for (const entry of record.beforeEvents) {
          const restored = structuredClone(entry.event);
          replaceArray(this.events, this.events.filter(card => card.id !== restored.id));
          replaceArray(this.agentEvents, this.agentEvents.filter(card => card.id !== restored.id));
          if (entry.pool === 'agentEvents') this.agentEvents.push(restored);
          else this.events.push(restored);
          restoredEventIds.add(restored.id);
          removedEventIds.delete(restored.id);
          affected.add(restored.id);
        }
      }
      if (removedEventIds.size) {
        for (const card of this.listAllEvents()) {
          if (card.temporal.sameEventId && removedEventIds.has(card.temporal.sameEventId)) {
            delete card.temporal.sameEventId;
            affected.add(card.id);
          }
          for (const key of relate) {
            if (card.temporal[key]?.some(id => removedEventIds.has(id))) {
              card.temporal[key] = card.temporal[key]!.filter(id => !removedEventIds.has(id));
              affected.add(card.id);
            }
          }
          if (card.supersededBy && removedEventIds.has(card.supersededBy)) {
            card.supersededBy = null;
            if (card.status === 'superseded') { card.status = 'active'; card.weight.forcedCap = null; }
            affected.add(card.id);
          }
        }
        for (const receipt of this.usageReceipts.values()) {
          receipt.eventIds = receipt.eventIds.filter(id => !removedEventIds.has(id));
        }
      }
      this.invalidateDreamingProjections(affected);
      const current = this.listAllEvents();
      this.topicDirectory.reconcileDreamingEvents(current, affected, new Map(), now);
      const liveRestored = current.filter(card => affected.has(card.id) && (card.status === 'active' || card.status === 'superseded')).map(card => card.id);
      if (liveRestored.length) {
        this.queueElementProjection(liveRestored);
        this.queueGraphProjection(liveRestored, 1_000);
      }
      const revertedChangeIds = pending.map(item => item.changeId);
      this.topicDirectory.markDreamingSnapshotReverted(runId, revertedChangeIds, now);
      this.validateReferences();
      return {
        runId,
        revertedCount: revertedChangeIds.length,
        revertedChangeIds,
        restoredEventIds: [...restoredEventIds],
        removedEventIds: [...removedEventIds],
      };
    });
  }

  private invalidateDreamingProjections(affected: Set<string>): void {
    this.ensureGraphLoaded();
    const keep = (ids: readonly string[]) => ids.filter(id => !affected.has(id));
    const graphRetry: string[] = [], elementRetry: string[] = [];
    for (const [id, job] of this.graphProjectionJobs) if (job.sourceEventIds.some(source => affected.has(source))) {
      const remaining = keep(job.sourceEventIds);
      if (remaining.length && job.status === 'completed') job.sourceEventIds = remaining;
      else { this.graphProjectionJobs.delete(id); for (const item of remaining) graphRetry.push(item); }
    }
    for (const [id, job] of this.elementProjectionJobs) if (job.sourceEventIds.some(source => affected.has(source))) {
      const remaining = keep(job.sourceEventIds);
      if (remaining.length && job.status === 'completed') job.sourceEventIds = remaining;
      else { this.elementProjectionJobs.delete(id); for (const item of remaining) elementRetry.push(item); }
    }
    for (const element of this.elements) {
      if (!element.sourceEventIds.some(id => affected.has(id))
        && !element.facts.some(fact => fact.sourceEventIds.some(id => affected.has(id)))) continue;
      element.sourceEventIds = keep(element.sourceEventIds);
      element.facts = element.facts.flatMap(fact => {
        const sourceEventIds = keep(fact.sourceEventIds);
        return sourceEventIds.length ? [{ ...fact, sourceEventIds }] : [];
      });
      const sources = new Set(element.sourceEventIds.flatMap(id => this.findEvent(id)?.sourceMessageIds ?? []));
      element.sourceMessageIds = element.sourceMessageIds.filter(id => sources.has(id));
      const current = [...element.facts].reverse().find(fact => fact.mode === 'state' && fact.status === 'active');
      element.currentState = current ? [current.value].flat().join('、') : '';
    }
    for (const node of this.graphNodes) {
      node.sourceEventIds = keep(node.sourceEventIds);
      node.facts = node.facts.flatMap(fact => {
        const sourceEventIds = keep(fact.sourceEventIds);
        return sourceEventIds.length ? [{ ...fact, sourceEventIds }] : [];
      });
      const metadata = node.metadataProvenance;
      if (metadata) {
        if (metadata.name) metadata.name = keep(metadata.name);
        for (const key of ['aliases', 'tags'] as const) if (metadata[key]) {
          metadata[key] = metadata[key]!.flatMap(entry => {
            const sourceEventIds = keep(entry.sourceEventIds);
            return sourceEventIds.length ? [{ ...entry, sourceEventIds }] : [];
          });
          node[key] = metadata[key]!.map(entry => entry.value);
        }
      } else if (node.sourceEventIds.length === 0) {
        node.aliases = []; delete node.tags;
      }
    }
    for (const edge of this.graphEdges) edge.sourceEventIds = keep(edge.sourceEventIds);
    replaceArray(this.graphEdges, this.graphEdges.filter(edge => edge.sourceEventIds.length));
    const linked = new Set(this.graphEdges.flatMap(edge => [edge.fromNodeId, edge.toNodeId]));
    replaceArray(this.graphNodes, this.graphNodes.filter(node => node.sourceEventIds.length || node.facts.length || linked.has(node.id)));
    replaceArray(this.elements, this.elements.filter(element => element.sourceEventIds.length || element.facts.length));
    const nodeIds = new Set(this.graphNodes.map(node => node.id));
    for (const event of this.listAllEvents()) if (event.temporal.participantNodeIds) {
      event.temporal.participantNodeIds = event.temporal.participantNodeIds.filter(id => nodeIds.has(id));
    }
    const edgeIds = new Set(this.graphEdges.map(edge => edge.id));
    for (const job of this.graphProjectionJobs.values()) {
      job.edgeIds = job.edgeIds.filter(id => edgeIds.has(id));
      job.nodeIds = job.nodeIds.filter(id => nodeIds.has(id));
    }
    const elementIds = new Set(this.elements.map(element => element.id));
    for (const job of this.elementProjectionJobs.values()) job.elementIds = job.elementIds.filter(id => elementIds.has(id));
    for (const receipt of this.usageReceipts.values()) receipt.elementIds = receipt.elementIds.filter(id => elementIds.has(id));
    this.queueGraphProjection(graphRetry, 1_000);
    this.queueElementProjection(elementRetry);
  }

  async editDreamingExperience(claim: DreamingClaim, edit: DreamingExperienceEdit): Promise<DreamingEditResult> {
    return this.editDreaming(claim, ['experience', edit], (run, now) => {
      const byId = (id: string | undefined) => {
        const item = this.listExperiences(true).find(item => item.id === id);
        if (!item) throw new Error(`Experience not found: ${id ?? ''}`);
        return item;
      };
      const old = edit.kind === 'create' ? undefined : byId(edit.id);
      const merged = edit.kind === 'merge' ? [...new Set(edit.otherIds ?? [])].map(byId) : [];
      if (edit.kind === 'merge' && (!merged.length || merged.some(item => item.id === old?.id))) {
        throw new Error('Choose redundant experiences in the same scope');
      }
      if (edit.kind === 'delete') {
        this.experiences.splice(this.experiences.findIndex(item => item.id === old!.id), 1);
        return { id: old!.id, saved: true };
      }
      if (!['create', 'update', 'merge'].includes(edit.kind) || !edit.title?.trim() || !edit.content?.trim()) throw new Error('Experience title and Markdown content are required');
      if (!old && this.experiences.some(item => normalizeSearchText(item.title) === normalizeSearchText(edit.title!))) throw new Error('This experience title already exists; read and update it');
      const proposedMessages = [...new Set(edit.sourceMessageIds ?? [])];
      const proposedEvents = [...new Set(edit.sourceEventIds ?? [])];
      const reviewing = old?.status === 'needs-review' || merged.some(item => item.status === 'needs-review');
      if (reviewing && !proposedMessages.length && !proposedEvents.length) {
        throw new Error('Read and cite current evidence before restoring a pending experience');
      }
      const visibleMap = this.dreamingVisibleMessages(proposedMessages);
      const rawFromEvents = proposedEvents.flatMap(id => this.dreamingVisibleEvent(run, id).sourceMessageIds);
      const inherited = [old, ...merged].filter(item => item?.status === 'active');
      const sourceMessageIds = [...new Set([...proposedMessages, ...rawFromEvents, ...inherited.flatMap(item => item!.sourceMessageIds)])];
      const sourceEventIds = [...new Set([...proposedEvents, ...inherited.flatMap(item => item!.sourceEventIds)])];
      const visible = new Set(visibleMap.keys());
      if (!sourceMessageIds.length || sourceMessageIds.some(id => !visible.has(id))) throw new Error('An experience needs available original evidence');
      const scopes: MemoryScope[] = ['session', 'project', 'user'];
      const mergedScope = [old, ...merged].filter((item): item is NonNullable<typeof item> => Boolean(item))
        .reduce<MemoryScope>((acc, item) => scopes[Math.max(scopes.indexOf(acc), scopes.indexOf(item.scope))]!, old?.scope ?? 'session');
      const scope = edit.scope ?? (edit.kind === 'merge' ? mergedScope : old?.scope ?? 'session');
      if (scope === 'session' && new Set(sourceMessageIds.map(id =>
        (this.rawMessageLookup.get(id)?.message ?? this.openTail.find(message => message.id === id))?.threadId)).size !== 1) {
        throw new Error('Session-scoped experiences must cite a single session');
      }
      const stored = { id: old?.id ?? `exp_${randomUUID()}`, title: edit.title.trim(), content: edit.content.trim(),
        scope, status: 'active' as const, sourceMessageIds, sourceEventIds,
        createdAt: old?.createdAt ?? now, updatedAt: now };
      const remove = new Set([old?.id, ...merged.map(item => item.id)]);
      replaceArray(this.experiences, [...this.experiences.filter(item => !remove.has(item.id)), stored]);
      run.searchedExperiences = false;
      recordDreamingChange(run, { experiences: 1, items: [{ kind: 'experience', id: stored.id, label: stored.title }] });
      return { id: stored.id, saved: true };
    });
  }

  listTopicProjectionJobs(): readonly TopicProjectionJob[] {
    return this.topicDirectory.jobs();
  }

  hasPendingTopicWork(mode: TopicProjectionMode = 'all'): boolean {
    return this.topicDirectory.hasPending(this.listAllEvents(), this.now().getTime(), mode);
  }

  getTopicBootstrapState(): TopicBootstrapState | null {
    return this.topicDirectory.bootstrap();
  }

  async claimNextTopicProjection(mode: TopicProjectionMode = 'all', jobId?: string): Promise<TopicProjectionContext | null> {
    await this.refreshExpiredDerivationLeases();
    if (!this.hasPendingTopicWork(mode)) return null;
    return this.commitMutation(() => this.topicDirectory.claim(this.listAllEvents(), toUtc8Iso(this.now()), mode, jobId));
  }

  async completeTopicProjection(jobId: string, result: TopicProjectionResult, claim?: { id: string; owner: string; epoch: number }): Promise<{ topicIds: string[] }> {
    return this.commitMutation(() => this.topicDirectory.complete(jobId, result, this.listAllEvents(), toUtc8Iso(this.now()), claim));
  }

  /** Keep the existing Topic attempt leased for the duration of its model work. */
  async runTopicProjectionModel(jobId: string, operation: () => Promise<TopicProjectionResult>): Promise<TopicProjectionResult> {
    return this.withDerivationLease('topic', jobId, operation);
  }

  async failTopicProjection(jobId: string, error: unknown, claim?: { id: string; owner: string; epoch: number }): Promise<void> {
    await this.commitMutation(() => this.topicDirectory.fail(jobId, error, toUtc8Iso(this.now()), claim));
  }

  /** Queue only this exhausted, still-current input for a new bounded cycle. */
  async retryTopicProjection(jobId: string, singleAttempt = false): Promise<{ jobId: string; status: 'pending' }> {
    return this.commitMutation(() => this.topicDirectory.retry(jobId, this.listAllEvents(), toUtc8Iso(this.now()), singleAttempt));
  }

  async retryAndClaimTopicProjection(jobId: string, claim?: { id: string; owner: string; epoch: number }): Promise<TopicProjectionContext> {
    return this.commitMutation(() => {
      const events = this.listAllEvents();
      const now = toUtc8Iso(this.now());
      const queued = this.topicDirectory.retry(jobId, events, now, true);
      const claimed = this.topicDirectory.claim(events, now, 'all', queued.jobId, claim);
      if (!claimed) throw new Error('Topic recovery could not claim its queued job');
      return claimed;
    });
  }

  /** Reload durable changes from another worker without creating a write or receipt. */
  async refreshFromStorage(): Promise<void> {
    await this.reloadFromStorage();
  }

  listUsageReceipts(): readonly UsageReceipt[] {
    return [...this.usageReceipts.values()];
  }

  listSuccessfulModelResponses(): readonly SuccessfulModelResponse[] {
    return this.successfulModelResponses;
  }

  listExternalMemoryImportJobs(): readonly ExternalMemoryImportJob[] {
    return [...this.externalMemoryImportJobs.values()].map((job) => structuredClone(job));
  }

  async recordSuccessfulModelResponses(responses: readonly SuccessfulModelResponse[]): Promise<void> {
    if (responses.length === 0) return;
    await this.commitMutation(() => {
      for (const response of responses) {
        if (this.successfulModelResponses.some(({ id }) => id === response.id)) continue;
        this.successfulModelResponses.push(structuredClone(response));
      }
      if (this.successfulModelResponses.length > 5) {
        this.successfulModelResponses.splice(0, this.successfulModelResponses.length - 5);
      }
    });
  }

  private touchLru(lru: Set<string>, id: string): void {
    lru.delete(id);
    lru.add(id);
  }

  private attachDeferredProperty<T extends object, K extends keyof T>(
    target: T, field: K, hydrate: () => void, staleError: string,
  ): void {
    const load = () => {
      hydrate();
      if (Object.getOwnPropertyDescriptor(target, field)?.get) throw new Error(staleError);
    };
    Object.defineProperty(target, field, {
      configurable: true, enumerable: true,
      get: () => { load(); return target[field]; },
      set: (value: T[K]) => {
        load(); // Establish the persisted baseline before replacing even an optional property.
        if (value === undefined && field === 'toolCalls') delete target[field];
        else target[field] = value;
      },
    });
  }

  private attachDeferredBlockGetters(block: MemoryBlock): void {
    for (const field of ['l3Condensed', 'l4Readable'] as const) {
      this.attachDeferredProperty(block, field, () => this.hydrateBlockPayloads([block.id]), `Stale deferred block reference: ${block.id}`);
    }
  }

  private attachDeferredMessageGetter(message: RawMessage, field: 'content' | 'toolCalls'): void {
    this.attachDeferredProperty(message, field, () => {
      if (field === 'content') this.hydrateMessageContents([message.id]);
      else this.hydrateMessageToolCalls([message.id]);
    }, `Stale deferred message reference: ${message.id}`);
  }

  private setDeferredPayloads(blockIds: readonly string[], messageIds: readonly string[], contentIds: readonly string[] = []): void {
    if ((blockIds.length && !this.storage?.loadBlockPayloads) || (messageIds.length && !this.storage?.loadMessageToolCalls)
      || (contentIds.length && !this.storage?.loadMessageContents)) {
      throw new Error('Storage returned deferred payloads without a hydration method');
    }
    this.deferredBlockPayloadIds.clear();
    for (const id of blockIds) this.deferredBlockPayloadIds.add(id);
    this.deferredToolCallMessageIds.clear();
    for (const id of messageIds) this.deferredToolCallMessageIds.add(id);
    this.deferredContentMessageIds.clear();
    for (const id of contentIds) this.deferredContentMessageIds.add(id);
    for (const block of this.blocks) {
      if (this.deferredBlockPayloadIds.has(block.id)) this.attachDeferredBlockGetters(block);
    }
    for (const id of messageIds) {
      const entry = this.rawMessageLookup.get(id);
      if (entry) this.attachDeferredMessageGetter(entry.message, 'toolCalls');
    }
    for (const id of contentIds) {
      const entry = this.rawMessageLookup.get(id);
      if (entry) this.attachDeferredMessageGetter(entry.message, 'content');
    }
    // A failed transaction may have hydrated these fields in the committed baseline.
    // Restore the same projection as the live getters without losing unrelated dirty edits.
    for (const block of this.committedMetadata?.blocks ?? []) {
      if (this.deferredBlockPayloadIds.has(block.id)) block.l3Condensed = block.l4Readable = '';
      for (const message of block.l5Raw) {
        if (this.deferredToolCallMessageIds.has(message.id)) delete message.toolCalls;
        if (this.deferredContentMessageIds.has(message.id)) message.content = '';
      }
    }
    this.registerCommittedReadyPayloads();
    this.evictColdPayloads();
  }

  private registerCommittedReadyPayloads(): void {
    for (const block of this.blocks) {
      if (block.processingStatus !== 'ready') continue;
      if (this.storage?.loadBlockPayloads && !this.deferredBlockPayloadIds.has(block.id)) this.hydratedBlockPayloadLru.add(block.id);
      for (const message of block.l5Raw) {
        if (this.storage?.loadMessageToolCalls && !this.deferredToolCallMessageIds.has(message.id) && message.toolCalls) {
          this.hydratedToolCallMessageLru.add(message.id);
        }
        if (this.storage?.loadMessageContents && !this.deferredContentMessageIds.has(message.id) && message.content) {
          this.hydratedContentMessageLru.add(message.id);
        }
      }
    }
  }

  /** Defer only payloads reproducible from storage. Dirty values stay resident until committed. */
  evictColdPayloads(protect?: {
    blockIds?: ReadonlySet<string>; toolCallMessageIds?: ReadonlySet<string>; contentMessageIds?: ReadonlySet<string>;
  }): { blocks: number; toolCalls: number; contents: number } {
    const evicted = { blocks: 0, toolCalls: 0, contents: 0 };
    if (this.mutationDepth || !this.committedMetadata) return evicted;
    if (this.hydratedBlockPayloadLru.size > this.maxHydratedBlockPayloads) {
      const live = new Map(this.blocks.map(block => [block.id, block]));
      const baseline = new Map(this.committedMetadata.blocks.map(block => [block.id, block]));
      for (const id of this.hydratedBlockPayloadLru) {
        if (this.hydratedBlockPayloadLru.size <= this.maxHydratedBlockPayloads) break;
        if (protect?.blockIds?.has(id)) continue;
        const block = live.get(id);
        const old = baseline.get(id);
        if (block?.processingStatus === 'ready' && old) {
          if (block.l3Condensed !== old.l3Condensed || block.l4Readable !== old.l4Readable) continue;
          this.attachDeferredBlockGetters(block);
          this.deferredBlockPayloadIds.add(id);
          old.l3Condensed = old.l4Readable = '';
          evicted.blocks++;
        }
        this.hydratedBlockPayloadLru.delete(id);
      }
    }
    if (this.hydratedToolCallMessageLru.size <= this.maxHydratedMessagePayloads
      && this.hydratedContentMessageLru.size <= this.maxHydratedMessagePayloads) return evicted;
    const baseline = new Map<string, RawMessage>();
    for (const block of this.committedMetadata.blocks) for (const message of block.l5Raw) baseline.set(message.id, message);
    for (const [field, lru, deferred, protectedIds] of [
      ['content', this.hydratedContentMessageLru, this.deferredContentMessageIds, protect?.contentMessageIds],
      ['toolCalls', this.hydratedToolCallMessageLru, this.deferredToolCallMessageIds, protect?.toolCallMessageIds],
    ] as const) {
      for (const id of lru) {
        if (lru.size <= this.maxHydratedMessagePayloads) break;
        if (protectedIds?.has(id) || this.pendingRawUpserts.has(id) || this.pendingRawDeletes.has(id)) continue;
        const entry = this.rawMessageLookup.get(id);
        const old = baseline.get(id);
        if (entry?.block.processingStatus === 'ready' && old && entry.message[field]) {
          if (entry.message[field] !== old[field]) continue;
          this.attachDeferredMessageGetter(entry.message, field);
          deferred.add(id);
          if (field === 'content') { old.content = ''; evicted.contents++; }
          else { delete old.toolCalls; evicted.toolCalls++; }
        }
        lru.delete(id);
      }
    }
    return evicted;
  }

  private hydrationBaselines(extra: readonly StrataGateSnapshot[] = []): StrataGateSnapshot[] {
    const snapshots = new Set(extra);
    if (this.activeMutationBefore) snapshots.add(this.activeMutationBefore);
    if (this.committedMetadata) snapshots.add(this.committedMetadata);
    if (this.savingMetadata) snapshots.add(this.savingMetadata);
    return [...snapshots];
  }

  private ensureGraphLoaded(extraSnapshots?: readonly StrataGateSnapshot[]): void {
    if (!this.deferredGraph || !this.storage?.loadGraphState || !this.namespace) return;
    const loaded = this.storage.loadGraphState(this.namespace);
    replaceArray(this.graphNodes, loaded.graphNodes);
    replaceArray(this.graphEdges, loaded.graphEdges);
    replaceArray(this.elements, loaded.elements);
    this.graphProjectionJobs.clear();
    for (const job of loaded.graphProjectionJobs) this.graphProjectionJobs.set(job.id, job);
    this.elementProjectionJobs.clear();
    for (const job of loaded.elementProjectionJobs) this.elementProjectionJobs.set(job.id, job);
    for (const snapshot of this.hydrationBaselines(extraSnapshots)) Object.assign(snapshot, structuredClone(loaded));
    this.deferredGraph = false;
  }

  private hydrateBlockPayloads(blockIds: readonly string[], extraSnapshots?: readonly StrataGateSnapshot[], allowEvict = true): void {
    for (const id of blockIds) {
      if (this.hydratedBlockPayloadLru.has(id)) this.touchLru(this.hydratedBlockPayloadLru, id);
    }
    if (this.deferredBlockPayloadIds.size === 0 || !this.storage?.loadBlockPayloads || !this.namespace) return;
    const needed: string[] = [];
    for (const id of blockIds) {
      if (this.deferredBlockPayloadIds.has(id)) needed.push(id);
    }
    if (needed.length === 0) return;
    const payloads = this.storage.loadBlockPayloads(this.namespace, needed);
    for (const id of needed) if (!payloads.has(id)) throw new Error(`Missing deferred block payload: ${id}`);
    const byId = new Map(this.blocks.map((block) => [block.id, block]));
    const snapMaps = this.hydrationBaselines(extraSnapshots).map((snap) => new Map(snap.blocks.map((block) => [block.id, block])));
    for (const id of needed) {
      const payload = payloads.get(id);
      const live = byId.get(id);
      const l3 = payload?.l3Condensed ?? '';
      const l4 = payload?.l4Readable ?? '';
      if (live) {
        Object.defineProperty(live, 'l3Condensed', { value: l3, writable: true, enumerable: true, configurable: true });
        Object.defineProperty(live, 'l4Readable', { value: l4, writable: true, enumerable: true, configurable: true });
      }
      if (payload) {
        for (const map of snapMaps) {
          const copy = map.get(id);
          if (copy) {
            copy.l3Condensed = l3;
            copy.l4Readable = l4;
          }
        }
      }
      this.deferredBlockPayloadIds.delete(id);
      this.touchLru(this.hydratedBlockPayloadLru, id);
    }
    if (allowEvict && this.mutationDepth === 0 && this.hydratedBlockPayloadLru.size > this.maxHydratedBlockPayloads) {
      this.evictColdPayloads({ blockIds: new Set(blockIds) });
    }
  }

  private hydrateMessageToolCalls(messageIds: readonly string[], extraSnapshots?: readonly StrataGateSnapshot[], allowEvict = true): void {
    for (const id of messageIds) {
      if (this.hydratedToolCallMessageLru.has(id)) this.touchLru(this.hydratedToolCallMessageLru, id);
    }
    if (this.deferredToolCallMessageIds.size === 0 || !this.storage?.loadMessageToolCalls || !this.namespace) return;
    const needed: string[] = [];
    for (const id of messageIds) {
      if (this.deferredToolCallMessageIds.has(id)) needed.push(id);
    }
    if (needed.length === 0) return;
    const tools = this.storage.loadMessageToolCalls(this.namespace, needed);
    for (const id of needed) if (!tools.has(id)) throw new Error(`Missing deferred tool calls: ${id}`);
    const snapMaps = this.hydrationBaselines(extraSnapshots).map((snap) => {
      const map = new Map<string, RawMessage>();
      for (const block of snap.blocks) {
        for (const message of block.l5Raw) map.set(message.id, message);
      }
      return map;
    });
    for (const id of needed) {
      const toolCalls = tools.get(id);
      const entry = this.rawMessageLookup.get(id);
      if (entry) {
        if (toolCalls) {
          Object.defineProperty(entry.message, 'toolCalls', { value: toolCalls, writable: true, enumerable: true, configurable: true });
          captureRawMessage(entry.message);
          for (const map of snapMaps) {
            const copy = map.get(id);
            if (copy && entry.message.toolCalls) copy.toolCalls = entry.message.toolCalls;
          }
          this.touchLru(this.hydratedToolCallMessageLru, id);
        } else {
          delete entry.message.toolCalls;
        }
      }
      this.deferredToolCallMessageIds.delete(id);
    }
    if (allowEvict && this.mutationDepth === 0 && this.hydratedToolCallMessageLru.size > this.maxHydratedMessagePayloads) {
      this.evictColdPayloads({ toolCallMessageIds: new Set(messageIds) });
    }
  }

  private hydrateMessageContents(messageIds: readonly string[], extraSnapshots?: readonly StrataGateSnapshot[], allowEvict = true): void {
    for (const id of messageIds) {
      if (this.hydratedContentMessageLru.has(id)) this.touchLru(this.hydratedContentMessageLru, id);
    }
    if (this.deferredContentMessageIds.size === 0 || !this.storage?.loadMessageContents || !this.namespace) return;
    const needed: string[] = [];
    for (const id of messageIds) {
      if (this.deferredContentMessageIds.has(id)) needed.push(id);
    }
    if (needed.length === 0) return;
    const contents = this.storage.loadMessageContents(this.namespace, needed);
    for (const id of needed) if (!contents.has(id)) throw new Error(`Missing deferred message content: ${id}`);
    const snapMaps = this.hydrationBaselines(extraSnapshots).map((snap) => {
      const map = new Map<string, RawMessage>();
      for (const block of snap.blocks) {
        for (const message of block.l5Raw) map.set(message.id, message);
      }
      return map;
    });
    for (const id of needed) {
      const content = contents.get(id) ?? '';
      const entry = this.rawMessageLookup.get(id);
      if (entry) {
        Object.defineProperty(entry.message, 'content', { value: content, writable: true, enumerable: true, configurable: true });
        for (const map of snapMaps) {
          const copy = map.get(id);
          if (copy) copy.content = content;
        }
        if (content.length > 0) this.touchLru(this.hydratedContentMessageLru, id);
      }
      this.deferredContentMessageIds.delete(id);
    }
    if (allowEvict && this.mutationDepth === 0 && this.hydratedContentMessageLru.size > this.maxHydratedMessagePayloads) {
      this.evictColdPayloads({ contentMessageIds: new Set(messageIds) });
    }
  }

  private hydrateAllDeferredPayloads(extraSnapshots?: readonly StrataGateSnapshot[]): void {
    if (this.deferredBlockPayloadIds.size > 0) {
      this.hydrateBlockPayloads([...this.deferredBlockPayloadIds], extraSnapshots, false);
    }
    if (this.deferredToolCallMessageIds.size > 0) {
      this.hydrateMessageToolCalls([...this.deferredToolCallMessageIds], extraSnapshots, false);
    }
    if (this.deferredContentMessageIds.size > 0) {
      this.hydrateMessageContents([...this.deferredContentMessageIds], extraSnapshots, false);
    }
  }

  /** Hydrate deferred L3/L4, content, and tool-call payloads for a single block on demand. */
  hydrateBlock(id: string): MemoryBlock | undefined {
    const block = this.blocks.find((candidate) => candidate.id === id);
    if (!block) return undefined;
    const messageIds = block.l5Raw.map(message => message.id);
    this.hydrateBlockPayloads([id], undefined, false);
    this.hydrateMessageContents(messageIds, undefined, false);
    this.hydrateMessageToolCalls(messageIds, undefined, false);
    const protectedMessages = new Set(messageIds);
    this.evictColdPayloads({ blockIds: new Set([id]), contentMessageIds: protectedMessages, toolCallMessageIds: protectedMessages });
    return block;
  }

  /** Hydrate deferred content and tool-call payloads for specific message IDs on demand. */
  hydrateMessages(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.hydrateMessageContents(ids, undefined, false);
    this.hydrateMessageToolCalls(ids, undefined, false);
    const protectedIds = new Set(ids);
    this.evictColdPayloads({ contentMessageIds: protectedIds, toolCallMessageIds: protectedIds });
  }

  exportSnapshot(): StrataGateSnapshot {
    this.ensureGraphLoaded();
    try {
      this.hydrateAllDeferredPayloads();
      return cloneSnapshot({ ...this.snapshotView(), memoryTopicState: this.topicDirectory.snapshot(this.listAllEvents()) });
    } finally {
      this.evictColdPayloads();
    }
  }

  private canReuseCommittedTopicState(): boolean {
    return Boolean(this.committedMetadata?.memoryTopicState)
      && this.topicDirectory.revision === this.committedTopicRevision
      && !this.topicDirectory.peekState().jobs.some((job) => job.status === 'running');
  }

  /** Internal view for the serialized mutation queue; never returned to integrations. */
  private snapshotView(includeTopics = true): StrataGateSnapshot {
    return {
      schemaVersion: STRATAGATE_STORAGE_SCHEMA_VERSION,
      currentTurn: this.currentTurn,
      blockTurnSize: this.blockTurnSize,
      blockDecayLambda: this.blockDecayLambda,
      eventDecayLambda: this.eventDecayLambda,
      graphEnabled: this.graphEnabledValue,
      graphEpoch: this.graphEpoch,
      graphBackfillEventIds: this.graphApprovedEventIds,
      openTail: this.openTail,
      blocks: this.blocks,
      summaryJobs: [...this.summaryJobs.values()],
      events: this.events,
      agentEvents: this.agentEvents,
      graphNodes: this.graphNodes,
      graphEdges: this.graphEdges,
      graphProjectionJobs: [...this.graphProjectionJobs.values()],
      elements: this.elements,
      extractionJobs: [...this.extractionJobs.values()],
      elementProjectionJobs: [...this.elementProjectionJobs.values()],
      usageReceipts: [...this.usageReceipts.values()],
      ingestionReceipts: [...this.ingestionReceipts.values()],
      externalMemoryImportJobs: [...this.externalMemoryImportJobs.values()],
      experiences: this.experiences,
      successfulModelResponses: this.successfulModelResponses,
      memoryTopicState: includeTopics
        ? (this.canReuseCommittedTopicState() ? this.committedMetadata!.memoryTopicState! : this.topicDirectory.peekState())
        : this.committedMetadata?.memoryTopicState ?? { topics: [], jobs: [], projectedVersions: {} },
    };
  }

  hasIngestionReceipt(receiptId: string): boolean {
    return this.ingestionReceipts.has(receiptId.trim());
  }

  async appendTurn(input: TurnInput, options: AppendTurnOptions = {}): Promise<AppendTurnResult> {
    const receiptId = input.receiptId?.trim();
    if (input.receiptId !== undefined && !receiptId) {
      throw new TypeError('Turn receiptId must not be empty');
    }
    const threadId = input.threadId?.trim();
    if (input.threadId !== undefined && !threadId) {
      throw new TypeError('Turn threadId must not be empty');
    }
    const createdAt = toUtc8Iso(input.createdAt ?? this.now());
    const requestedUserMessageId = input.userMessageId?.trim();
    if (input.userMessageId !== undefined && !requestedUserMessageId) {
      throw new TypeError('Turn userMessageId must not be empty');
    }
    const existingUserMessage = requestedUserMessageId
      ? this.openTail.find((message) => message.id === requestedUserMessageId && message.role === 'user')
      : undefined;
    if (existingUserMessage && existingUserMessage.threadId !== threadId) {
      throw new Error(`Reserved user message ${requestedUserMessageId} does not match the appended turn`);
    }
    const userMessage: RawMessage = existingUserMessage ?? {
      id: requestedUserMessageId ?? this.idFactory('msg'),
      role: 'user',
      content: input.user,
      createdAt,
      ...(threadId ? { threadId } : {}),
      ...(input.userToolCalls ? { toolCalls: structuredClone(input.userToolCalls) } : {}),
    };
    const assistantMessage: RawMessage = {
      id: this.idFactory('msg'),
      role: 'assistant',
      content: input.assistant,
      createdAt,
      ...(threadId ? { threadId } : {}),
      ...(input.assistantToolCalls ? { toolCalls: structuredClone(input.assistantToolCalls) } : {}),
    };
    const messagesToAppend = existingUserMessage ? [assistantMessage] : [userMessage, assistantMessage];
    const placeTurnMessages = (tail: RawMessage[], capture: boolean): void => {
      const assistant = capture ? captureRawMessage(assistantMessage) : assistantMessage;
      if (!existingUserMessage) {
        tail.push(capture ? captureRawMessage(userMessage) : userMessage, assistant);
        return;
      }
      // A later reservation may already sit behind this user message. The
      // assistant belongs to this turn, immediately after its user message.
      const index = tail.findIndex((message) => message.id === existingUserMessage.id);
      if (index < 0) tail.push(assistant);
      else tail.splice(index + 1, 0, assistant);
    };
    const reservedContentChanged = existingUserMessage !== undefined && existingUserMessage.content !== input.user;
    const appendInMemory = (): boolean => {
      if (receiptId && this.ingestionReceipts.has(receiptId)) return false;
      if (existingUserMessage) {
        // The host can append more user content after a memory tool has run.
        // Keep the reserved identity, but publish the complete turn text when
        // its assistant reply arrives.
        existingUserMessage.content = input.user;
        if (input.userToolCalls !== undefined) existingUserMessage.toolCalls = structuredClone(input.userToolCalls);
      }
      this.currentTurn += 1;
      placeTurnMessages(this.openTail, false);
      if (receiptId) this.ingestionReceipts.set(receiptId, { id: receiptId, createdAt });
      return true;
    };
    const appended = this.storage?.commitRecords ? await this.withMutationQueue(async () => {
      const reservedIsLast = !existingUserMessage || this.openTail.at(-1)?.id === existingUserMessage.id;
      if (this.hasPendingRecordChanges() || !reservedIsLast || reservedContentChanged) return this.applyMutation(appendInMemory);
      if (receiptId && this.ingestionReceipts.has(receiptId)) return false;
      const receipt = receiptId ? { id: receiptId, createdAt } : undefined;
      const committed = await this.storage!.commitRecords!(this.namespace!, this.revision, {
        kind: 'append', messages: messagesToAppend, updatedAt: createdAt, ...(receipt ? { receipt } : {}),
      });
      if (committed.changed) {
        this.currentTurn += 1;
        placeTurnMessages(this.openTail, false);
        if (receipt) this.ingestionReceipts.set(receipt.id, receipt);
        const baseline = this.committedMetadata!;
        baseline.currentTurn = this.currentTurn;
        placeTurnMessages(baseline.openTail, true);
        if (receipt) baseline.ingestionReceipts.push(structuredClone(receipt));
      }
      this.revision = committed.revision;
      return committed.changed;
    }) : await this.commitMutation(appendInMemory);
    if (!appended) return { sealedBlock: null, readyBlocks: [], extractedEvents: [], projectedElements: [] };
    if (options.deferProcessing === true) {
      return { sealedBlock: null, readyBlocks: [], extractedEvents: [], projectedElements: [] };
    }

    if (this.completeOpenUserCount(threadId) < this.blockTurnSize) {
      const projectedElements = await this.projectEligibleElements() ?? [];
      await this.projectEligibleGraph();
      return { sealedBlock: null, readyBlocks: [], extractedEvents: [], projectedElements };
    }

    const sealedBlock = await this.sealOpenTail(threadId);
    if (options.deferDerivation === true) {
      return { sealedBlock, readyBlocks: [], extractedEvents: [], projectedElements: [] };
    }
    const beforeReady = sealedBlock.processingStatus === 'ready';
    const extractedEvents = await this.processBlock(sealedBlock, { retryFailed: false });
    const currentBlock = this.blocks.find((candidate) => candidate.id === sealedBlock.id);
    const readyBlocks = !beforeReady && currentBlock?.processingStatus === 'ready' ? [currentBlock] : [];
    const projectedElements = await this.projectEligibleElements() ?? [];
    await this.projectEligibleGraph();
    return { sealedBlock: currentBlock ?? sealedBlock, readyBlocks, extractedEvents, projectedElements };
  }

  /**
   * Persist the current user message before a tool call needs to cite it.
   * The message stays in the open tail but does not count as a sealable turn
   * until appendTurn stores its assistant reply immediately after it.
   * That call reuses this message by userMessageId and counts the turn once.
   */
  async reserveUserMessage(input: {
    id: string;
    content: string;
    threadId?: string;
    createdAt?: string;
  }): Promise<RawMessage> {
    const id = input.id.trim();
    if (!id) throw new TypeError('Reserved user message id must not be empty');
    const content = input.content;
    if (!content.trim()) throw new TypeError('Reserved user message content must not be empty');
    const threadId = input.threadId?.trim();
    if (input.threadId !== undefined && !threadId) throw new TypeError('Reserved user message threadId must not be empty');
    const createdAt = toUtc8Iso(input.createdAt ?? this.now());
    return this.commitMutation(() => {
      const existing = this.openTail.find((message) => message.id === id);
      if (existing) {
        if (existing.role !== 'user' || existing.content !== content || existing.threadId !== threadId) {
          throw new Error(`Reserved user message ${id} already exists with different content`);
        }
        return existing;
      }
      const message: RawMessage = { id, role: 'user', content, createdAt, ...(threadId ? { threadId } : {}) };
      this.openTail.push(message);
      return message;
    });
  }

  async resumePendingWork(options: ResumePendingOptions = {}): Promise<ResumePendingResult> {
    const sealedBlocks: MemoryBlock[] = [];
    const readyBlocks: MemoryBlock[] = [];
    const extractedEvents: EventCard[] = [];
    const projectedElements: ElementCard[] = [];
    let yielded = false;
    const shouldYield = () => {
      if (!yielded && options.shouldYield?.() === true) yielded = true;
      return yielded;
    };
    while (!shouldYield()) {
      const sealable = this.nextSealableThread();
      if (sealable === null) break;
      sealedBlocks.push(await this.sealOpenTail(sealable.threadId));
    }
    if (options.deferDerivation === true || shouldYield()) {
      return { sealedBlocks, readyBlocks, extractedEvents, projectedElements };
    }
    await this.prepareGraphWork();
    if (shouldYield()) {
      return { sealedBlocks, readyBlocks, extractedEvents, projectedElements };
    }
    await this.recoverExpiredDerivations();
    const pendingBlockIds = this.blocks
      .filter((block) => (options.threadId === undefined || block.threadId === options.threadId) && block.processingStatus !== 'ready')
      .map((block) => block.id);
    for (const blockId of pendingBlockIds) {
      if (shouldYield()) {
        return { sealedBlocks, readyBlocks, extractedEvents, projectedElements };
      }
      const block = this.blocks.find((candidate) => candidate.id === blockId);
      if (!block || block.processingStatus === 'ready') continue;
      const extracted = await this.processBlock(block, { retryFailed: options.retryFailed === true, shouldYield });
      for (const item of extracted) extractedEvents.push(item);
      const ready = this.blocks.find((candidate) => candidate.id === blockId);
      if (ready?.processingStatus === 'ready') readyBlocks.push(ready);
      if (shouldYield()) {
        return { sealedBlocks, readyBlocks, extractedEvents, projectedElements };
      }
      for (const item of (await this.projectEligibleElements() ?? [])) projectedElements.push(item);
      // Transactions and the mutation queue have both been released here.
      // Let timers and I/O run between blocks during a large backfill.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    while (!shouldYield()) {
      const projected = await this.projectEligibleElements();
      if (projected === null) break;
      for (const item of projected) projectedElements.push(item);
    }
    // Historical graph rebuild is deliberately bounded: one persisted batch per
    // worker pass keeps startup responsive and avoids burst token consumption.
    if (!shouldYield()) await this.projectEligibleGraph();
    return { sealedBlocks, readyBlocks, extractedEvents, projectedElements };
  }

  listExperiences(includeNeedsReview = false): import('./types.js').Experience[] {
    if (!this.experiences.length) return [];
    const messages = new Set(this.dreamingMessages().map(message => message.id));
    const visible: import('./types.js').Experience[] = [];
    for (const item of this.experiences) {
      if (!item.sourceMessageIds.every(id => messages.has(id))) continue;
      const sources = item.sourceEventIds.map(id => this.findEvent(id));
      if (sources.some(event => !event || event.status === 'forgotten')) continue;
      // Older merges and choices may have left an archived source. Surface
      // the experience for revalidation while keeping it out of ordinary recall.
      const status = sources.some(event => event?.status === 'archived') ? 'needs-review' : item.status;
      if (includeNeedsReview || status === 'active') visible.push({ ...item, status });
    }
    return structuredClone(visible);
  }

  searchExperiences(query: string, limit = 12, offset = 0, includeNeedsReview = false, threadId?: string,
    options: { includeAllSessions?: boolean } = {}): import('./types.js').Experience[] {
    const items = this.listExperiences(includeNeedsReview).filter(item => item.scope !== 'session'
      || options.includeAllSessions === true
      || (typeof threadId === 'string' && threadId.trim().length > 0 && item.sourceMessageIds.length > 0
        && item.sourceMessageIds.every(id => (this.rawMessageLookup.get(id)?.message ?? this.openTail.find(message => message.id === id))?.threadId === threadId)));
    return (query.trim() ? bm25Rank(items, query, item => searchTokens(`${item.title} ${item.content}`))
      .sort((a,b) => b.score-a.score).map(hit => hit.item) : items).slice(offset, offset + limit);
  }

  /** Forgotten Event provenance remains unavailable to maintenance, including through uncited raw reads. */
  dreamingMessages(): RawMessage[] {
    const forgotten = new Set(this.listAllEvents().filter(event => event.status === 'forgotten').flatMap(event => event.sourceMessageIds));
    return [...this.blocks.flatMap(block => block.l5Raw), ...this.openTail].filter(message => !forgotten.has(message.id)
      && !message.threadId?.startsWith('stratagate-dreaming:'));
  }

  searchDreamingMessages(query: string, limit: number, offset: number, threadId?: string) {
    const messages = this.dreamingMessages().filter(message => threadId === undefined || message.threadId === threadId);
    if (this.deferredContentMessageIds.size > 0 && messages.length > 0) {
      this.hydrateMessageContents(messages.map((message) => message.id));
    }
    const hits = bm25Rank(messages, query, message => searchTokens(message.content)).sort((left, right) => right.score - left.score
      || right.item.createdAt.localeCompare(left.item.createdAt) || left.item.id.localeCompare(right.item.id))
      .slice(offset, offset + limit).map(({ item }) => ({ message: item, blockId: this.rawMessageLookup.get(item.id)?.block.id ?? null }));
    this.evictColdPayloads({ contentMessageIds: new Set(hits.map(({ message }) => message.id)) });
    return hits;
  }

  async addEvent(input: EventCardInput): Promise<EventCard> {
    return this.commitMutation(() => {
      const event = this.addEventInMemory(input);
      this.queueElementProjection([event.id]);
      this.queueGraphProjection([event.id], 1_000);
      return event;
    });
  }

  /** Fill only empty quote arrays, using the normal mutation/persistence path. */
  async backfillMissingEventQuotes(): Promise<{ updated: number; inspected: number }> {
    const candidates = this.listAllEvents().filter((event) => event.quotes.length === 0 && event.sourceMessageIds.length > 0);
    if (candidates.length === 0) return { updated: 0, inspected: 0 };
    if (this.deferredContentMessageIds.size > 0) {
      this.hydrateMessageContents(candidates.flatMap((event) => event.sourceMessageIds));
    }
    const prepared = candidates.flatMap((event) => {
      const messages = event.sourceMessageIds.flatMap((id) => {
        const found = this.rawMessageLookup.get(id)?.message ?? this.openTail.find((message) => message.id === id);
        return found ? [found] : [];
      });
      const quote = findBestVerbatimQuote(`${event.title} ${event.summary}`, messages);
      return quote ? [{ event, quote }] : [];
    });
    if (prepared.length === 0) return { updated: 0, inspected: candidates.length };
    return this.commitMutation(() => {
      let updated = 0;
      const now = toUtc8Iso(this.now());
      for (const { event, quote } of prepared) {
        if (event.quotes.length > 0) continue;
        event.quotes = [quote];
        event.quotesOrigin = 'auto_extracted';
        event.updatedAt = now;
        updated += 1;
      }
      return { updated, inspected: candidates.length };
    });
  }

  /**
   * Import a memory summary produced by another AI.
   *
   * The extractor turns prose into candidate Events. Each candidate is then
   * matched against the local Event index (bounded by topK) and passed to the
   * decider. Only ADD/MERGE/SUPERSEDE/CONFLICT decisions write Events; IGNORE
   * is recorded in the returned audit result. Existing Events are never
   * overwritten: MERGE and SUPERSEDE create a new canonical Event that points
   * back to the older Events.
   */
  private normalizeExternalMemoryDecision(
    candidate: ExternalMemoryCandidate,
    matches: readonly ExternalMemoryMatch[],
    decision: ExternalMemoryDecision,
    forceConfirmation = false,
  ): ExternalMemoryPreviewDecision {
    const allowed = new Set(matches.map(({ event }) => event.id));
    const exact = this.listAllEvents().find((event) =>
      event.status !== 'forgotten'
      && event.status !== 'archived'
      && externalMemoryFingerprint(event) === externalMemoryFingerprint(candidate));
    if (exact) allowed.add(exact.id);
    const existingEventIds = [...new Set((decision.existingEventIds ?? []).filter((id) => allowed.has(id)))];
    const requestedAction = this.normalizeExternalAction(decision.action);
    const missingTarget = requestedAction !== 'ADD' && requestedAction !== 'IGNORE' && existingEventIds.length === 0;
    const action = missingTarget ? 'IGNORE' : requestedAction;
    const confidence = missingTarget ? 0.5 : Number.isFinite(decision.confidence)
      ? Math.max(0, Math.min(1, decision.confidence!))
      : 0.5;
    return {
      candidate: structuredClone(candidate),
      action,
      existingEventIds,
      matches: structuredClone([...matches]),
      confidence,
      requiresConfirmation: forceConfirmation || confidence < EXTERNAL_MEMORY_AUTO_APPLY_CONFIDENCE,
      ...(decision.mergedCandidate ? { mergedCandidate: structuredClone(decision.mergedCandidate) } : {}),
      ...(missingTarget
        ? { reason: '模型未关联到允许范围内的现有记忆，已安全降级为忽略' }
        : typeof decision.reason === 'string' && decision.reason.trim()
        ? { reason: decision.reason.trim().slice(0, 500) }
        : {}),
    };
  }

  private async decideExternalMemoryCandidate(
    candidate: ExternalMemoryCandidate,
    priorFingerprints: ReadonlySet<string>,
    decider: NonNullable<ExternalMemoryImportOptions['decider']>,
    topK: number,
    forceConfirmation = false,
  ): Promise<ExternalMemoryPreviewDecision> {
    const fingerprint = externalMemoryFingerprint(candidate);
    const exact = this.listAllEvents().find((event) =>
      event.status !== 'forgotten'
      && event.status !== 'archived'
      && externalMemoryFingerprint(event) === fingerprint);
    const duplicateInImport = priorFingerprints.has(fingerprint);
    const query = `${candidate.title} ${candidate.summary} ${(candidate.tags ?? []).join(' ')}`.trim();
    const matches = await this.searchEvents(query, { limit: topK, trackRetrieval: false });
    const decision: ExternalMemoryDecision = exact || duplicateInImport
      ? {
          action: 'IGNORE',
          existingEventIds: exact ? [exact.id] : [],
          reason: exact ? '与现有记忆完全重复' : '与本批次中的候选完全重复',
          confidence: 1,
        }
      : await decider({ candidate: structuredClone(candidate), matches: structuredClone(matches) });
    return this.normalizeExternalMemoryDecision(candidate, matches, decision, forceConfirmation);
  }

  async previewExternalMemoryImport(options: ExternalMemoryImportOptions): Promise<ExternalMemoryImportPreview> {
    const text = options.text.trim();
    if (!text) throw new TypeError('External memory text must not be empty');
    if (typeof options.decider !== 'function') {
      throw new TypeError('External memory decider is required');
    }
    const importedAt = toUtc8Iso(options.importedAt ?? this.now());
    const extractor = options.extractor ?? externalMemoryJsonExtractor;
    const extracted: ExternalMemoryExtractionResult = await extractor({ text, importedAt });
    const candidates = Array.isArray(extracted?.candidates) ? extracted.candidates.slice(0, 200) : [];
    const topK = Math.max(1, Math.min(20, Math.floor(options.topK ?? 5)));
    const seenFingerprints = new Set<string>();
    const decisions: ExternalMemoryPreviewDecision[] = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.title !== 'string' || typeof candidate.summary !== 'string') continue;
      const fingerprint = externalMemoryFingerprint(candidate);
      const preview = await this.decideExternalMemoryCandidate(candidate, seenFingerprints, options.decider, topK);
      seenFingerprints.add(fingerprint);
      decisions.push(preview);
    }
    return { importedAt, baseRevision: this.revision, decisions };
  }

  getExternalMemoryImportJob(jobId: string): ExternalMemoryImportJob | null {
    const job = this.externalMemoryImportJobs.get(jobId.trim());
    return job ? structuredClone(job) : null;
  }

  private buildDeterministicExternalImportDecisions(
    candidates: readonly ExternalMemoryCandidate[],
    forceConfirmation: boolean,
  ): ExternalMemoryPreviewDecision[] {
    const existingByFingerprint = new Map<string, EventCard>();
    for (const event of this.listAllEvents()) {
      if (event.status === 'forgotten' || event.status === 'archived') continue;
      const fp = externalMemoryFingerprint(event);
      if (!existingByFingerprint.has(fp)) existingByFingerprint.set(fp, event);
    }
    const seenFingerprints = new Set<string>();
    const decisions: ExternalMemoryPreviewDecision[] = [];
    for (const candidate of candidates) {
      const fingerprint = externalMemoryFingerprint(candidate);
      const exact = existingByFingerprint.get(fingerprint);
      const duplicateInImport = seenFingerprints.has(fingerprint);
      seenFingerprints.add(fingerprint);
      if (exact || duplicateInImport) {
        decisions.push({
          candidate: structuredClone(candidate),
          action: 'IGNORE',
          existingEventIds: exact ? [exact.id] : [],
          matches: [],
          confidence: 1,
          requiresConfirmation: false,
          reason: exact ? '与现有记忆完全重复' : '与本批次中的候选完全重复',
        });
      } else {
        decisions.push({
          candidate: structuredClone(candidate),
          action: 'ADD',
          existingEventIds: [],
          matches: [],
          confidence: 1,
          requiresConfirmation: forceConfirmation,
          reason: forceConfirmation
            ? '由兜底模型恢复，请确认是否导入'
            : '将直接导入，语义相似去重与归类将由 Dreaming 完成',
        });
      }
    }
    return decisions;
  }

  async createExternalMemoryImportJob(text: string): Promise<ExternalMemoryImportJob> {
    const normalized = text.trim();
    if (!normalized) throw new TypeError('External memory text must not be empty');
    const now = toUtc8Iso(this.now());
    let candidates: ExternalMemoryCandidate[] = [];
    let parseError: string | null = null;
    try {
      candidates = parseExternalMemoryExport(normalized).candidates;
    } catch (error) {
      parseError = errorMessage(error).slice(0, 2_000);
    }
    const decisions = parseError ? [] : this.buildDeterministicExternalImportDecisions(candidates, false);
    const job: ExternalMemoryImportJob = {
      id: `import_${crypto.randomUUID()}`,
      text: normalized,
      importedAt: now,
      status: parseError ? 'extracting' : 'ready',
      candidates: structuredClone(candidates),
      decisions: structuredClone(decisions),
      processedCount: parseError ? 0 : decisions.length,
      totalCount: candidates.length,
      recoveredFromInvalidJson: false,
      parseError,
      lastError: null,
      sourceBlockId: null,
      importedCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.commitMutation(() => this.externalMemoryImportJobs.set(job.id, structuredClone(job)));
    return structuredClone(job);
  }

  async completeExternalMemoryFallback(
    jobId: string,
    result: ExternalMemoryExtractionResult,
  ): Promise<ExternalMemoryImportJob> {
    const candidates = (Array.isArray(result.candidates) ? result.candidates : [])
      .filter((candidate) => candidate && typeof candidate.title === 'string' && typeof candidate.summary === 'string')
      .slice(0, 200);
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      if (job.status !== 'extracting') return structuredClone(job);
      const decisions = this.buildDeterministicExternalImportDecisions(candidates, true);
      job.candidates = structuredClone(candidates);
      job.decisions = structuredClone(decisions);
      job.processedCount = decisions.length;
      job.totalCount = candidates.length;
      job.recoveredFromInvalidJson = true;
      job.status = candidates.length === 0
        ? 'failed'
        : decisions.some(({ requiresConfirmation }) => requiresConfirmation)
          ? 'awaiting_confirmation'
          : 'ready';
      job.lastError = candidates.length > 0 ? null : '模型未能从不合格内容中恢复出任何候选记忆';
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async processNextExternalMemoryImport(
    jobId: string,
    decider: ExternalMemoryImportOptions['decider'],
    topK = 5,
  ): Promise<ExternalMemoryImportJob> {
    if (typeof decider !== 'function') throw new TypeError('External memory decider is required');
    const work = await this.prepareNextExternalMemoryImport(jobId, topK);
    if (!work) {
      const current = this.requireExternalMemoryImportJob(jobId);
      return structuredClone(current);
    }
    const decision = work.deterministicDecision ?? await decider({
      candidate: structuredClone(work.candidate),
      matches: structuredClone(work.matches),
    });
    return this.completeNextExternalMemoryImport(
      work.jobId,
      work.index,
      decision,
      work.matches,
      work.forceConfirmation,
    );
  }

  async prepareNextExternalMemoryImport(
    jobId: string,
    _topK = 5,
  ): Promise<ExternalMemoryImportWorkItem | null> {
    const current = this.requireExternalMemoryImportJob(jobId);
    if (current.status !== 'processing') return null;
    const index = current.processedCount;
    const candidate = current.candidates[index];
    if (!candidate) return null;
    const priorFingerprints = new Set(current.candidates.slice(0, index).map(externalMemoryFingerprint));
    const fingerprint = externalMemoryFingerprint(candidate);
    const exact = this.listAllEvents().find((event) =>
      event.status !== 'forgotten'
      && event.status !== 'archived'
      && externalMemoryFingerprint(event) === fingerprint);
    const duplicateInImport = priorFingerprints.has(fingerprint);
    const deterministicDecision: ExternalMemoryDecision = exact || duplicateInImport
      ? {
          action: 'IGNORE',
          existingEventIds: exact ? [exact.id] : [],
          reason: exact ? '与现有记忆完全重复' : '与本批次中的候选完全重复',
          confidence: 1,
        }
      : {
          action: 'ADD',
          existingEventIds: [],
          reason: current.recoveredFromInvalidJson
            ? '由兜底模型恢复，请确认是否导入'
            : '将直接导入，语义相似去重与归类将由 Dreaming 完成',
          confidence: 1,
        };
    return {
      jobId: current.id,
      index,
      candidate: structuredClone(candidate),
      matches: [],
      forceConfirmation: current.recoveredFromInvalidJson && !(exact || duplicateInImport),
      deterministicDecision,
    };
  }

  async completeNextExternalMemoryImport(
    jobId: string,
    index: number,
    decision: ExternalMemoryDecision,
    matches: readonly ExternalMemoryMatch[],
    forceConfirmation = false,
  ): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      if (job.processedCount > index) return structuredClone(job);
      if (job.status !== 'processing' || job.processedCount !== index) {
        throw new Error(`External memory import ${jobId} is no longer at candidate ${index}`);
      }
      const candidate = job.candidates[index];
      if (!candidate) throw new Error(`External memory import ${jobId} has no candidate ${index}`);
      const normalized = this.normalizeExternalMemoryDecision(candidate, matches, decision, forceConfirmation);
      job.decisions.push(structuredClone(normalized));
      job.processedCount += 1;
      if (job.processedCount >= job.totalCount) {
        job.status = job.decisions.some(({ requiresConfirmation }) => requiresConfirmation)
          ? 'awaiting_confirmation'
          : 'ready';
      }
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async failExternalMemoryImportJob(jobId: string, error: unknown): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      job.status = 'failed';
      job.lastError = errorMessage(error).slice(0, 2_000);
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async retryExternalMemoryImportJob(jobId: string): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      if (job.status !== 'failed') return structuredClone(job);
      if (job.candidates.length === 0 && job.parseError) {
        job.status = 'extracting';
      } else if (job.processedCount >= job.totalCount && job.decisions.length === job.candidates.length) {
        job.status = job.decisions.some(({ requiresConfirmation }) => requiresConfirmation)
          ? 'awaiting_confirmation'
          : 'ready';
      } else {
        job.status = 'processing';
      }
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async abandonExternalMemoryImportJob(jobId: string): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      if (job.status === 'abandoned') return structuredClone(job);
      if (!['failed', 'ready', 'awaiting_confirmation'].includes(job.status)) {
        throw new Error('只能放弃已停止且尚未导入的任务');
      }
      job.status = 'abandoned';
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async completeExternalMemoryImportJob(
    jobId: string,
    result: Pick<ExternalMemoryImportResult, 'sourceBlockId' | 'addedEvents'>,
  ): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      job.status = 'committed';
      job.sourceBlockId = result.sourceBlockId;
      job.importedCount = result.addedEvents.length;
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async markExternalMemoryImportUndone(jobId: string): Promise<ExternalMemoryImportJob> {
    return this.commitMutation(() => {
      const job = this.requireExternalMemoryImportJob(jobId);
      job.status = 'undone';
      job.updatedAt = toUtc8Iso(this.now());
      return structuredClone(job);
    });
  }

  async commitExternalMemoryImport(options: ExternalMemoryCommitOptions): Promise<ExternalMemoryImportResult> {
    const text = options.text.trim();
    if (!text) throw new TypeError('External memory text must not be empty');
    if (options.candidates.length !== options.decisions.length) {
      throw new TypeError('External memory candidates and decisions must have the same length');
    }
    return this.commitMutation(() => {
      if (this.revision !== options.baseRevision) {
        throw new Error(`External memory preview is stale: expected revision ${options.baseRevision}, found ${this.revision}`);
      }
      const importedAt = toUtc8Iso(options.importedAt);
      const planned = options.decisions.map((item, index) => {
        const action = this.normalizeExternalAction(item.action);
        const allowed = new Set(item.matches.map(({ event }) => event.id));
        const targets = [...new Set(item.existingEventIds.filter((id) => allowed.has(id)))];
        const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 500) : undefined;
        const proposed = item.mergedCandidate;
        const original = options.candidates[index]!;
        const candidate = proposed && typeof proposed.title === 'string' && typeof proposed.summary === 'string'
          ? proposed : original;
        const willCreate = (action === 'ADD' || action === 'MERGE' || action === 'SUPERSEDE' || action === 'CONFLICT')
          && (action === 'ADD' || targets.length > 0);
        return { index, item, action, targets, reason, original, candidate, willCreate };
      });
      const candidateSources = planned
        .filter(({ willCreate }) => willCreate)
        .map(({ index, original, candidate }) => ({
          index,
          title: candidate.title,
          content: this.formatExternalCandidateSource(original, candidate),
        }));
      const { block: source, messageIdByIndex } = this.createExternalSourceBlock(text, importedAt, candidateSources);
      const addedEvents: EventCard[] = [];
      const changedEventIds = new Set<string>();
      const decisions: ExternalMemoryImportDecision[] = [];
      for (const { index, item, action, targets, reason, original, candidate, willCreate } of planned) {
        let createdEvent: EventCard | undefined;
        if (willCreate) {
          const temporal = {
            ...(candidate.temporal ?? {}),
            ...(action === 'MERGE' || action === 'SUPERSEDE' ? { supersedesEventIds: targets } : {}),
            ...(action === 'CONFLICT' ? { conflictsWithEventIds: targets } : {}),
          };
          const sourceMessageId = messageIdByIndex.get(index) ?? source.l5Raw[0]!.id;
          createdEvent = this.addEventInMemory({
            ...candidate,
            sourceBlockId: source.id,
            sourceMessageIds: [sourceMessageId],
            temporal,
          });
          addedEvents.push(createdEvent);
          changedEventIds.add(createdEvent.id);
          if (action === 'CONFLICT') {
            for (const id of targets) {
              const existing = this.findEvent(id);
              if (!existing) continue;
              existing.temporal.conflictsWithEventIds = [...new Set([...(existing.temporal.conflictsWithEventIds ?? []), createdEvent.id])];
              existing.updatedAt = importedAt;
              changedEventIds.add(existing.id);
            }
          }
        }
        const audit: ExternalMemoryImportDecision = {
          candidate: structuredClone(original), action, existingEventIds: targets,
          ...(createdEvent ? { createdEventId: createdEvent.id } : {}),
          ...(reason ? { reason } : {}),
          ...(typeof item.confidence === 'number' ? { confidence: item.confidence } : {}),
        };
        decisions.push(audit);
      }
      if (addedEvents.length > 0) {
        const ids = addedEvents.map(({ id }) => id);
        this.queueElementProjection(ids);
        this.queueGraphProjection(ids, 2_000);
      }
      return {
        sourceBlockId: source.id,
        decisions,
        addedEvents,
        changedEventIds: [...changedEventIds],
      };
    });
  }

  async importExternalMemory(options: ExternalMemoryImportOptions): Promise<ExternalMemoryImportResult> {
    const preview = await this.previewExternalMemoryImport(options);
    return this.commitExternalMemoryImport({
      text: options.text,
      importedAt: preview.importedAt,
      baseRevision: preview.baseRevision,
      candidates: preview.decisions.map(({ candidate }) => candidate),
      decisions: preview.decisions,
    });
  }

  async undoExternalMemoryImport(sourceBlockId: string): Promise<ExternalMemoryUndoResult> {
    this.ensureGraphLoaded();
    const id = sourceBlockId.trim();
    if (!id) throw new TypeError('External memory source block ID must not be empty');
    return this.commitMutation(() => {
      const sourceIndex = this.blocks.findIndex((block) => block.id === id && block.l0Tags?.includes('external-memory-import'));
      if (sourceIndex < 0) throw new Error(`Unknown external memory import: ${id}`);
      const source = this.blocks[sourceIndex]!;
      const sourceMessageIds = new Set(source.l5Raw.map(({ id }) => id));
      const importedEventIds = new Set(this.events.filter((event) => event.sourceBlockId === id).map(({ id }) => id));
      if (this.listAllEvents().some(event => event.mergedFromEventIds?.length
        && (importedEventIds.has(event.id) || event.sourceMessageIds.some(messageId => sourceMessageIds.has(messageId))))) {
        throw new Error('该导入已参与记忆合并，不能通过整批撤销删除合并后的来源');
      }
      if (this.listAllEvents().some(event => event.sourceBlockIds?.includes(id))
        || this.experiences.some(item => item.sourceMessageIds.some(messageId => sourceMessageIds.has(messageId)))) {
        throw new Error('该导入仍是整理后记忆的来源，无法整批撤销');
      }
      const restoredEventIds = new Set<string>();
      const now = toUtc8Iso(this.now());

      for (const id of importedEventIds) this.eventSearchCache.remove(id);
      replaceArray(this.events, this.events.filter((event) => !importedEventIds.has(event.id)));
      // Reference scrubbing spans both pools: an agent-recorded event may link
      // to (or supersede) an imported event that is being undone here.
      for (const event of this.listAllEvents()) {
        for (const field of ['conflictsWithEventIds', 'supersedesEventIds', 'beforeEventIds', 'afterEventIds', 'relatedEventIds'] as const) {
          const previous = event.temporal[field] ?? [];
          const filtered = previous.filter((target) => !importedEventIds.has(target));
          if (filtered.length !== previous.length) {
            event.temporal[field] = filtered;
            restoredEventIds.add(event.id);
          }
        }
        if (event.temporal.sameEventId && importedEventIds.has(event.temporal.sameEventId)) {
          delete event.temporal.sameEventId;
          restoredEventIds.add(event.id);
        }
        if (event.supersededBy && importedEventIds.has(event.supersededBy)) {
          const replacement = this.listAllEvents().find((candidate) =>
            candidate.id !== event.id && (candidate.temporal.supersedesEventIds ?? []).includes(event.id));
          event.status = replacement ? 'superseded' : 'active';
          event.supersededBy = replacement?.id ?? null;
          if (!replacement && event.weight.forcedCap === 0.1) event.weight.forcedCap = null;
          restoredEventIds.add(event.id);
        }
        if (restoredEventIds.has(event.id)) event.updatedAt = now;
      }

      for (const [jobId, job] of this.elementProjectionJobs) {
        if (job.sourceEventIds.some((eventId) => importedEventIds.has(eventId))) this.elementProjectionJobs.delete(jobId);
      }
      for (const [jobId, job] of this.graphProjectionJobs) {
        if (job.sourceEventIds.some((eventId) => importedEventIds.has(eventId))) this.graphProjectionJobs.delete(jobId);
      }
      for (const element of this.elements) {
        element.sourceEventIds = element.sourceEventIds.filter((eventId) => !importedEventIds.has(eventId));
        element.sourceMessageIds = element.sourceMessageIds.filter((messageId) => !sourceMessageIds.has(messageId));
        element.facts = element.facts.flatMap((fact) => {
          fact.sourceEventIds = fact.sourceEventIds.filter((eventId) => !importedEventIds.has(eventId));
          return fact.sourceEventIds.length > 0 ? [fact] : [];
        });
        const current = [...element.facts].reverse().find((fact) => fact.status === 'active' && fact.mode === 'state');
        element.currentState = current
          ? (Array.isArray(current.value) ? current.value.join('、') : current.value)
          : '';
      }
      replaceArray(this.elements, this.elements.filter((element) =>
        element.sourceEventIds.length > 0 || element.facts.length > 0));
      for (const node of this.graphNodes) {
        node.sourceEventIds = node.sourceEventIds.filter((eventId) => !importedEventIds.has(eventId));
        node.facts = node.facts.flatMap((fact) => {
          fact.sourceEventIds = fact.sourceEventIds.filter((eventId) => !importedEventIds.has(eventId));
          return fact.sourceEventIds.length > 0 ? [fact] : [];
        });
      }
      const removedNodeIds = new Set(this.graphNodes
        .filter((node) => node.sourceEventIds.length === 0 && node.facts.length === 0)
        .map(({ id }) => id));
      replaceArray(this.graphNodes, this.graphNodes.filter((node) => !removedNodeIds.has(node.id)));
      for (const edge of this.graphEdges) {
        edge.sourceEventIds = edge.sourceEventIds.filter((eventId) => !importedEventIds.has(eventId));
      }
      replaceArray(this.graphEdges, this.graphEdges.filter((edge) =>
        edge.sourceEventIds.length > 0 && !removedNodeIds.has(edge.fromNodeId) && !removedNodeIds.has(edge.toNodeId)));
      for (const [receiptId, receipt] of this.usageReceipts) {
        receipt.eventIds = receipt.eventIds.filter((eventId) => !importedEventIds.has(eventId));
        if (receipt.eventIds.length === 0 && receipt.elementIds.length === 0) this.usageReceipts.delete(receiptId);
      }
      this.blocks.splice(sourceIndex, 1);
      this.markRawMessagesDeleted(sourceMessageIds);
      return {
        sourceBlockId: id,
        removedEventIds: [...importedEventIds],
        restoredEventIds: [...restoredEventIds],
      };
    });
  }

  /** Query-independent availability in this namespace, before filters/pagination. */
  hasSearchableEvents(options: Pick<SearchOptions, 'agentMemoryWeight'> = {}): boolean {
    const visible = (event: EventCard): boolean => event.status === 'active' || event.status === 'superseded';
    return this.events.some(visible)
      || (Math.max(0, options.agentMemoryWeight ?? 1) > 0 && this.agentEvents.some(visible));
  }

  async searchEvents(query: string, options: SearchOptions = {}): Promise<EventSearchResult[]> {
    const limit = Math.max(1, Math.min(20, options.limit ?? 6));
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Event search offset must be a non-negative safe integer');
    const laneLimit = offset + limit;
    const agentWeight = Math.max(0, options.agentMemoryWeight ?? 1);
    const scopedIds = options.eventIds === undefined ? null : new Set(options.eventIds);
    // Per-pool top-k: each pool produces its own ranking over its own lane so
    // a large pool cannot crowd the other one out of the result window, then
    // the two rankings fuse through weighted RRF (the agent pool's share is
    // the caller-configurable weight; passive events always weigh 1).
    const rankings: EventCard[][] = [];
    const weights: number[] = [];
    const passive = this.rankEventPool(
      this.events.filter((event) => (event.status === 'active' || event.status === 'superseded')
        && (scopedIds === null || scopedIds.has(event.id))),
      query, options, laneLimit,
    );
    if (passive.length > 0) {
      rankings.push(passive);
      weights.push(1);
    }
    if (agentWeight > 0) {
      const agent = this.rankEventPool(
        this.agentEvents.filter((event) => (event.status === 'active' || event.status === 'superseded')
          && (scopedIds === null || scopedIds.has(event.id))),
        query, options, laneLimit,
      );
      if (agent.length > 0) {
        rankings.push(agent);
        weights.push(agentWeight);
      }
    }
    // Vector lane: the host layer pre-computes a similarity ranking (Event IDs
    // in descending order) from stored embeddings and passes it in. Core only
    // fuses it as one more lane — no embedding, no HTTP. Absent or empty, this
    // block is skipped entirely and search is exactly the lexical behavior.
    //
    // This lane is built BEFORE the empty-result return below so that pure
    // semantic recall (a query with no keyword overlap at all) is still
    // reachable: fusing after the early exit would make vectors pointless for
    // the exact case they exist for.
    const vectorWeight = Math.max(0, options.vectorWeight ?? 1);
    if (vectorWeight > 0 && options.vectorRanking !== undefined && options.vectorRanking.length > 0) {
      const allEvents = new Map([...this.events, ...this.agentEvents].map((event) => [event.id, event]));
      const vectorLane = options.vectorRanking
        .map((id) => allEvents.get(id))
        .filter((event): event is EventCard => event !== undefined
          && (event.status === 'active' || event.status === 'superseded')
          && (scopedIds === null || scopedIds.has(event.id))
          && eventMatchesSearchFilters(event, options));
      const agentEventIds = new Set(this.agentEvents.map(({ id }) => id));
      const passiveVectorLane = vectorLane.filter(({ id }) => !agentEventIds.has(id));
      const agentVectorLane = vectorLane.filter(({ id }) => agentEventIds.has(id));
      if (passiveVectorLane.length > 0) {
        rankings.push(passiveVectorLane);
        weights.push(vectorWeight);
      }
      if (agentWeight > 0 && agentVectorLane.length > 0) {
        rankings.push(agentVectorLane);
        weights.push(vectorWeight * agentWeight);
      }
    }
    if (rankings.length === 0) return [];
    const ranked = orderEventHits(rrfRank(rankings, weights), options.temporalIntent)
      .slice(offset, offset + limit).map(({ item: event, score }) => ({ event, score }));
    if (ranked.length > 0 && options.trackRetrieval !== false) {
      const now = toUtc8Iso(this.now());
      if (this.storage?.commitRecords) {
        await this.withMutationQueue(async () => {
          if (this.hasPendingRecordChanges()) {
            await this.applyMutation(() => {
              for (const { event } of ranked) event.weight.lastRetrievedAt = now;
            });
            return;
          }
          const agentIds = new Set(this.agentEvents.map((event) => event.id));
          const eventIds: string[] = [];
          const agentEventIds: string[] = [];
          for (const { event } of ranked) {
            if (agentIds.has(event.id)) agentEventIds.push(event.id);
            else eventIds.push(event.id);
          }
          const committed = await this.storage!.commitRecords!(this.namespace!, this.revision, {
            kind: 'event-retrieved',
            eventIds,
            agentEventIds,
            lastRetrievedAt: now,
            updatedAt: now,
          });
          if (committed.changed) {
            for (const { event } of ranked) event.weight.lastRetrievedAt = now;
            const touchedIds = new Set([...eventIds, ...agentEventIds]);
            for (const baseline of [...this.committedMetadata!.events, ...this.committedMetadata!.agentEvents]) {
              if (touchedIds.has(baseline.id)) baseline.weight.lastRetrievedAt = now;
            }
          }
          this.revision = committed.revision;
        });
      } else {
        await this.commitMutation(() => {
          for (const { event } of ranked) event.weight.lastRetrievedAt = now;
        });
      }
    }
    return ranked;
  }

  /** Rank one event pool (BM25 + structured filters fused by RRF), sliced to `limit`. */
  private rankEventPool(
    candidates: readonly EventCard[],
    query: string,
    options: SearchOptions,
    limit: number,
  ): EventCard[] {
    const participants = (options.participants ?? []).map(normalizeSearchText).filter(Boolean);
    const eventType = normalizeSearchText(options.eventType ?? '');
    const from = options.happenedFrom ? Date.parse(options.happenedFrom) : Number.NEGATIVE_INFINITY;
    const to = options.happenedTo ? Date.parse(options.happenedTo) : Number.POSITIVE_INFINITY;
    const hasTimeFilter = Boolean(options.happenedFrom || options.happenedTo);
    const participantMatches = candidates.filter((event) => participants.length > 0 && participants.every((person) =>
      (normalizeEventTemporal(event.temporal).participants ?? []).some((candidate) => fuzzySearchMatch(candidate, person))));
    const typeMatches = eventType ? candidates.filter((event) =>
      fuzzySearchMatch(normalizeEventTemporal(event.temporal).eventType ?? '', eventType)
      || fuzzySearchMatch(`${event.title} ${event.summary} ${event.tags.join(' ')}`, eventType)) : [];
    const timeMatches = hasTimeFilter ? candidates.filter((event) => {
      const temporal = normalizeEventTemporal(event.temporal);
      const start = Date.parse(temporal.happenedStart ?? temporal.happenedEnd ?? '');
      const end = Date.parse(temporal.happenedEnd ?? temporal.happenedStart ?? '');
      return Number.isFinite(start) && Number.isFinite(end) && start <= to && end >= from;
    }) : [];
    const bm25 = this.eventSearchCache.rankBm25(candidates, query).map(({ item }) => item);
    const structured = (items: readonly EventCard[]): EventCard[] => [...items].sort((left, right) => {
      return memoryWeightAt(right, this.currentTurn, this.eventDecayLambda) - memoryWeightAt(left, this.currentTurn, this.eventDecayLambda)
        || right.updatedAt.localeCompare(left.updatedAt);
    });
    const participantIds = new Set(participantMatches.map(({ id }) => id));
    const typeIds = new Set(typeMatches.map(({ id }) => id));
    const timeIds = new Set(timeMatches.map(({ id }) => id));
    const hasStructuredFilter = participants.length > 0 || Boolean(eventType) || hasTimeFilter;
    const exactStructuredMatches = hasStructuredFilter ? candidates.filter((event) =>
      (participants.length === 0 || participantIds.has(event.id))
      && (!eventType || typeIds.has(event.id))
      && (!hasTimeFilter || timeIds.has(event.id))) : [];
    const rankings: EventCard[][] = [];
    if (exactStructuredMatches.length > 0) {
      const exactIds = new Set(exactStructuredMatches.map(({ id }) => id));
      rankings.push(bm25.filter(({ id }) => exactIds.has(id)), structured(exactStructuredMatches));
    } else {
      rankings.push(bm25);
      if (participantMatches.length > 0) rankings.push(structured(participantMatches));
      if (typeMatches.length > 0) rankings.push(structured(typeMatches));
      if (timeMatches.length > 0) rankings.push(structured(timeMatches));
    }
    if (searchTokens(query).length > 0 && bm25.length === 0 && !hasStructuredFilter) return [];
    if (!rankings.some((ranking) => ranking.length > 0)) {
      if (searchTokens(query).length > 0) return [];
      rankings.push(structured(candidates));
    }
    const ranked = rrfRank(rankings);
    const byTime = options.temporalIntent === 'first' || options.temporalIntent === 'latest';
    return (byTime ? ranked : ranked.slice(0, limit)).map(({ item }) => item);
  }

  async claimNextElementProjection(): Promise<ElementProjectionContext | null> {
    this.ensureGraphLoaded();
    return this.commitMutation(() => {
      const job = [...this.elementProjectionJobs.values()]
        .filter((candidate) => candidate.attempts < DERIVATION_MAX_ATTEMPTS
          && (candidate.status === 'pending' || (candidate.status === 'failed' && candidate.reason !== TERMINAL_ELEMENT_REASON)))
        .sort((left, right) => Number(left.status !== 'pending') - Number(right.status !== 'pending')
          || left.createdAt.localeCompare(right.createdAt))[0];
      if (!job) return null;
      const events = job.sourceEventIds.flatMap((id) => {
        const event = this.findEvent(id);
        return event ? [event] : [];
      });
      if (events.length === 0) {
        throw new Error(`Element projection ${job.id} has no available source events`);
      }
      job.status = 'running';
      job.attempts += 1;
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
      return {
        jobId: job.id,
        events: structuredClone(events),
        existingElements: structuredClone(this.elements),
      };
    });
  }

  async completeElementProjection(jobId: string, result: ElementProjectionResult): Promise<ElementCard[]> {
    this.ensureGraphLoaded();
    return this.commitMutation(() => {
      const job = this.requireElementProjectionJob(jobId);
      if (job.status === 'completed') {
        return job.elementIds.flatMap((id) => this.elements.find((element) => element.id === id) ?? []);
      }
      if (job.status !== 'running') throw new Error(`Element projection ${job.id} is ${job.status}, not running`);
      const touched = applyElementChanges({
        elements: this.elements,
        events: this.listAllEvents().slice(),
        changes: Array.isArray(result.changes) ? result.changes : [],
        allowedEventIds: new Set(job.sourceEventIds),
        now: toUtc8Iso(this.now()),
        currentTurn: this.currentTurn,
        idFactory: this.elementIdFactory,
      });
      const normalizedReason = typeof result.reason === 'string'
        ? result.reason.trim().replace(/\s+/g, ' ').slice(0, 500)
        : '';
      const warning = touched.length === 0 && job.sourceEventIds.length > 0
        ? `0 changes projected from ${job.sourceEventIds.length} events${normalizedReason ? `: ${normalizedReason}` : '.'}`
        : normalizedReason;
      job.status = 'completed';
      job.elementIds = touched.map(({ id }) => id);
      job.reason = warning.slice(0, 500) || null;
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
      return touched;
    });
  }

  async failElementProjection(jobId: string, error: unknown): Promise<void> {
    this.ensureGraphLoaded();
    await this.commitMutation(() => {
      const job = this.requireElementProjectionJob(jobId);
      if (job.status === 'completed') return;
      job.status = 'failed';
      job.lastError = errorMessage(error);
      job.reason = isTerminalModelError(error) ? TERMINAL_ELEMENT_REASON : null;
      job.updatedAt = toUtc8Iso(this.now());
    });
  }

  /** Explicitly restore a failed Element projection after its cause is fixed. */
  async retryElementProjection(jobId: string): Promise<void> {
    this.ensureGraphLoaded();
    await this.commitMutation(() => {
      const job = this.requireElementProjectionJob(jobId);
      if (job.status !== 'failed') throw new Error(`Element projection ${job.id} is ${job.status}, not failed`);
      job.status = 'pending';
      job.attempts = 0;
      job.reason = null;
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
    });
  }

  private async claimGraphProjection(jobId?: string): Promise<GraphProjectionContext | null> {
    if (!this.graphCanProcess()) return null;
    await this.prepareGraphWork();
    const policy = this.currentGraphPolicy();
    const epoch = policy.epoch;
    const approved = new Set(policy.backfillEventIds ?? []);
    const eventById = new Map(this.listAllEvents().map(event => [event.id, event]));
    const sources = (job: GraphProjectionJob) => graphProjectionSourceIds(job, eventById, epoch, approved);
    const eligible = (candidate: GraphProjectionJob) => (jobId === undefined || candidate.id === jobId)
      && candidate.attempts < DERIVATION_MAX_ATTEMPTS
      && sources(candidate).length > 0
      && (candidate.status === 'pending' || (candidate.status === 'failed' && candidate.nextRetryAt !== null
        && Date.parse(candidate.nextRetryAt) <= this.now().getTime()));
    // A competing worker observing a live lease must not change the revision
    // just to return "no claim", which would invalidate the owner's result.
    if (![...this.graphProjectionJobs.values()].some(eligible)) return null;
    return this.commitMutation(() => {
      this.assertGraphEpoch(epoch);
      const job = [...this.graphProjectionJobs.values()]
        .filter(eligible)
        .sort((left, right) => Number(left.status !== 'pending') - Number(right.status !== 'pending')
          || right.priority - left.priority || left.createdAt.localeCompare(right.createdAt))[0];
      if (!job) return null;
      // Split legacy batches in the same durable claim transaction. Siblings
      // inherit attempts/backoff; completed or exhausted jobs are never claimed.
      const sourceEventIds = sources(job);
      const allowed = new Set(sourceEventIds);
      const deferred = job.sourceEventIds.filter(id => !allowed.has(id));
      if (deferred.length) {
        const id = this.graphIdFactory('gproj');
        // Keep unapproved/hidden sources in their own unscheduled ledger. A
        // later explicit approval must still inherit the spent retry budget.
        this.graphProjectionJobs.set(id, { ...job, id, sourceEventIds: deferred, nodeIds: [], edgeIds: [] });
      }
      for (let index = GRAPH_PROJECTION_BATCH_SIZE; index < sourceEventIds.length; index += GRAPH_PROJECTION_BATCH_SIZE) {
        const id = this.graphIdFactory('gproj');
        this.graphProjectionJobs.set(id, {
          ...job, id, sourceEventIds: sourceEventIds.slice(index, index + GRAPH_PROJECTION_BATCH_SIZE),
          nodeIds: [], edgeIds: [],
        });
      }
      job.sourceEventIds = sourceEventIds.slice(0, GRAPH_PROJECTION_BATCH_SIZE);
      const events = job.sourceEventIds.flatMap((id) => {
        const event = this.findEvent(id);
        return event ? [event] : [];
      });
      if (events.length === 0) throw new Error(`Graph projection ${job.id} has unavailable source events`);
      if (events.length !== job.sourceEventIds.length) {
        job.sourceEventIds = events.map((event) => event.id);
      }
      job.nameProvenanceRecoveryVersion = 1;
      job.claimEpoch = epoch;
      job.claimToken = randomUUID();
      delete job.dismissedAt;
      job.status = 'running';
      job.leaseUntil = new Date(this.now().getTime() + DERIVATION_LEASE_MS).toISOString();
      job.attempts += 1;
      job.lastError = null;
      job.updatedAt = toUtc8Iso(this.now());
      const eventText = normalizeSearchText(events.map((event) => [
        event.title, event.summary, event.tags.join(' '), (normalizeEventTemporal(event.temporal).participants ?? []).join(' '),
      ].join(' ')).join(' '));
      const allGraphEvents = this.listAllEvents();
      const graphIndex = buildGraphViewIndex(this.graphEdges, allGraphEvents);
      const effectiveViews = this.graphNodes.flatMap((node) => effectiveGraphNodeView(node, this.graphEdges, allGraphEvents, graphIndex) ?? []);
      const effectiveNodes = effectiveViews.map(({ node }) => node);
      const relevantNodes = effectiveNodes.filter((node) => [node.name, ...node.aliases]
        .some((name) => name && eventText.includes(normalizeSearchText(name))))
        .concat([...effectiveNodes].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 24));
      const existingNodes = [...new Map(relevantNodes.map((node) => [node.id, node])).values()].slice(0, 32);
      const nodeIds = new Set(existingNodes.map(({ id }) => id));
      const visibleEdgeIds = new Set(effectiveViews.flatMap(({ currentEdges, historicalEdges }) => [
        ...currentEdges,
        ...historicalEdges,
      ]).map(({ id }) => id));
      return {
        jobId: job.id,
        claimToken: job.claimToken,
        projectorVersion: job.projectorVersion,
        assertActive: () => {
          this.assertGraphEpoch(epoch);
          const current = this.graphProjectionJobs.get(job.id);
          if (!current || current.status !== 'running' || current.claimToken !== job.claimToken) {
            throw new Error('Knowledge Graph claim superseded; late result discarded');
          }
        },
        events: structuredClone(events),
        existingNodes: structuredClone(existingNodes),
        existingEdges: structuredClone(this.graphEdges.filter(({ id, fromNodeId, toNodeId }) => visibleEdgeIds.has(id)
          && nodeIds.has(fromNodeId) && nodeIds.has(toNodeId)).slice(-60)),
      };
    }, epoch);
  }

  async claimNextGraphProjection(): Promise<GraphProjectionContext | null> {
    return this.claimGraphProjection();
  }

  async completeGraphProjection(jobId: string, result: GraphProjectionResult, claimToken?: string): Promise<{ nodeIds: string[]; edgeIds: string[] }> {
    this.ensureGraphLoaded();
    const epoch = this.requireGraphProjectionJob(jobId).claimEpoch ?? this.currentGraphPolicy().epoch;
    return this.commitMutation(() => {
      this.assertGraphEpoch(epoch);
      const job = this.requireGraphProjectionJob(jobId);
      if (claimToken !== undefined && job.claimToken !== claimToken) {
        throw new Error('Knowledge Graph claim superseded; late result discarded');
      }
      if (job.status === 'completed') return { nodeIds: job.nodeIds, edgeIds: job.edgeIds };
      if (job.status !== 'running') throw new Error(`Graph projection ${job.id} is ${job.status}, not running`);
      const touched = applyGraphProjection({
        nodes: this.graphNodes,
        edges: this.graphEdges,
        events: this.listAllEvents().slice(),
        result,
        allowedEventIds: new Set(job.sourceEventIds),
        now: toUtc8Iso(this.now()),
        idFactory: this.graphIdFactory,
      });
      job.status = 'completed';
      job.nodeIds = touched.nodeIds;
      job.edgeIds = touched.edgeIds;
      const normalizedReason = typeof result.reason === 'string' ? result.reason.trim().replace(/\s+/g, ' ') : '';
      const warning = touched.warnings.length > 0 ? `Validation: ${touched.warnings.join(' ')}` : '';
      job.reason = [warning, normalizedReason].filter(Boolean).join(' ').slice(0, 500) || null;
      job.lastError = null;
      job.nextRetryAt = null;
      job.updatedAt = toUtc8Iso(this.now());
      return { nodeIds: touched.nodeIds, edgeIds: touched.edgeIds };
    }, epoch);
  }

  async failGraphProjection(jobId: string, error: unknown, claimToken?: string): Promise<void> {
    this.ensureGraphLoaded();
    if (!this.graphCanProcess()) return;
    const epoch = this.requireGraphProjectionJob(jobId).claimEpoch ?? this.currentGraphPolicy().epoch;
    if (epoch !== this.currentGraphPolicy().epoch) return;
    await this.commitMutation(() => {
      this.assertGraphEpoch(epoch);
      const job = this.requireGraphProjectionJob(jobId);
      if (claimToken !== undefined && job.claimToken !== claimToken) return;
      if (job.status === 'completed') return;
      job.status = 'failed';
      job.lastError = errorMessage(error);
      job.nextRetryAt = isTerminalModelError(error) ? null : this.retryAt(job.attempts);
      job.updatedAt = toUtc8Iso(this.now());
    }, epoch);
  }

  async searchElements(query: string, options: ElementSearchOptions = {}): Promise<ElementSearchResult[]> {
    this.ensureGraphLoaded();
    const normalizedName = normalizeSearchText(options.name ?? '');
    const candidates = this.elements.flatMap((element) => element.facts.map((fact) => ({
      id: fact.id,
      elementId: element.id,
      name: element.name,
      aliases: element.aliases,
      type: element.type,
      fact,
      updatedAt: element.updatedAt,
    })));
    const bm25 = bm25Rank(candidates, query, (hit) => weightedSearchTokens([
      [hit.name, 5],
      [hit.aliases.join(' '), 4],
      [hit.type, 2],
      [hit.fact.key, 4],
      [Array.isArray(hit.fact.value) ? hit.fact.value.join(' ') : hit.fact.value, 5],
    ])).map(({ item }) => item);
    const nameMatches = normalizedName ? candidates.filter((hit) =>
      fuzzySearchMatch(hit.name, normalizedName)
      || hit.aliases.some((alias) => fuzzySearchMatch(alias, normalizedName))) : [];
    const typeMatches = options.type ? candidates.filter((hit) => hit.type === options.type) : [];
    const recent = (items: typeof candidates): typeof candidates => [...items]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    const hasStructuredFilter = Boolean(normalizedName || options.type);
    const nameIds = new Set(nameMatches.map(({ id }) => id));
    const typeIds = new Set(typeMatches.map(({ id }) => id));
    const exactStructuredMatches = hasStructuredFilter ? candidates.filter((hit) =>
      (!normalizedName || nameIds.has(hit.id)) && (!options.type || typeIds.has(hit.id))) : [];
    const rankings: typeof candidates[] = [];
    if (exactStructuredMatches.length > 0) {
      const exactIds = new Set(exactStructuredMatches.map(({ id }) => id));
      rankings.push(bm25.filter(({ id }) => exactIds.has(id)), recent(exactStructuredMatches));
    } else {
      rankings.push(bm25);
      if (nameMatches.length > 0) rankings.push(recent(nameMatches));
      if (typeMatches.length > 0) rankings.push(recent(typeMatches));
    }
    if (searchTokens(query).length > 0 && bm25.length === 0 && !hasStructuredFilter) return [];
    if (!rankings.some((ranking) => ranking.length > 0)) {
      if (searchTokens(query).length > 0) return [];
      rankings.push(recent(candidates));
    }
    const ranked = rrfRank(rankings).slice(0, Math.max(1, Math.min(12, options.limit ?? 8)));
    if (ranked.length > 0) {
      const now = toUtc8Iso(this.now());
      await this.commitMutation(() => {
        for (const elementId of new Set(ranked.map(({ item }) => item.elementId))) {
          const element = this.elements.find(({ id }) => id === elementId);
          if (element) element.weight.lastRetrievedAt = now;
        }
      });
    }
    return ranked.map(({ item, score }) => ({
      id: item.id,
      elementId: item.elementId,
      name: item.name,
      type: item.type,
      fact: item.fact,
      score,
    }));
  }

  expandElement(id: string, at?: string): ElementCard {
    this.ensureGraphLoaded();
    const element = this.elements.find((candidate) => candidate.id === id);
    if (!element) throw new Error(`Unknown element: ${id}`);
    return elementViewAt(element, at);
  }

  /** Only sealed source messages are searched; open tails are native context. */
  hasSearchableRawMessages(options: Pick<RawSearchOptions, 'threadId' | 'includeUnthreaded'> = {}): boolean {
    return this.blocks.some((block) => block.l5Raw.some((message) =>
      (options.threadId === undefined || message.threadId === options.threadId
        || (options.includeUnthreaded === true && message.threadId === undefined))
      && searchTokens(message.content).length > 0));
  }

  searchRawMemory(query: string, limit = 6, options: RawSearchOptions = {}): RawSearchHit[] {
    const tokens = searchTokens(query);
    if (tokens.length === 0) return [];
    const boundedLimit = Math.max(1, Math.floor(limit));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const allowedMessages = options.messageIds ? new Set(options.messageIds) : undefined;
    let candidateIds: string[] | null | undefined;
    try {
      candidateIds = allowedMessages ? [...allowedMessages] : this.storage?.searchRawMessageIds?.(
        this.namespace ?? '',
        tokens,
        Math.min(5_000, Math.max(100, boundedLimit * 20)),
        options.threadId,
        options.includeUnthreaded,
      );
    } catch {
      candidateIds = null;
    }
    const candidates = candidateIds === null || candidateIds === undefined
      ? this.blocks.flatMap((block) => block.l5Raw.map((message, index) => ({
        id: message.id,
        block,
        index,
        message,
      }))).filter(({ message }) => options.threadId === undefined
        || message.threadId === options.threadId
        || (options.includeUnthreaded === true && message.threadId === undefined))
      : [...new Set(candidateIds)].flatMap((id) => {
        const item = this.rawMessageLookup.get(id);
        if (!item) return [];
        if (options.threadId !== undefined
          && item.message.threadId !== options.threadId
          && !(options.includeUnthreaded === true && item.message.threadId === undefined)) return [];
        return [{ id, ...item }];
      });
    if (this.deferredContentMessageIds.size > 0 && candidates.length > 0) {
      this.hydrateMessageContents(candidates.map((candidate) => candidate.id));
    }
    const ranked = bm25Rank(candidates, query, ({ message }) => searchTokens(message.content)).sort((left, right) =>
      right.score - left.score
      || right.item.message.createdAt.localeCompare(left.item.message.createdAt)
      || right.item.block.sequence - left.item.block.sequence
      || right.item.index - left.item.index
      || left.item.id.localeCompare(right.item.id));
    const page = ranked.slice(offset, offset + boundedLimit);
    if ((this.deferredContentMessageIds.size > 0 || this.deferredToolCallMessageIds.size > 0) && page.length > 0) {
      const ids: string[] = [];
      for (const { item } of page) {
        const start = Math.max(0, item.index - 1);
        const end = Math.min(item.block.l5Raw.length, item.index + 2);
        for (let i = start; i < end; i += 1) ids.push(item.block.l5Raw[i]!.id);
      }
      this.hydrateMessages(ids);
    } else {
      this.evictColdPayloads();
    }
    return page.map(({ item }) => ({
      blockId: item.block.id,
      turnRange: [item.block.startTurn, item.block.endTurn],
      message: item.message,
      nearby: item.block.l5Raw.slice(Math.max(0, item.index - 1), item.index + 2),
    }));
  }

  private isSessionMemoryEnabled(): boolean {
    if (typeof this.sessionMemoryPolicy === 'function') return this.sessionMemoryPolicy() !== false;
    return this.sessionMemoryPolicy !== false;
  }

  private isCompressedBlock(block: Pick<MemoryBlock, 'id'>): boolean {
    return this.summaryJobs.get(block.id)?.status !== 'skipped';
  }

  /**
   * Return decayed block views. Passing a threadId limits the result to that
   * conversation; omitting it intentionally returns every thread in this
   * StrataGate namespace (never another namespace).
   */
  getBlockContext(threadId?: string, blockIds?: ReadonlySet<string>): BlockContextEntry[] {
    const compressed = this.blocks.filter((block) => this.isCompressedBlock(block));
    const timeline = buildBlockTimeline(compressed);
    const blocks = threadId === undefined
      ? compressed.filter((block) => isBlockLayeredReady(block))
      : compressed.filter((block) => block.threadId === threadId && isBlockLayeredReady(block));
    const selected = blocks.filter((block) => !blockIds || blockIds.has(block.id));
    if ((this.deferredContentMessageIds.size > 0 || this.deferredToolCallMessageIds.size > 0) && selected.length > 0) {
      const messageIds = selected.flatMap((block) => block.l5Raw.map((message) => message.id));
      this.hydrateMessages(messageIds);
    }
    const entries = selected.map((block): BlockContextEntry => {
      const { age, level } = getBlockDecayView(block, timeline.get(block.id)!, this.blockDecayLambda);
      block.pointerCurrentLevel = level;
      return {
        id: block.id,
        ...(block.threadId ? { threadId: block.threadId } : {}),
        turnRange: [block.startTurn, block.endTurn],
        age,
        level,
        ...(block.surfaceCurrentLevel === undefined ? {} : { surfaceLevel: block.surfaceCurrentLevel }),
        label: blockLevelLabel(level),
        content: renderBlock(block, level),
      };
    });
    this.evictColdPayloads();
    return entries;
  }

  private forgottenSourceMessageIds(): Set<string> {
    const liveSourceIds = new Set<string>();
    const forgottenSourceIds = new Set<string>();
    for (const event of this.listAllEvents()) {
      if (event.status === 'forgotten') {
        for (const id of event.sourceMessageIds) forgottenSourceIds.add(id);
      } else if (event.status === 'active' || event.status === 'superseded') {
        for (const id of event.sourceMessageIds) liveSourceIds.add(id);
      }
    }
    for (const id of liveSourceIds) forgottenSourceIds.delete(id);
    return forgottenSourceIds;
  }

  /** Resolve stored source messages across sealed blocks and open tails, omitting forgotten provenance. */
  getRawMessagesByIds(ids: readonly string[]): RawMessage[] {
    if (ids.length === 0) return [];
    const forgotten = this.forgottenSourceMessageIds();
    const requestedIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id || seen.has(id) || forgotten.has(id)) continue;
      seen.add(id);
      requestedIds.push(id);
    }
    this.hydrateMessages(requestedIds);
    const result: RawMessage[] = [];
    for (const id of requestedIds) {
      const message = this.rawMessageLookup.get(id)?.message ?? this.openTail.find((candidate) => candidate.id === id);
      if (!message) continue;
      result.push({
        ...message,
        ...(message.toolCalls ? { toolCalls: structuredClone(message.toolCalls) } : {}),
      });
    }
    this.evictColdPayloads();
    return result;
  }

  async setBlockSurfaceLevel(id: string, level: BlockLevel): Promise<void> {
    await this.setBlockSurfaceLevels([{ id, level }]);
  }

  /** Record a whole surface pass once; unchanged values never create a snapshot or revision. */
  async setBlockSurfaceLevels(updates: readonly { id: string; level: BlockLevel }[]): Promise<number> {
    const levels = new Map(updates.map(({ id, level }) => [id, level]));
    if (levels.size === 0) return 0;
    return this.withMutationQueue(async () => {
      const byId = new Map(this.blocks.map((block) => [block.id, block]));
      const changed: { block: MemoryBlock; level: BlockLevel }[] = [];
      for (const [id, level] of levels) {
        if (!Number.isInteger(level) || level < 0 || level > 5) throw new TypeError(`Invalid block surface level: ${level}`);
        const block = byId.get(id);
        if (!block) throw new Error(`Unknown block: ${id}`);
        if (!isBlockLayeredReady(block) && level !== 5) throw new Error(`Block ${id} is not ready for surface tracking`);
        if (block.surfaceCurrentLevel !== level) changed.push({ block, level });
      }
      if (changed.length === 0) return 0;
      const pendingPointers = this.storage?.commitRecords ? this.pendingPointerUpdates() : null;
      if (this.storage?.commitRecords && pendingPointers !== null) {
        const updates = new Map(pendingPointers.map(block => [block.id, { ...block } as { id: string; pointerCurrentLevel?: BlockLevel; surfaceCurrentLevel?: BlockLevel }]));
        for (const { block, level } of changed) updates.set(block.id, { ...updates.get(block.id), id: block.id, surfaceCurrentLevel: level });
        const committed = await this.storage.commitRecords(this.namespace!, this.revision, {
          kind: 'block-pointers', blocks: [...updates.values()],
          updatedAt: toUtc8Iso(this.now()),
        });
        for (const { block, level } of changed) block.surfaceCurrentLevel = level;
        for (const update of updates.values()) Object.assign(this.committedMetadata!.blocks.find(item => item.id === update.id)!, update);
        this.revision = committed.revision;
        return changed.length;
      }
      return this.applyMutation(() => {
        for (const { block, level } of changed) block.surfaceCurrentLevel = level;
        return changed.length;
      });
    });
  }

  async expandBlock(id: string, target: unknown = 'next', source: BlockLiftSource = 'agent'): Promise<BlockContextEntry> {
    return this.withMutationQueue(async () => {
      const block = this.blocks.find((candidate) => candidate.id === id);
      if (!block) throw new Error(`Unknown block: ${id}`);
      if (!isBlockLayeredReady(block)) throw new Error(`Block ${id} is not ready for decay or expansion`);
      if ((this.deferredContentMessageIds.size > 0 || this.deferredToolCallMessageIds.size > 0) && block.l5Raw.length > 0) {
        const messageIds = block.l5Raw.map((message) => message.id);
        this.hydrateMessageContents(messageIds);
        this.hydrateMessageToolCalls(messageIds);
      }
      if (!this.isCompressedBlock(block)) {
        if (source === 'user') {
          throw new Error(`Block ${id} was archived without session compression and cannot change conversation layer`);
        }
        const requested = normalizeBlockLevel(target, 4);
        const level = (requested < 3 ? 3 : requested) as BlockLevel;
        return {
          id: block.id,
          ...(block.threadId ? { threadId: block.threadId } : {}),
          turnRange: [block.startTurn, block.endTurn] as [number, number],
          age: 0,
          level,
          label: blockLevelLabel(level),
          content: renderBlock(block, level),
        };
      }
      const compressed = this.threadBlocks(block.threadId).filter((candidate) => this.isCompressedBlock(candidate));
      const position = buildBlockTimeline(compressed).get(block.id)!;
      const { age, level: current } = getBlockDecayView(block, position, this.blockDecayLambda);
      const level = normalizeBlockLevel(target, current);
      const result: BlockContextEntry = {
        id: block.id,
        ...(block.threadId ? { threadId: block.threadId } : {}),
        turnRange: [block.startTurn, block.endTurn] as [number, number],
        age,
        level,
        ...(block.surfaceCurrentLevel === undefined ? {} : { surfaceLevel: block.surfaceCurrentLevel }),
        label: blockLevelLabel(level),
        content: renderBlock(block, level),
      };
      // Agent evidence reads cannot replace an explicit user's selection or
      // restart its decay clock. They need neither a snapshot nor a DB write.
      if (source === 'agent' && block.lastLiftedBy === 'user') return result;
      if (this.storage?.commitRecords && !this.hasPendingRecordChanges()) {
        const update = { id, pointerCurrentLevel: level, pointerAnchorLevel: level,
          pointerAnchorBlockPosition: position.latestBlockPosition, lastLiftedAt: toUtc8Iso(this.now()), lastLiftedBy: source };
        const committed = await this.storage.commitRecords(this.namespace!, this.revision, {
          kind: 'block-pointers', blocks: [update], updatedAt: update.lastLiftedAt,
        });
        Object.assign(block, update);
        Object.assign(this.committedMetadata!.blocks.find(item => item.id === id)!, update);
        this.revision = committed.revision;
        return result;
      }
      return this.applyMutation(() => {
        block.pointerCurrentLevel = level;
        block.pointerAnchorLevel = level;
        block.pointerAnchorBlockPosition = position.latestBlockPosition;
        block.lastLiftedAt = toUtc8Iso(this.now());
        block.lastLiftedBy = source;
        return result;
      });
    });
  }

  assessRetrieval(input: RetrievalAssessmentInput, batchEvidenceRefs: ReadonlySet<string>): RetrievalAssessment {
    return normalizeRetrievalAssessment(input, batchEvidenceRefs);
  }

  async recordMemoryUse(refs: readonly string[] | MemoryUseRefs, options: RecordMemoryUseOptions = {}): Promise<void> {
    const receiptId = options.receiptId?.trim();
    if (this.storage && !receiptId) throw new TypeError('Persistent recordMemoryUse requires a non-empty receiptId');
    const normalizedRefs: MemoryUseRefs = Array.isArray(refs)
      ? { eventIds: refs as readonly string[] }
      : refs as MemoryUseRefs;
    const requestedEventIds = [...new Set(normalizedRefs.eventIds ?? [])];
    const requestedElementIds = [...new Set(normalizedRefs.elementIds ?? [])];
    if (requestedElementIds.length > 0) this.ensureGraphLoaded();
    const audit = options.audit === undefined ? undefined : structuredClone(options.audit);
    const recordUseInMemory = (): void => {
      const now = toUtc8Iso(this.now());
      for (const id of requestedEventIds) {
        const event = this.findEvent(id);
        if (!event || event.status === 'forgotten' || event.status === 'archived') continue;
        event.weight.mentionCount += 1; event.weight.lastAdoptedTurn = this.currentTurn; event.updatedAt = now;
      }
      for (const id of requestedElementIds) {
        const element = this.elements.find(candidate => candidate.id === id);
        if (!element) continue;
        element.weight.mentionCount += 1; element.weight.lastAdoptedTurn = this.currentTurn; element.updatedAt = now;
      }
      if (receiptId) this.usageReceipts.set(receiptId, { id: receiptId, eventIds: requestedEventIds, elementIds: requestedElementIds,
        ...(audit === undefined ? {} : { audit }), createdAt: now });
    };
    if (receiptId) {
      const existing = this.usageReceipts.get(receiptId);
      if (existing) {
        if (!sameIds(existing.eventIds, requestedEventIds)
          || !sameIds(existing.elementIds, requestedElementIds)
          || JSON.stringify(existing.audit ?? null) !== JSON.stringify(audit ?? null)) {
          throw new Error(`Usage receipt ${receiptId} was already recorded with different memory IDs or audit metadata`);
        }
        return;
      }
    }

    if (this.storage?.commitRecords) return this.withMutationQueue(async () => {
      // Recheck inside the queue: two requests can arrive before the first
      // receipt commits. Only the first one may reinforce the memories.
      const existing = receiptId ? this.usageReceipts.get(receiptId) : undefined;
      if (existing) {
        if (!sameIds(existing.eventIds, requestedEventIds) || !sameIds(existing.elementIds, requestedElementIds)
          || JSON.stringify(existing.audit ?? null) !== JSON.stringify(audit ?? null)) throw new Error(`Usage receipt ${receiptId} was already recorded with different memory IDs or audit metadata`);
        return;
      }
      if (this.hasPendingRecordChanges()) return this.applyMutation(recordUseInMemory);
      const now = toUtc8Iso(this.now());
      const events = requestedEventIds.flatMap(id => {
        const event = this.findEvent(id);
        return event && event.status !== 'forgotten' && event.status !== 'archived' ? [event] : [];
      });
      const elements = requestedElementIds.flatMap(id => this.elements.find(element => element.id === id) ?? []);
      const receipt = receiptId ? { id: receiptId, eventIds: requestedEventIds, elementIds: requestedElementIds,
        ...(audit === undefined ? {} : { audit }), createdAt: now } : undefined;
      const agents = new Set(this.agentEvents.map(event => event.id));
      const committed = await this.storage!.commitRecords!(this.namespace!, this.revision, {
        kind: 'memory-use', eventIds: events.filter(event => !agents.has(event.id)).map(event => event.id),
        agentEventIds: events.filter(event => agents.has(event.id)).map(event => event.id),
        elementIds: elements.map(element => element.id), updatedAt: now, ...(receipt ? { receipt } : {}),
      });
      if (committed.changed) {
        for (const record of [...events, ...elements]) {
          record.weight.mentionCount += 1; record.weight.lastAdoptedTurn = this.currentTurn; record.updatedAt = now;
        }
        if (receipt) this.usageReceipts.set(receipt.id, receipt);
        const eventIds = new Set(events.map(event => event.id)), elementIds = new Set(elements.map(element => element.id));
        for (const [records, ids] of [
          [[...this.committedMetadata!.events, ...this.committedMetadata!.agentEvents], eventIds],
          [this.committedMetadata!.elements, elementIds],
        ] as const) for (const record of records) if (ids.has(record.id)) {
          record.weight.mentionCount += 1; record.weight.lastAdoptedTurn = this.currentTurn; record.updatedAt = now;
        }
        if (receipt) this.committedMetadata!.usageReceipts.push(structuredClone(receipt));
      }
      this.revision = committed.revision;
    });

    await this.commitMutation(recordUseInMemory);
  }

  async pinEvent(id: string, pinned = true): Promise<void> {
    if (this.storage?.commitRecords) return this.withMutationQueue(async () => {
      const event = this.requireEvent(id);
      const updatedAt = toUtc8Iso(this.now());
      if (this.hasPendingRecordChanges()) return this.applyMutation(() => {
        event.weight.pinned = pinned; event.updatedAt = updatedAt;
      });
      const committed = await this.storage!.commitRecords!(this.namespace!, this.revision, {
        kind: 'pin-event', id, pinned, agent: this.agentEvents.includes(event), updatedAt,
      });
      event.weight.pinned = pinned; event.updatedAt = updatedAt;
      const baseline = [...this.committedMetadata!.events, ...this.committedMetadata!.agentEvents].find(item => item.id === id)!;
      baseline.weight.pinned = pinned; baseline.updatedAt = updatedAt;
      this.revision = committed.revision;
    });
    await this.commitMutation(() => {
      const event = this.requireEvent(id);
      event.weight.pinned = pinned;
      event.updatedAt = toUtc8Iso(this.now());
    });
  }

  async forgetEvent(id: string): Promise<void> {
    await this.commitMutation(() => {
      const event = this.requireEvent(id);
      if (this.listAllEvents().some(card => card.id !== event.id && card.mergedFromEventIds?.includes(event.id))) {
        throw new Error('该原卡已参与记忆合并，请操作合并后的主卡');
      }
      event.status = 'forgotten';
      this.eventSearchCache.remove(id);
      event.updatedAt = toUtc8Iso(this.now());
    });
  }

  async restoreEvent(id: string): Promise<void> {
    await this.commitMutation(() => {
      const event = this.requireEvent(id);
      if (this.listAllEvents().some(card => card.id !== event.id && card.mergedFromEventIds?.includes(event.id))) {
        throw new Error('该原卡已参与记忆合并，不能独立恢复；请操作合并后的主卡');
      }
      event.status = 'active';
      event.updatedAt = toUtc8Iso(this.now());
    });
  }

  /** Update an existing Event card in place or link superseded Event IDs without altering raw history. */
  async updateEventByAgent(options: {
    id: string;
    title?: string;
    summary?: string;
    supersedesEventIds?: readonly string[];
  }): Promise<EventCard> {
    return this.commitMutation(() => {
      const event = this.requireEvent(options.id);
      if (event.status === 'archived' || event.status === 'forgotten') {
        throw new Error(`Cannot update ${event.status} Event: ${event.id}`);
      }
      const nextTitle = options.title !== undefined ? options.title.trim() : undefined;
      const nextSummary = options.summary !== undefined ? options.summary.trim() : undefined;
      const supersedesIds = [...new Set((options.supersedesEventIds ?? []).map((id) => id.trim()).filter(Boolean))];
      if (nextTitle === undefined && nextSummary === undefined && supersedesIds.length === 0) {
        throw new TypeError('Provide title, summary, or supersedesEventIds to update an Event');
      }
      if (!validEventMergeDraft({ title: nextTitle ?? event.title, summary: nextSummary ?? event.summary })) {
        throw new TypeError('Event title (1-200 characters) and summary (1-12,000 characters) are required');
      }
      const now = toUtc8Iso(this.now());
      const affected = new Set<string>([event.id]);
      const textChanged = (nextTitle !== undefined && nextTitle !== event.title)
        || (nextSummary !== undefined && nextSummary !== event.summary);
      if (nextTitle !== undefined) event.title = nextTitle;
      if (nextSummary !== undefined) event.summary = nextSummary;
      if (textChanged) {
        event.quotes = [];
        delete event.quotesOrigin;
      }
      for (const oldId of supersedesIds) {
        if (oldId === event.id) throw new Error('An Event cannot supersede itself');
        const old = this.requireEvent(oldId);
        if (old.status !== 'active') throw new Error(`Only active Events can be superseded: ${oldId} (${old.status})`);
        old.status = 'superseded';
        old.supersededBy = event.id;
        old.weight.forcedCap = 0.1;
        old.updatedAt = now;
        if (old.temporal.conflictsWithEventIds?.includes(event.id)) {
          old.temporal.conflictsWithEventIds = old.temporal.conflictsWithEventIds.filter((id) => id !== event.id);
        }
        event.temporal.supersedesEventIds = [...new Set([...(event.temporal.supersedesEventIds ?? []), oldId])];
        if (event.temporal.conflictsWithEventIds?.includes(oldId)) {
          event.temporal.conflictsWithEventIds = event.temporal.conflictsWithEventIds.filter((id) => id !== oldId);
        }
        affected.add(oldId);
      }
      event.updatedAt = now;
      if (textChanged) {
        this.invalidateDreamingProjections(new Set([event.id]));
        for (const experience of this.experiences) {
          if (experience.sourceEventIds.includes(event.id)) {
            experience.status = 'needs-review';
            experience.updatedAt = now;
          }
        }
        this.queueElementProjection([event.id]);
        this.queueGraphProjection([event.id], 1_000);
      }
      this.topicDirectory.reconcileDreamingEvents(this.listAllEvents(), affected, new Map(), now);
      this.validateReferences();
      return structuredClone(event);
    });
  }

  /** Apply a reviewed pair atomically. Archive the redundant card, retaining its provenance. */
  async archiveDuplicateEvent(pair: EventDuplicatePair, keepId: string): Promise<boolean> {
    return this.commitMutation(() => this.archiveDuplicateEventInMemory(pair, keepId));
  }

  /** Consolidate evidence and redirect live references in the same durable transaction. */
  async mergeDuplicateEvents(pair: EventDuplicatePair, keepId: string): Promise<boolean> {
    return this.commitMutation(() => this.archiveDuplicateEventInMemory(pair, keepId, true, true));
  }

  /** Explicit human choice: retain one searchable fact without blending contradictory evidence. */
  async selectDuplicateEvent(pair: EventDuplicatePair, keepId: string): Promise<boolean> {
    return this.commitMutation(() => this.selectDuplicateEventInMemory(pair, keepId));
  }

  private duplicateReviewSlice(): DuplicateReviewSlice {
    this.ensureGraphLoaded();
    return {
      events: structuredClone(this.events), agentEvents: structuredClone(this.agentEvents),
      elementProjectionJobs: structuredClone([...this.elementProjectionJobs.values()]),
      graphProjectionJobs: structuredClone([...this.graphProjectionJobs.values()]),
      experiences: structuredClone(this.experiences),
      memoryTopicState: this.topicDirectory.snapshot(this.listAllEvents()),
      elements: this.elements, graphNodes: this.graphNodes, graphEdges: this.graphEdges,
    };
  }

  private restoreDuplicateReviewSlice(slice: DuplicateReviewSlice): void {
    replaceArray(this.events, slice.events);
    replaceArray(this.agentEvents, slice.agentEvents ?? []);
    this.elementProjectionJobs.clear();
    for (const job of slice.elementProjectionJobs ?? []) this.elementProjectionJobs.set(job.id, job);
    this.graphProjectionJobs.clear();
    for (const job of slice.graphProjectionJobs ?? []) this.graphProjectionJobs.set(job.id, job);
    replaceArray(this.experiences, slice.experiences ?? []);
    this.topicDirectory.restore(slice.memoryTopicState);
    this.eventSearchCache.clear();
  }

  /** The server journals the inverse before the core commit, so a crash cannot lose undo evidence. */
  async reviewDuplicateEvents(pair: EventDuplicatePair, keepId: string, mode: 'merge' | 'select',
    prepareUndo: (undo: DuplicateReviewUndo) => void, draft?: EventMergeDraft, origin: 'automatic' | 'manual' = 'automatic'): Promise<boolean> {
    if (draft !== undefined && !validEventMergeDraft(draft)) throw new TypeError('Invalid merged memory draft');
    const applied = await this.commitMutation(() => {
      const before = this.duplicateReviewSlice();
      const ok = mode === 'select' ? this.selectDuplicateEventInMemory(pair, keepId)
        : this.archiveDuplicateEventInMemory(pair, keepId, true, true, draft, origin === 'manual');
      if (!ok) return false;
      this.topicDirectory.synchronize(this.listAllEvents(), toUtc8Iso(this.now()));
      const after = this.duplicateReviewSlice();
      const changes: DuplicateReviewUndo['changes'] = [];
      for (const collection of ['events', 'agentEvents', 'elementProjectionJobs', 'graphProjectionJobs', 'experiences'] as const) {
        const old = new Map<string, unknown>((before[collection] ?? []).map(value => [value.id, value]));
        const current = new Map<string, unknown>((after[collection] ?? []).map(value => [value.id, value]));
        for (const id of new Set([...old.keys(), ...current.keys()])) {
          if (undoJson(old.get(id)) !== undoJson(current.get(id))) changes.push({ collection, id, before: old.get(id) ?? null, after: current.get(id) ?? null });
        }
      }
      if (!changes.length) return false; // Replayed choices must not replace the original inverse.
      const affectedEventIds = changes.filter(change => change.collection === 'events' || change.collection === 'agentEvents').map(change => change.id);
      try {
        prepareUndo({ version: 1, changes, affectedEventIds,
          derivedFingerprint: duplicateUndoDerived(after, affectedEventIds),
          projectionFingerprint: duplicateUndoProjections(after, affectedEventIds), topicBefore: before.memoryTopicState, topicAfter: after.memoryTopicState });
      } catch (error) { this.restoreDuplicateReviewSlice(before); throw error; }
      return true;
    });
    // A merge rewrites the kept card's body (merged title/summary), so its
    // stored vector now describes older text and the merged-in facts would stay
    // semantically unreachable. The drop runs outside the mutation; if it fails,
    // the read-path fingerprint check still refuses the stale vector and
    // re-embeds it.
    if (applied && mode === 'merge') this.deleteEventVector(keepId);
    return applied;
  }

  /** Restore only this operation's changed records. Unrelated writes and original evidence survive. */
  async undoDuplicateReview(undo: DuplicateReviewUndo): Promise<boolean> {
    this.ensureGraphLoaded();
    return this.commitMutation(() => {
      const current = this.duplicateReviewSlice();
      const find = ({ collection, id }: DuplicateReviewUndo['changes'][number]) => current[collection]?.find(value => value.id === id);
      // Already restored after an interrupted journal checkpoint is safe to acknowledge again.
      if (undo.changes.every(change => undoJson(find(change)) === undoJson(change.before))) return true;
      if (undo.version !== 1 || undo.changes.some(change => undoJson(find(change)) !== undoJson(change.after))
        || undo.derivedFingerprint !== duplicateUndoDerived(current, undo.affectedEventIds)
        || undoJson(durableDreamingState(current.memoryTopicState)) !== undoJson(durableDreamingState(undo.topicAfter))
        || undo.projectionFingerprint !== duplicateUndoProjections(current, undo.affectedEventIds)) {
        throw new Error('处理后记忆已被编辑、采用或后台投影已更新，无法安全撤销；新数据已保留。');
      }
      for (const change of undo.changes) {
        if (change.collection === 'events' || change.collection === 'agentEvents') {
          const cards = this[change.collection];
          const index = cards.findIndex(card => card.id === change.id);
          if (index >= 0) cards.splice(index, 1, ...(change.before ? [structuredClone(change.before) as EventCard] : []));
          else if (change.before) cards.push(structuredClone(change.before) as EventCard);
        } else if (change.collection === 'experiences') {
          const index = this.experiences.findIndex(item => item.id === change.id);
          if (index >= 0) this.experiences.splice(index, 1);
          if (change.before) this.experiences.push(structuredClone(change.before) as import('./types.js').Experience);
        } else {
          const jobs = this[change.collection] as Map<string, unknown>;
          jobs.delete(change.id);
          if (change.before) jobs.set(change.id, structuredClone(change.before));
        }
      }
      this.topicDirectory.restore(undo.topicBefore);
      return true;
    });
  }

  private selectDuplicateEventInMemory(pair: EventDuplicatePair, keepId: string): boolean {
      if (keepId !== pair.leftId && keepId !== pair.rightId) throw new TypeError('Keeper must belong to the reviewed pair');
      const left = this.requireEvent(pair.leftId); const right = this.requireEvent(pair.rightId);
      const kept = keepId === left.id ? left : right; const archived = kept === left ? right : left;
      if (archived.status === 'archived' && archived.supersededBy === kept.id && kept.status === 'active') {
        return !kept.mergedFromEventIds?.includes(archived.id);
      }
      if (![left, right].every(card => card.status === 'active' || card.status === 'superseded')
        || archived.weight.pinned || eventDuplicateFingerprint(left) !== pair.leftFingerprint
        || eventDuplicateFingerprint(right) !== pair.rightFingerprint
        || this.listAllEvents().some(card => card.id !== archived.id && card.mergedFromEventIds?.includes(archived.id))) return false;
      // Keep originals, receipts and historical relation targets intact. This is a choice, not a merge.
      kept.status = 'active';
      kept.supersededBy = null;
      archived.status = 'archived';
      // Archiving removes it from current retrieval; it does not revise an existing version chain.
      archived.supersededBy ??= kept.id;
      kept.updatedAt = archived.updatedAt = toUtc8Iso(this.now());
      // Contents and historical relation targets are unchanged; status-aware views use the new revision.
      // As with restore/forget, this choice must not enqueue fresh model work.
      return true;
  }

  /** Mutation queue must already be held; extraction saves its new card and old-card archive together. */
  private archiveDuplicateEventInMemory(pair: EventDuplicatePair, keepId: string, queueProjections = true, consolidate = false, draft?: EventMergeDraft, manual = false): boolean {
    this.ensureGraphLoaded();
    if (keepId !== pair.leftId && keepId !== pair.rightId) throw new TypeError('Keeper must belong to the reviewed pair');
    const left = this.requireEvent(pair.leftId); const right = this.requireEvent(pair.rightId);
    const kept = keepId === left.id ? left : right; const duplicate = kept === left ? right : left;
    // A crash after the core commit but before the maintenance checkpoint is harmless.
    if (duplicate.status === 'archived' && (duplicate.supersededBy === kept.id
      || consolidate && kept.mergedFromEventIds?.includes(duplicate.id))) return true;
    // A confirmed manual draft may describe chronology. Preserve its original links
    // rather than applying automatic duplicate-collapse rules or redirecting them.
    const preserveHistory = manual && consolidate && !!draft;
    if ((preserveHistory ? !!eventDuplicateManualMergeBlockReason(kept, duplicate) : left.status !== 'active' || right.status !== 'active') || duplicate.weight.pinned
      || eventDuplicateFingerprint(left) !== pair.leftFingerprint || eventDuplicateFingerprint(right) !== pair.rightFingerprint
      || !(consolidate ? draft ? eventDuplicateStructuralCompatible(left, right) : eventDuplicateMergeCompatible(left, right) : eventDuplicateCompatible(left, right))) return false;
    if (preserveHistory && this.listAllEvents().some(card => card.id !== duplicate.id && card.mergedFromEventIds?.includes(duplicate.id))) return false;
    const changedIds = [kept.id];
    if (consolidate) {
      const all = this.listAllEvents().filter(event => event.status !== 'archived' && event.status !== 'forgotten');
      // Collapsing either end of an existing chronology path would create a cycle or erase a progression.
      const edges = new Map<string, string[]>();
      const edge = (a: string, b: string) => edges.set(a, [...(edges.get(a) ?? []), b]);
      for (const event of all) {
        if (event.temporal.sameEventId) edge(event.temporal.sameEventId, event.id);
        for (const id of event.temporal.beforeEventIds ?? []) edge(event.id, id);
        for (const id of [...event.temporal.afterEventIds ?? [], ...event.temporal.supersedesEventIds ?? []]) edge(id, event.id);
      }
      const reaches = (start: string, target: string) => {
        const seen = new Set<string>(); const pending = [...edges.get(start) ?? []];
        while (pending.length) { const id = pending.pop()!; if (id === target) return true;
          if (!seen.has(id)) { seen.add(id); for (const item of edges.get(id) ?? []) pending.push(item); } }
        return false;
      };
      if (!preserveHistory && (reaches(left.id, right.id) || reaches(right.id, left.id)
        || left.temporal.sameEventId === right.id || right.temporal.sameEventId === left.id
        || left.temporal.conflictsWithEventIds?.includes(right.id) || right.temporal.conflictsWithEventIds?.includes(left.id))) return false;
      const union = (a: readonly string[] = [], b: readonly string[] = []) => [...new Set([...a, ...b])];
      const secondaryText = kept.title !== duplicate.title && !duplicate.summary.includes(duplicate.title)
        ? `${duplicate.title}\n${duplicate.summary}` : duplicate.summary;
      kept.summary = draft ? draft.summary.trim() : union([kept.summary], [secondaryText]).join('\n\n');
      if (draft) kept.title = draft.title.trim();
      kept.quotes = union(kept.quotes, duplicate.quotes);
      kept.tags = union(kept.tags, duplicate.tags);
      kept.sourceMessageIds = union(kept.sourceMessageIds, duplicate.sourceMessageIds);
      kept.mergedFromEventIds = union(kept.mergedFromEventIds, [duplicate.id, ...duplicate.mergedFromEventIds ?? []]);
      const criticalities = ['routine', 'preference', 'identity', 'safety'] as const;
      kept.criticality = criticalities[Math.max(criticalities.indexOf(kept.criticality), criticalities.indexOf(duplicate.criticality))]!;
      const temporal = preserveHistory ? { ...kept.temporal } : { ...duplicate.temporal, ...kept.temporal };
      for (const key of ['happenedStart', 'happenedEnd', 'status', 'eventType', 'precision', 'basis', 'originalText'] as const) {
        const primary = kept.temporal[key]; const secondary = duplicate.temporal[key];
        if (!preserveHistory && (!primary || primary === 'unknown' || primary === 'other') && secondary && secondary !== 'unknown' && secondary !== 'other') {
          // Both fields share the same scalar key; compatibility has already rejected contradictory facts.
          (temporal as Record<string, unknown>)[key] = secondary;
        }
      }
      for (const key of ['participants', 'participantNodeIds', 'beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds'] as const) {
        if (preserveHistory && key !== 'participants' && key !== 'participantNodeIds') continue;
        const values = union(kept.temporal[key], duplicate.temporal[key]);
        if (values.length) temporal[key] = values;
      }
      kept.temporal = temporal;
      // Archived originals and use receipts remain audit evidence. Only live Event relations are redirected.
      for (const event of preserveHistory ? [] : all.filter(event => event.id !== duplicate.id)) {
        const original = JSON.stringify(event.temporal);
        if (event.temporal.sameEventId === duplicate.id) event.temporal.sameEventId = kept.id;
        if (event.temporal.sameEventId === event.id) delete event.temporal.sameEventId;
        for (const key of ['beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds'] as const) {
          if (event.temporal[key]) event.temporal[key] = union(event.temporal[key]!.map(id => id === duplicate.id ? kept.id : id)).filter(id => id !== event.id);
        }
        if (JSON.stringify(event.temporal) !== original) { event.updatedAt = toUtc8Iso(this.now()); changedIds.push(event.id); }
      }
    }
    // Do not break another Event's explicit chronology/relationship anchor.
    if (!consolidate && this.listAllEvents().some((event) => event.id !== duplicate.id && event.status !== 'forgotten' && event.status !== 'archived'
      && (event.temporal.sameEventId === duplicate.id || ['beforeEventIds', 'afterEventIds', 'supersedesEventIds', 'conflictsWithEventIds', 'relatedEventIds']
        .some((key) => (event.temporal[key as 'beforeEventIds'] ?? []).includes(duplicate.id))))) return false;
    duplicate.status = 'archived';
    if (!preserveHistory || !duplicate.supersededBy) duplicate.supersededBy = kept.id;
    duplicate.updatedAt = toUtc8Iso(this.now());
    if (consolidate && !preserveHistory) {
      for (const experience of this.experiences) {
        if (!experience.sourceEventIds.includes(duplicate.id)) continue;
        experience.sourceEventIds = [...new Set(experience.sourceEventIds.map(id => id === duplicate.id ? kept.id : id))];
        experience.updatedAt = duplicate.updatedAt;
      }
    }
    // Preserve real adoption history without recording another use or replacing it with the current turn.
    kept.weight.mentionCount = Math.max(kept.weight.mentionCount, duplicate.weight.mentionCount);
    kept.weight.lastAdoptedTurn = Math.max(kept.weight.lastAdoptedTurn, duplicate.weight.lastAdoptedTurn);
    kept.weight.floorWeight = Math.max(kept.weight.floorWeight, duplicate.weight.floorWeight);
    kept.updatedAt = duplicate.updatedAt;
    if (queueProjections) {
      this.queueElementProjection([...new Set(changedIds)]);
      this.queueGraphProjection([...new Set(changedIds)], 1_000);
    } else if (consolidate && changedIds.some(id => id !== kept.id)) {
      const references = [...new Set(changedIds.filter(id => id !== kept.id))];
      this.queueElementProjection(references);
      this.queueGraphProjection(references, 1_000);
    }
    return true;
  }

  async close(): Promise<void> {
    this.eventSearchCache.clear();
    await this.storage?.close?.();
  }

  private normalizeExternalAction(value: unknown): ExternalMemoryAction {
    const action = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return action === 'ADD' || action === 'MERGE' || action === 'SUPERSEDE'
      || action === 'CONFLICT' || action === 'IGNORE' ? action : 'IGNORE';
  }

  private requireExternalMemoryImportJob(id: string): ExternalMemoryImportJob {
    const job = this.externalMemoryImportJobs.get(id.trim());
    if (!job) throw new Error(`Unknown external memory import job: ${id}`);
    return job;
  }

  private formatExternalCandidateSource(
    original: ExternalMemoryCandidate,
    candidate: ExternalMemoryCandidate,
  ): string {
    const lines = [
      `标题：${original.title}`,
      `摘要：${original.summary}`,
    ];
    const narrative = (original.narrative ?? candidate.narrative)?.trim();
    if (narrative && narrative !== original.summary.trim()) {
      lines.push(`详细上下文：${narrative}`);
    }
    const quotes = original.quotes?.length ? original.quotes : candidate.quotes;
    if (quotes?.length) {
      lines.push(`原话引用：\n${quotes.map((quote) => `- ${quote}`).join('\n')}`);
    }
    const temporal = original.temporal ?? candidate.temporal;
    if (temporal) {
      const timeParts = [
        temporal.happenedStart
          ? `发生时间：${temporal.happenedStart}${temporal.happenedEnd ? ` ~ ${temporal.happenedEnd}` : ''}`
          : '',
        temporal.originalText ? `原始时间表达：${temporal.originalText}` : '',
        temporal.mentionedAt ? `提及时间：${temporal.mentionedAt}` : '',
      ].filter(Boolean);
      if (timeParts.length > 0) lines.push(timeParts.join('；'));
    }
    return lines.join('\n');
  }

  private createExternalSourceBlock(
    text: string,
    importedAt: string,
    candidateSources: ReadonlyArray<{ index: number; title: string; content: string }> = [],
  ): { block: MemoryBlock; messageIdByIndex: Map<number, string> } {
    const blockId = this.idFactory('blk');
    const threadId = `external-import:${blockId}`;
    const messageIdByIndex = new Map<number, string>();
    const messages: RawMessage[] = candidateSources.length > 0
      ? candidateSources.map((item) => {
          const message: RawMessage = {
            id: this.idFactory('msg'),
            role: 'user',
            content: item.content,
            createdAt: importedAt,
            threadId,
          };
          messageIdByIndex.set(item.index, message.id);
          return message;
        })
      : [{
          id: this.idFactory('msg'),
          role: 'user',
          content: text,
          createdAt: importedAt,
          threadId,
        }];
    const firstLine = text.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? 'External AI memory import';
    const title = candidateSources.length === 1
      ? candidateSources[0]!.title
      : candidateSources.length > 1
        ? `外部记忆导入（${candidateSources.length} 条）：${candidateSources[0]!.title}`
        : firstLine;
    const summaryText = candidateSources.length > 0
      ? candidateSources.map((item) => item.title).join('；')
      : text.replace(/\s+/gu, ' ').trim();
    const keypoints = candidateSources.length > 0
      ? candidateSources.slice(0, 8).map((item) => item.title)
      : text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(0, 8);
    const block: MemoryBlock = {
      id: blockId,
      threadId,
      sequence: this.nextBlockSequence(),
      startTurn: 1,
      endTurn: 1,
      createdAt: importedAt,
      l0Title: title.slice(0, 80),
      l0Tags: ['external-memory-import'],
      l1Summary: summaryText.slice(0, 500),
      l2Keypoints: keypoints,
      shouldExtract: false,
      processingStatus: 'ready',
      ...deterministicBlockLayers(messages),
      pointerCurrentLevel: 5,
      surfaceCurrentLevel: 5,
      pointerAnchorLevel: 5,
      pointerAnchorBlockPosition: 1,
      lastLiftedAt: null,
      lastLiftedBy: null,
    };
    this.blocks.push(block);
    this.indexRawBlock(block);
    this.markRawMessagesForUpsert(block.l5Raw);
    return { block, messageIdByIndex };
  }

  /** Synthetic provenance block for one agent-recorded fact (see recordAgentEvent). */
  private createAgentSourceBlock(text: string, recordedAt: string, tags: readonly string[]): MemoryBlock {
    const blockId = this.idFactory('blk');
    const threadId = `agent-memory:${blockId}`;
    const message: RawMessage = {
      id: this.idFactory('msg'),
      role: 'user',
      content: text,
      createdAt: recordedAt,
      threadId,
    };
    const firstLine = text.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? 'Agent-recorded memory';
    const block: MemoryBlock = {
      id: blockId,
      threadId,
      sequence: this.nextBlockSequence(),
      startTurn: 1,
      endTurn: 1,
      createdAt: recordedAt,
      l0Title: firstLine.slice(0, 80),
      l0Tags: ['agent-memory', ...tags],
      l1Summary: text.replace(/\s+/gu, ' ').trim().slice(0, 500),
      l2Keypoints: text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(0, 8),
      shouldExtract: false,
      processingStatus: 'ready',
      ...deterministicBlockLayers([message]),
      pointerCurrentLevel: 5,
      surfaceCurrentLevel: 5,
      pointerAnchorLevel: 5,
      pointerAnchorBlockPosition: 1,
      lastLiftedAt: null,
      lastLiftedBy: null,
    };
    this.blocks.push(block);
    this.indexRawBlock(block);
    this.markRawMessagesForUpsert(block.l5Raw);
    return block;
  }

  /**
   * Record one agent-authored fact as a long-term Event in the isolated
   * agent-events pool, after a pre-write duplicate/conflict gate:
   * normalized text-identical duplicates reinforce the existing active card;
   * ambiguous overlap gets one model adjudication reusing the external-memory
   * decision contract; clear-new facts write directly.
   *
   * The gate follows the same claim → model → commit shape as the Block
   * summarizer/extractor: phase 1 (mutation) runs the deterministic gate,
   * phase 2 runs the decider WITHOUT holding the mutation queue so concurrent
   * writes are never blocked, phase 3 (mutation) re-checks duplicates and
   * applies the decision. Reinforcement is applied inline inside a mutation
   * (recordMemoryUse would nest commitMutation and deadlock) and the pre-write
   * search MUST pass trackRetrieval:false for the same reason.
   */
  async recordAgentEvent(options: AgentEventRecordOptions): Promise<AgentEventRecordResult> {
    const content = options.content.trim();
    if (!content) throw new TypeError('Agent memory content must not be empty');
    const title = options.title?.trim();
    if (title !== undefined && (!title || title.length > 200)) {
      throw new TypeError('Agent memory title must contain 1-200 characters');
    }
    if (options.category !== undefined && !['preference', 'decision', 'correction', 'fact'].includes(options.category)) {
      throw new TypeError(`Unknown agent memory category: ${String(options.category)}`);
    }
    const explicitSupersedes = [...new Set((options.supersedesEventIds ?? []).map((id) => id.trim()).filter(Boolean))];
    const topK = Math.max(1, Math.min(20, Math.floor(options.topK ?? 5)));
    const decider = options.decider;

    // Phase 1 (mutation held): deterministic gate. Duplicates reinforce,
    // clear-new facts write, no-decider ambiguity conflict-marks — none of
    // these need a model. Only an ambiguous fact WITH an adjudicator defers.
    const gate = await this.commitMutation(async (): Promise<AgentEventGateOutcome> => {
      const now = toUtc8Iso(options.importedAt ?? this.now());
      const candidate = agentEventCandidate(content, title, options.category, now, options.threadId?.trim() || undefined);
      if (explicitSupersedes.length > 0) {
        for (const id of explicitSupersedes) {
          const existing = this.findEvent(id);
          if (!existing) throw new Error(`Unknown event to supersede: ${id}`);
          if (existing.status !== 'active') throw new Error(`Only active Events can be superseded: ${id} (${existing.status})`);
        }
        return {
          phase: 'done',
          result: this.writeAgentEvent(candidate, 'SUPERSEDED', 'explicit', explicitSupersedes, {
            now,
            matchedEventIds: explicitSupersedes,
            supersedes: true,
            ...(options.reason?.trim() ? { reason: options.reason.trim().slice(0, 500) } : {}),
          }),
        };
      }
      const candidateTokens = searchTokens(`${candidate.title} ${candidate.summary}`);
      const reinforced = this.scanAgentEventDuplicates(candidate, now);
      if (reinforced) return { phase: 'done', result: reinforced };

      const query = `${candidate.title} ${candidate.summary}`.trim();
      const matches = await this.searchEvents(query, { limit: topK, trackRetrieval: false });
      const matchedEventIds = matches.map(({ event }) => event.id);
      const ambiguous = matches
        .filter(({ event }) => tokenContainment(candidateTokens, searchTokens(`${event.title} ${event.summary}`)) >= AGENT_EVENT_AMBIGUOUS)
        .map(({ event }) => event.id);

      if (ambiguous.length === 0) {
        if (options.category === 'correction' && decider && matches.length > 0) {
          return { phase: 'adjudicate', candidate, matches, ambiguous: [], matchedEventIds, fallbackConflicts: false, now };
        }
        return { phase: 'done', result: this.writeAgentEvent(candidate, 'ADDED', 'clear-new', [], { now, matchedEventIds }) };
      }
      if (!decider) {
        return { phase: 'done', result: this.writeAgentEvent(candidate, 'CONFLICT_MARKED', 'heuristic-conflict', ambiguous, {
          now,
          matchedEventIds,
          conflicts: true,
          reason: '存在语义相关的既有记忆且当前没有可用的仲裁器，已标记冲突',
        }) };
      }
      return { phase: 'adjudicate', candidate, matches, ambiguous, matchedEventIds, fallbackConflicts: true, now };
    });
    if (gate.phase === 'done') return gate.result;
    // Unreachable: the adjudicate branch requires a decider.
    if (!decider) throw new Error('StrataGate agent memory adjudicator is missing');

    // Phase 2 (no mutation held): the model call. Concurrent writes in this
    // namespace proceed while the adjudication is in flight.
    let decision: ExternalMemoryDecision | undefined;
    try {
      decision = await decider({
        candidate: structuredClone(gate.candidate),
        matches: structuredClone(gate.matches),
      });
    } catch {
      decision = undefined;
    }

    // Phase 3 (mutation held): apply with fresh duplicate re-checks — another
    // write may have landed the same fact while the adjudication ran.
    return this.commitMutation(() => {
      const now = toUtc8Iso(this.now());
      const reinforced = this.scanAgentEventDuplicates(gate.candidate, now);
      if (reinforced) return reinforced;
      if (!decision) {
        if (!gate.fallbackConflicts) {
          return this.writeAgentEvent(gate.candidate, 'ADDED', 'clear-new', [], {
            now,
            matchedEventIds: gate.matchedEventIds,
          });
        }
        return this.writeAgentEvent(gate.candidate, 'CONFLICT_MARKED', 'decider-error', gate.ambiguous, {
          now,
          matchedEventIds: gate.matchedEventIds,
          conflicts: true,
          reason: '仲裁器调用失败，已按冲突标记写入',
        });
      }
      return this.applyAgentEventDecision(gate, decision, now);
    });
  }

  /** Text equality is deterministic; token overlap only nominates semantic review candidates. */
  private scanAgentEventDuplicates(
    candidate: ExternalMemoryCandidate,
    now: string,
  ): AgentEventRecordResult | null {
    const live = this.listAllEvents()
      .filter((event) => event.status === 'active');
    const candidateFingerprint = externalMemoryFingerprint(candidate);
    const candidateSummary = normalizeSearchText(candidate.summary);
    const exact = live.find((event) => externalMemoryFingerprint(event) === candidateFingerprint)
      ?? this.agentEvents.find((event) => event.status === 'active'
        && normalizeSearchText(event.summary) === candidateSummary);
    if (exact) return this.reinforceAgentEvent(exact, 'exact-duplicate', now);
    return null;
  }

  private applyAgentEventDecision(
    gate: { candidate: ExternalMemoryCandidate; ambiguous: readonly string[]; matchedEventIds: readonly string[] },
    decision: ExternalMemoryDecision,
    now: string,
  ): AgentEventRecordResult {
    const allowed = new Set(gate.matchedEventIds);
    const existingEventIds = [...new Set((decision.existingEventIds ?? []).filter((id) => allowed.has(id)))];
    const requestedAction = this.normalizeExternalAction(decision.action);
    const confidence = Number.isFinite(decision.confidence)
      ? Math.max(0, Math.min(1, decision.confidence!))
      : 0.5;
    const reason = typeof decision.reason === 'string' && decision.reason.trim()
      ? decision.reason.trim().slice(0, 500)
      : undefined;
    const mergedCandidate = decision.mergedCandidate
      && typeof decision.mergedCandidate.title === 'string' && decision.mergedCandidate.title.trim()
      && typeof decision.mergedCandidate.summary === 'string' && decision.mergedCandidate.summary.trim()
      ? {
          // The model returns the merged body, but it is not the authority for
          // the recording session or its source relation. Keep the original
          // candidate metadata so a legal title/summary-only response still
          // cites the real conversation instead of creating synthetic source.
          ...gate.candidate,
          ...decision.mergedCandidate,
          temporal: {
            ...(gate.candidate.temporal ?? {}),
            ...(decision.mergedCandidate.temporal ?? {}),
            ...(gate.candidate.temporal?.threadId
              ? { threadId: gate.candidate.temporal.threadId }
              : {}),
          },
        }
      : undefined;

    if (requestedAction === 'IGNORE') {
      return {
        action: 'IGNORED', gate: 'decider', recorded: false,
        existingEventIds, matchedEventIds: [...gate.matchedEventIds], confidence,
        ...(reason ? { reason } : {}),
      };
    }
    if ((requestedAction === 'MERGE' || requestedAction === 'SUPERSEDE')
      && (existingEventIds.length === 0 || confidence < EXTERNAL_MEMORY_AUTO_APPLY_CONFIDENCE
        || existingEventIds.some((id) => this.findEvent(id)?.status !== 'active'))) {
      // Historical cards remain semantic references, but only current active
      // cards may be replaced. Check inside the final mutation: a target can
      // change while the decider runs. Downgrade the whole decision rather
      // than partially applying it or redirecting it to a successor.
      // A downgraded decision must preserve the newly observed fact verbatim.
      // The model's merged text may omit details that made the target unsafe.
      return this.writeAgentEvent(gate.candidate, 'CONFLICT_MARKED', 'decider', existingEventIds, {
        now,
        matchedEventIds: gate.matchedEventIds,
        confidence,
        conflicts: true,
        downgradedFrom: requestedAction as 'MERGE' | 'SUPERSEDE',
        ...(reason ? { reason } : {}),
      });
    }
    switch (requestedAction) {
      case 'ADD':
        return this.writeAgentEvent(mergedCandidate ?? gate.candidate, 'ADDED', 'decider', [], {
          now, matchedEventIds: gate.matchedEventIds, confidence, ...(reason ? { reason } : {}),
        });
      case 'MERGE':
      case 'SUPERSEDE':
        return this.writeAgentEvent(mergedCandidate ?? gate.candidate, requestedAction === 'MERGE' ? 'MERGED' : 'SUPERSEDED', 'decider', existingEventIds, {
          now, matchedEventIds: gate.matchedEventIds, confidence, supersedes: true, ...(reason ? { reason } : {}),
        });
      default:
        return this.writeAgentEvent(gate.candidate, 'CONFLICT_MARKED', 'decider', existingEventIds, {
          now, matchedEventIds: gate.matchedEventIds, confidence, conflicts: true, ...(reason ? { reason } : {}),
        });
    }
  }

  private reinforceAgentEvent(
    event: EventCard,
    gate: AgentEventRecordResult['gate'],
    now: string,
  ): AgentEventRecordResult {
    // Inline mutation only: recordMemoryUse would await commitMutation and
    // deadlock the queue this gate already holds.
    event.weight.mentionCount += 1;
    event.weight.lastAdoptedTurn = this.currentTurn;
    event.updatedAt = now;
    return {
      action: 'REINFORCED',
      gate,
      recorded: false,
      reinforcedEventId: event.id,
      existingEventIds: [event.id],
      matchedEventIds: [event.id],
      confidence: 1,
      weight: Number(memoryWeightAt(event, this.currentTurn, this.eventDecayLambda).toFixed(3)),
    };
  }

  /**
   * Provenance for one agent recording: cite the real conversation messages of
   * the recording session — the most recent open-tail user/assistant messages
   * when available, otherwise the latest sealed block of that thread. Only
   * when the session has no ingested messages at all does a synthetic
   * provenance block get created (mirroring the external-import fallback).
   */
  private resolveAgentEventProvenance(
    candidate: ExternalMemoryCandidate,
    threadId: string | undefined,
    now: string,
  ): { messageIds: string[]; sourceBlockId?: string; synthetic: boolean } {
    const real = threadId
      ? this.listOpenTail(threadId).filter((message) => message.role === 'user' || message.role === 'assistant')
      : [];
    if (real.length > 0) {
      // A recording happens inside one turn. Cite that turn's user message
      // and any assistant/tool evidence that follows it, rather than letting
      // an older open-tail turn leak into the provenance window.
      let latestUser = -1;
      for (let index = real.length - 1; index >= 0; index -= 1) {
        if (real[index]!.role === 'user') {
          latestUser = index;
          break;
        }
      }
      const currentTurn = latestUser >= 0 ? real.slice(latestUser) : real;
      return { messageIds: currentTurn.slice(-AGENT_EVENT_PROVENANCE_LIMIT).map(({ id }) => id), synthetic: false };
    }
    const sealed = threadId
      ? this.blocks.filter((block) => block.threadId === threadId && block.l5Raw.length > 0)
      : [];
    const last = sealed.at(-1);
    if (last) {
      return {
        messageIds: last.l5Raw.slice(-AGENT_EVENT_PROVENANCE_LIMIT).map(({ id }) => id),
        sourceBlockId: last.id,
        synthetic: false,
      };
    }
    const source = this.createAgentSourceBlock(candidate.summary, now, candidate.tags ?? []);
    return { messageIds: [source.l5Raw[0]!.id], sourceBlockId: source.id, synthetic: true };
  }

  private writeAgentEvent(
    candidate: ExternalMemoryCandidate,
    action: AgentEventRecordResult['action'],
    gate: AgentEventRecordResult['gate'],
    targetIds: readonly string[],
    opts: {
      now: string
      matchedEventIds: readonly string[]
      confidence?: number
      reason?: string
      downgradedFrom?: 'MERGE' | 'SUPERSEDE'
      supersedes?: boolean
      conflicts?: boolean
    },
  ): AgentEventRecordResult {
    const criticality: MemoryCriticality = candidate.memoryKind === 'preference' ? 'preference' : 'routine';
    const threadId = typeof candidate.temporal?.threadId === 'string' && candidate.temporal.threadId.trim()
      ? candidate.temporal.threadId
      : undefined;
    const provenance = this.resolveAgentEventProvenance(candidate, threadId, opts.now);
    const input: AgentEventCardInput = {
      ...candidate,
      sourceMessageIds: provenance.messageIds,
      ...(provenance.sourceBlockId !== undefined ? { sourceBlockId: provenance.sourceBlockId } : {}),
      scope: 'user',
      criticality,
      temporal: {
        ...(candidate.temporal ?? {}),
        // Replacement links come only from the validated decision targets,
        // never from relationship fields supplied in a merged candidate.
        supersedesEventIds: opts.supersedes ? [...targetIds] : [],
        ...(opts.conflicts ? { conflictsWithEventIds: [...targetIds] } : {}),
      },
    };
    const event = provenance.synthetic
      ? this.addEventInMemory(input as EventCardInput, this.agentEvents)
      : this.addAgentEventInMemory(input, this.agentEvents);
    if (opts.conflicts && targetIds.length > 0) {
      for (const id of targetIds) {
        const existing = this.findEvent(id);
        if (!existing || existing.id === event.id) continue;
        existing.temporal.conflictsWithEventIds = [...new Set([...(existing.temporal.conflictsWithEventIds ?? []), event.id])];
        existing.updatedAt = opts.now;
      }
    }
    this.queueElementProjection([event.id]);
    this.queueGraphProjection([event.id], 2_000);
    return {
      action,
      gate,
      recorded: true,
      eventId: event.id,
      existingEventIds: [...targetIds],
      matchedEventIds: [...opts.matchedEventIds],
      ...(opts.confidence !== undefined ? { confidence: opts.confidence } : {}),
      ...(opts.downgradedFrom !== undefined ? { downgradedFrom: opts.downgradedFrom } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      ...(provenance.sourceBlockId !== undefined ? { sourceBlockId: provenance.sourceBlockId } : {}),
      sourceMessageIds: provenance.messageIds,
      weight: Number(memoryWeightAt(event, this.currentTurn, this.eventDecayLambda).toFixed(3)),
    };
  }

  private addEventInMemory(input: EventCardInput, pool: EventCard[] = this.events): EventCard {
    const event = this.buildPassiveEventCard(input);
    if (this.listAllEvents().some((candidate) => candidate.id === event.id)) throw new Error(`Duplicate event ID: ${event.id}`);
    pool.push(event);
    for (const supersededId of event.temporal.supersedesEventIds ?? []) {
      const old = this.findEvent(supersededId);
      if (!old || old.id === event.id) continue;
      old.status = 'superseded'; old.supersededBy = event.id; old.weight.forcedCap = 0.1; old.updatedAt = event.createdAt;
    }
    return event;
  }

  private buildPassiveEventCard(input: EventCardInput): EventCard {
    const sourceBlock = this.blocks.find((block) => block.id === input.sourceBlockId);
    if (!sourceBlock) throw new Error(`Unknown source block: ${input.sourceBlockId}`);
    const validIds = new Set(sourceBlock.l5Raw.map((message) => message.id));
    const requestedRefs = [...new Set(input.sourceMessageIds.filter((id) => validIds.has(id)))];
    return this.buildEventCard(input, {
      sourceMessageIds: requestedRefs.length > 0 ? requestedRefs : sourceBlock.l5Raw.map((message) => message.id),
      sourceBlockId: sourceBlock.id,
      formedTurn: isSyntheticSourceThreadId(sourceBlock.threadId) ? this.currentTurn : sourceBlock.endTurn,
      now: toUtc8Iso(this.now()), criticality: input.criticality ?? 'routine',
    });
  }

  /**
   * Agent-recorded variant: provenance may cite real conversation messages
   * (open tail or sealed blocks) directly, with no source block. Every cited
   * message must exist in the store; the lifecycle clock starts at the
   * current turn.
   */
  private addAgentEventInMemory(input: AgentEventCardInput, pool: EventCard[]): EventCard {
    const known = new Set([...this.openTail.map((message) => message.id), ...this.rawMessageLookup.keys()]);
    const unknown = input.sourceMessageIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(`Agent event cites unknown source messages: ${unknown.join(', ')}`);
    }
    const now = toUtc8Iso(this.now());
    const criticality = input.criticality ?? 'routine';
    return this.storeEventCard(input, pool, {
      sourceMessageIds: [...new Set(input.sourceMessageIds)],
      ...(input.sourceBlockId !== undefined ? { sourceBlockId: input.sourceBlockId } : {}),
      formedTurn: input.formedTurn ?? this.currentTurn,
      now,
      criticality,
    });
  }

  private storeEventCard(
    input: EventCardInput | AgentEventCardInput,
    pool: EventCard[],
    parts: {
      sourceMessageIds: string[]
      sourceBlockId?: string
      formedTurn: number
      now: string
      criticality: MemoryCriticality
    },
  ): EventCard {
    const event = this.buildEventCard(input, parts);
    if (this.listAllEvents().some((candidate) => candidate.id === event.id)) throw new Error(`Duplicate event ID: ${event.id}`);
    pool.push(event);

    for (const supersededId of event.temporal.supersedesEventIds ?? []) {
      const old = this.findEvent(supersededId);
      if (!old || old.id === event.id) continue;
      old.status = 'superseded';
      old.supersededBy = event.id;
      old.weight.forcedCap = 0.1;
      old.updatedAt = parts.now;
    }
    return event;
  }

  private buildEventCard(input: EventCardInput | AgentEventCardInput, parts: {
    sourceMessageIds: string[]; sourceBlockId?: string; formedTurn: number; now: string; criticality: MemoryCriticality;
  }): EventCard {
    const temporal = normalizeEventTemporal(input.temporal);
    return {
      id: input.id ?? this.idFactory('evt'),
      formedTurn: parts.formedTurn,
      title: input.title.trim(),
      summary: input.summary.trim(),
      ...normalizeEventMetadata(input),
      tags: [...new Set(input.tags ?? [])].slice(0, 12),
      quotes: [...new Set(input.quotes ?? [])].slice(0, 12),
      sourceMessageIds: parts.sourceMessageIds,
      ...(parts.sourceBlockId !== undefined ? { sourceBlockId: parts.sourceBlockId } : {}),
      temporal: {
        ...(input.temporal ? temporal : { mentionedAt: parts.now }),
        eventType: normalizeStandardEventType(temporal.eventType),
      },
      scope: input.scope ?? 'user',
      criticality: parts.criticality,
      status: 'active',
      supersededBy: null,
      weight: {
        mentionCount: 1,
        lastAdoptedTurn: parts.formedTurn,
        lastRetrievedAt: null,
        pinned: false,
        floorWeight: criticalityFloor(parts.criticality),
        forcedCap: null,
      },
      createdAt: parts.now,
      updatedAt: parts.now,
    };
  }

  private requireEvent(id: string): EventCard {
    const event = this.findEvent(id);
    if (!event) throw new Error(`Unknown event: ${id}`);
    return event;
  }

  private requireElementProjectionJob(id: string): ElementProjectionJob {
    const job = this.elementProjectionJobs.get(id);
    if (!job) throw new Error(`Unknown element projection: ${id}`);
    return job;
  }

  /** Use the same Event-authoritative visibility boundary as Graph search. */
  hasSearchableGraphNodes(): boolean {
    if (!this.graphEnabled) return false;
    this.ensureGraphLoaded();
    const events = this.listAllEvents();
    const index = buildGraphViewIndex(this.graphEdges, events);
    return this.graphNodes.some((node) => effectiveGraphNodeView(node, this.graphEdges, events, index) !== null);
  }

  async searchGraphNodes(query: string, limit = 8): Promise<GraphNodeSearchResult[]> {
    if (!this.graphEnabled) return [];
    this.ensureGraphLoaded();
    const queryTokens = [...new Set(searchTokens(query))];
    if (!queryTokens.length || !this.graphNodes.length) return [];
    const events = this.listAllEvents();
    const index = buildGraphViewIndex(this.graphEdges, events);
    const views = this.graphNodes.flatMap((node) => effectiveGraphNodeView(node, this.graphEdges, events, index) ?? []);
    return searchGraphNodeViews({ query, queryTokens, limit, views, events });
  }

  private requireGraphProjectionJob(id: string): GraphProjectionJob {
    const job = this.graphProjectionJobs.get(id);
    if (!job) throw new Error(`Unknown graph projection: ${id}`);
    return job;
  }

  private queueGraphProjection(sourceEventIds: readonly string[], priority: number): void {
    if (!this.graphProjector || !this.graphCanProcess()) return;
    this.ensureGraphLoaded();
    const completed = new Set([...this.graphProjectionJobs.values()]
      .filter((job) => job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION && job.status === 'completed')
      .flatMap((job) => job.sourceEventIds));
    const queued = new Set([...this.graphProjectionJobs.values()]
      .filter((job) => job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION && job.status !== 'completed')
      .flatMap((job) => job.sourceEventIds));
    const ids = [...new Set(sourceEventIds.filter((id) => this.findEvent(id)
      && this.findEvent(id)!.status !== 'forgotten' && this.findEvent(id)!.status !== 'archived'
      && !completed.has(id) && !queued.has(id)))];
    const now = toUtc8Iso(this.now());
    for (let index = 0; index < ids.length; index += GRAPH_PROJECTION_BATCH_SIZE) {
      const job: GraphProjectionJob = {
        id: this.graphIdFactory('gproj'), sourceEventIds: ids.slice(index, index + GRAPH_PROJECTION_BATCH_SIZE),
        projectorVersion: KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
        status: 'pending', attempts: 0, priority, nodeIds: [], edgeIds: [],
        createdEpoch: this.currentGraphPolicy().epoch,
        nameProvenanceRecoveryVersion: 1,
        reason: null, lastError: null, nextRetryAt: null, createdAt: now, updatedAt: now,
      };
      this.graphProjectionJobs.set(job.id, job);
    }
  }

  private async prepareGraphWork(): Promise<void> {
    if (!this.graphCanProcess() || !this.graphProjector) return;
    this.ensureGraphLoaded();
    const policy = this.currentGraphPolicy();
    const eventById = new Map(this.listAllEvents().map(event => [event.id, event]));
    const approved = new Set(policy.backfillEventIds ?? []);
    const revoked = [...this.graphProjectionJobs.values()].filter(job =>
      job.status === 'pending' && job.attempts >= DERIVATION_MAX_ATTEMPTS
      || job.claimEpoch !== undefined && job.claimEpoch !== policy.epoch
        && job.status !== 'completed' && job.lastError !== 'Graph claim revoked'
        && (job.attempts < DERIVATION_MAX_ATTEMPTS || job.status !== 'failed' || job.leaseUntil != null || job.nextRetryAt !== null)
        && (job.attempts >= DERIVATION_MAX_ATTEMPTS || graphProjectionSourceIds(job, eventById, policy.epoch, approved).length > 0));
    const covered = new Set([...this.graphProjectionJobs.values()].filter(job => job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION).flatMap(job => job.sourceEventIds));
    const missing = policy.backfillEventIds?.some(id => !covered.has(id) && this.findEvent(id));
    if (!revoked.length && !missing) return;
    await this.commitMutation(() => {
      this.assertGraphEpoch(policy.epoch);
      for (const job of revoked) {
        if (job.attempts >= DERIVATION_MAX_ATTEMPTS) {
          job.status = 'failed'; job.lastError ??= 'Graph projection retry budget exhausted.';
          job.nextRetryAt = null; job.leaseUntil = null;
          job.updatedAt = toUtc8Iso(this.now());
          continue;
        }
        const sourceEventIds = graphProjectionSourceIds(job, eventById, policy.epoch, approved);
        if (!sourceEventIds.length) continue;
        const replacement: GraphProjectionJob = { ...job, id: this.graphIdFactory('gproj'),
          status: job.nextRetryAt ? 'failed' : 'pending', leaseUntil: null,
          updatedAt: toUtc8Iso(this.now()) };
        delete replacement.claimEpoch;
        job.status = 'failed'; job.lastError = 'Graph claim revoked'; job.nextRetryAt = null; job.leaseUntil = null;
        this.graphProjectionJobs.set(replacement.id, replacement);
      }
      this.queueMissingGraphProjections();
    }, policy.epoch);
  }

  private recoverGraphNameProvenanceFailures(): void {
    if (!this.graphCanProcess()) return;
    const policy = this.currentGraphPolicy();
    const eventById = new Map(this.listAllEvents().map(event => [event.id, event]));
    const approved = new Set(policy.backfillEventIds ?? []);
    // Match only the old structured schema failure, never a raw-response mention
    // of that text or a mixed/unrelated validation error. No full graph rebuild.
    for (const job of this.graphProjectionJobs.values()) {
      if (!graphProjectionNeedsRecovery(job, this.listAllEvents())) continue;
      if (!graphProjectionSourceIds(job, eventById, policy.epoch, approved).length) continue;
      // Persist with the normal mutation transaction before any worker can claim
      // it. Reopening after another terminal failure cannot reset attempts again.
      job.nameProvenanceRecoveryVersion = 1;
      job.status = 'pending';
      job.attempts = 0;
      job.lastError = null;
      job.nextRetryAt = null;
      job.updatedAt = toUtc8Iso(this.now());
    }
  }

  private queueMissingGraphProjections(): void {
    if (!this.graphCanProcess()) return;
    const approved = this.currentGraphPolicy().backfillEventIds;
    const candidates = this.listAllEvents()
      .filter(event => approved?.includes(event.id))
      .filter((event) => event.status !== 'forgotten' && event.status !== 'archived')
      .sort((left, right) => {
        const score = (event: EventCard): number => (event.status === 'active' ? 10_000 : 0)
          + event.weight.mentionCount * 100 + (event.scope === 'project' ? 500 : 0)
          + (Date.parse(event.temporal.happenedStart ?? event.temporal.mentionedAt ?? event.updatedAt) || 0) / 1e12;
        return score(right) - score(left);
      });
    for (let index = 0; index < candidates.length; index += GRAPH_PROJECTION_BATCH_SIZE) {
      this.queueGraphProjection(candidates.slice(index, index + GRAPH_PROJECTION_BATCH_SIZE).map(({ id }) => id), candidates.length - index);
    }
  }

  private queueElementProjection(sourceEventIds: readonly string[]): ElementProjectionJob | null {
    if (this.disableElementProjection) return null;
    const ids = [...new Set(sourceEventIds.filter((id) => Boolean(this.findEvent(id))))];
    if (ids.length === 0) return null;
    const now = toUtc8Iso(this.now());
    const job: ElementProjectionJob = {
      id: this.elementIdFactory('proj'),
      sourceEventIds: ids,
      status: 'pending',
      attempts: 0,
      elementIds: [],
      reason: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.elementProjectionJobs.set(job.id, job);
    return job;
  }

  private indexRawBlock(block: MemoryBlock): void {
    for (const [index, message] of block.l5Raw.entries()) {
      this.rawMessageLookup.set(message.id, { block, index, message });
    }
  }

  private markRawMessagesForUpsert(messages: readonly RawMessage[]): void {
    for (const message of messages) {
      this.pendingRawDeletes.delete(message.id);
      this.pendingRawUpserts.set(message.id, structuredClone(message));
    }
  }

  private markRawMessagesDeleted(ids: ReadonlySet<string>): void {
    for (const id of ids) {
      this.pendingRawUpserts.delete(id);
      this.pendingRawDeletes.add(id);
      this.rawMessageLookup.delete(id);
      this.deferredContentMessageIds.delete(id);
    }
  }

  private rebuildRawMessageLookup(): void {
    this.rawMessageLookup.clear();
    for (const block of this.blocks) this.indexRawBlock(block);
  }

  private threadOpenTail(threadId: string | undefined): RawMessage[] {
    return this.openTail.filter((message) => message.threadId === threadId);
  }

  /** User messages that already have their assistant reply in this thread. */
  private completeOpenUserCount(threadId: string | undefined): number {
    const messages = this.threadOpenTail(threadId);
    let count = 0;
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index]!.role === 'user' && userTurnHasAssistant(messages, index)) count += 1;
    }
    return count;
  }

  private threadBlocks(threadId: string | undefined): MemoryBlock[] {
    return this.blocks.filter((block) => block.threadId === threadId);
  }

  private threadTurn(threadId: string): number {
    const sealedTurns = this.threadBlocks(threadId)
      .reduce((total, block) => total + block.l5Raw.filter((message) => message.role === 'user').length, 0);
    return sealedTurns + this.threadOpenTail(threadId).filter((message) => message.role === 'user').length;
  }

  /** Whether resumePendingWork can seal raw input even before a Job exists. */
  hasSealableTail(): boolean {
    return this.nextSealableThread() !== null;
  }

  private nextSealableThread(): { threadId: string | undefined } | null {
    const seen = new Set<string | undefined>();
    for (const message of this.openTail) {
      if (seen.has(message.threadId)) continue;
      seen.add(message.threadId);
      if (this.completeOpenUserCount(message.threadId) >= this.blockTurnSize) return { threadId: message.threadId };
    }
    return null;
  }

  private nextBlockInThread(block: MemoryBlock): MemoryBlock | null {
    const index = this.blocks.indexOf(block);
    return this.blocks.slice(index + 1).find((candidate) => candidate.threadId === block.threadId) ?? null;
  }

  private pendingBlockMessages(threadId: string | undefined): RawMessage[] {
    const messages = this.threadOpenTail(threadId);
    let users = 0;
    const selected: RawMessage[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'user') continue;
      // A reserved message may remain incomplete at the front of the tail
      // after a restart. Leave that turn in place and collect later complete
      // turns so it cannot block an otherwise sealable block.
      if (!userTurnHasAssistant(messages, index)) continue;
      users += 1;
      const nextUserOffset = messages.slice(index + 1).findIndex((candidate) => candidate.role === 'user');
      const end = nextUserOffset === -1 ? messages.length : index + 1 + nextUserOffset;
      for (const item of messages.slice(index, end)) selected.push(item);
      if (users !== this.blockTurnSize) continue;
      break;
    }
    return selected;
  }

  private nextBlockSequence(): number {
    let maxSequence = 0;
    for (const block of this.blocks) {
      if (block.sequence > maxSequence) maxSequence = block.sequence;
    }
    return maxSequence + 1;
  }

  private async sealOpenTail(threadId: string | undefined): Promise<MemoryBlock> {
    const raw = this.pendingBlockMessages(threadId);
    if (raw.filter((message) => message.role === 'user').length < this.blockTurnSize) {
      throw new Error('Open tail does not contain enough turns to seal a block');
    }
    const deterministic = deterministicBlockLayers(raw);
    return this.commitMutation(() => {
      const currentRaw = this.pendingBlockMessages(threadId);
      if (!sameIds(currentRaw.map((message) => message.id), raw.map((message) => message.id))) {
        throw new Error('Open tail changed while the block summary was being prepared');
      }
      const sequence = this.nextBlockSequence();
      const threadBlocks = this.threadBlocks(threadId);
      const previous = threadBlocks.at(-1);
      const compressedCount = threadBlocks.filter((candidate) => this.isCompressedBlock(candidate)).length;
      const blockPosition = compressedCount + 1;
      const startTurn = previous ? previous.endTurn + 1 : 1;
      const endTurn = startTurn + this.blockTurnSize - 1;
      const sessionMemoryEnabled = this.isSessionMemoryEnabled();
      const block: MemoryBlock = {
        id: this.idFactory('blk'),
        ...(threadId ? { threadId } : {}),
        sequence,
        startTurn,
        endTurn,
        createdAt: raw.at(-1)?.createdAt ?? toUtc8Iso(this.now()),
        processingStatus: 'pending',
        ...(!sessionMemoryEnabled ? { shouldExtract: true } : {}),
        ...deterministic,
        pointerCurrentLevel: 5,
        surfaceCurrentLevel: 5,
        pointerAnchorLevel: 5,
        pointerAnchorBlockPosition: blockPosition,
        lastLiftedAt: null,
        lastLiftedBy: null,
      };
      const sealedIds = new Set(raw.map((message) => message.id));
      const remaining = this.openTail.filter((message) => !sealedIds.has(message.id));
      replaceArray(this.openTail, remaining);
      this.blocks.push(block);
      this.indexRawBlock(block);
      this.markRawMessagesForUpsert(block.l5Raw);
      for (const event of this.listAllEvents()) {
        if (event.sourceBlockId && event.sourceBlockId !== block.id && event.sourceMessageIds.some((id) => sealedIds.has(id))) {
          event.sourceBlockIds = [...new Set([...(event.sourceBlockIds ?? [event.sourceBlockId]), block.id])];
        }
      }
      const updatedAt = toUtc8Iso(this.now());
      this.summaryJobs.set(block.id, {
        blockId: block.id,
        status: sessionMemoryEnabled ? 'pending' : 'skipped',
        attempts: 0,
        lastError: null,
        nextRetryAt: null,
        updatedAt,
      });
      return block;
    }, undefined, { skipTopicSync: true });
  }

  private async commitDerivationMutation<T>(blockId: string, prepare: (state: { block: MemoryBlock | undefined; summaryJob: BlockSummaryJob | undefined; extractionJob: ExtractionJob | undefined }) => T): Promise<T> {
    return this.withMutationQueue(async () => {
      const run = () => {
        const originalBlock = this.blocks.find(item => item.id === blockId);
        const oldSummary = this.summaryJobs.get(blockId);
        const oldExtraction = this.extractionJobs.get(blockId);
        const state = { block: originalBlock ? copyBlockWithoutRaw(originalBlock) : undefined,
          summaryJob: oldSummary ? { ...oldSummary } : undefined, extractionJob: oldExtraction ? structuredClone(oldExtraction) : undefined };
        const result = prepare(state);
        const blockChanged = state.block && originalBlock && !isDeepStrictEqual(state.block, copyBlockWithoutRaw(originalBlock));
        const summaryChanged = !isDeepStrictEqual(state.summaryJob, oldSummary);
        const extractionChanged = !isDeepStrictEqual(state.extractionJob, oldExtraction);
        const guardJob = summaryChanged && oldSummary?.status === 'running' ? ['summary', oldSummary] as const
          : extractionChanged && oldExtraction?.status === 'running' ? ['extraction', oldExtraction] as const : undefined;
        const mutation: Extract<RecordMutation, { kind: 'derivation-job' }> = {
          kind: 'derivation-job', updatedAt: toUtc8Iso(this.now()),
          ...(blockChanged ? { block: state.block! } : {}),
          ...(summaryChanged && state.summaryJob ? { summaryJob: state.summaryJob } : {}),
          ...(extractionChanged && state.extractionJob ? { extractionJob: structuredClone(state.extractionJob) } : {}),
          ...(guardJob ? { leaseGuard: { kind: guardJob[0], id: blockId, attempts: guardJob[1].attempts, leaseUntil: guardJob[1].leaseUntil ?? null } } : {}),
        };
        const apply = () => {
          if (blockChanged && originalBlock && state.block) {
            for (const field of ['shouldExtract', 'l0Title', 'l0Tags', 'l1Summary', 'l2Keypoints', 'pointerCurrentLevel', 'surfaceCurrentLevel', 'processingStatus'] as const) {
              Object.assign(originalBlock, { [field]: state.block[field] });
            }
          }
          if (summaryChanged && state.summaryJob) this.summaryJobs.set(blockId, state.summaryJob);
          if (extractionChanged && state.extractionJob) this.extractionJobs.set(blockId, structuredClone(state.extractionJob));
          return result;
        };
        return { mutation, apply, changed: Boolean(blockChanged || summaryChanged || extractionChanged) };
      };
      if (!this.storage?.commitRecords || !this.namespace || this.hasPendingRecordChanges()) {
        return this.applyMutation(() => run().apply(), undefined, { skipTopicSync: true });
      }
      const prepared = run();
      if (!prepared.changed) return prepared.apply();
      const committed = await this.storage.commitRecords(this.namespace, this.revision, prepared.mutation);
      this.revision = committed.revision;
      const result = prepared.apply();
      const baseline = this.committedMetadata!;
      if (prepared.mutation.block) {
        const index = baseline.blocks.findIndex(item => item.id === blockId);
        const raw = baseline.blocks[index]!.l5Raw;
        baseline.blocks[index] = structuredClone(copyBlockWithoutRaw(this.blocks.find(item => item.id === blockId)!));
        baseline.blocks[index]!.l5Raw = raw;
      }
      for (const [job, collection] of [[prepared.mutation.summaryJob, baseline.summaryJobs], [prepared.mutation.extractionJob, baseline.extractionJobs]] as const) {
        if (!job) continue;
        const index = collection.findIndex(item => item.blockId === blockId);
        if (index < 0) collection.push(structuredClone(job) as never); else collection[index] = structuredClone(job) as never;
      }
      if (prepared.mutation.block?.processingStatus === 'ready') this.registerCommittedReadyPayloads();
      return result;
    });
  }

  private async processBlock(
    block: MemoryBlock,
    options: { retryFailed: boolean; shouldYield?: () => boolean },
  ): Promise<EventCard[]> {
    const blockId = block.id;
    const findLiveBlock = () => this.blocks.find((candidate) => candidate.id === blockId);
    let liveBlock = findLiveBlock();
    if (!liveBlock || liveBlock.processingStatus === 'ready') return [];
    const summary = this.summaryJobs.get(blockId);
    if (summary?.status === 'skipped') {
      if (liveBlock.shouldExtract !== true) {
        await this.commitDerivationMutation(blockId, (state) => {
          const currentBlock = state.block;
          if (!currentBlock || currentBlock.processingStatus === 'ready') return;
          currentBlock.shouldExtract = true;
        });
      }
    } else if (!summary || summary.status !== 'succeeded') {
      if (!this.isSessionMemoryEnabled()) {
        if (!this.jobCanRun(summary, options.retryFailed)) return [];
        await this.commitDerivationMutation(blockId, (state) => {
          const currentBlock = state.block;
          const current = state.summaryJob;
          if (!currentBlock || currentBlock.processingStatus === 'ready' || !current || !this.jobCanRun(current, options.retryFailed)) return;
          currentBlock.shouldExtract = true;
          state.summaryJob = {
            ...current,
            status: 'skipped',
            lastError: null,
            nextRetryAt: null,
            updatedAt: toUtc8Iso(this.now()),
          };
        });
      } else {
        if (!this.summarizer || !this.jobCanRun(summary, options.retryFailed)) return [];
        const claimed = await this.commitDerivationMutation(blockId, (state) => {
          const currentBlock = state.block;
          const current = state.summaryJob;
          if (!currentBlock || currentBlock.processingStatus === 'ready' || !current || !this.jobCanRun(current, options.retryFailed)) return null;
          const attempts = current.attempts + 1;
          const updatedAt = toUtc8Iso(this.now());
          state.summaryJob = {
            ...current,
            status: 'running',
            dismissedAt: undefined,
            attempts,
            lastError: null,
            nextRetryAt: null,
            leaseUntil: new Date(this.now().getTime() + DERIVATION_LEASE_MS).toISOString(),
            updatedAt,
          };
          return { attempts, updatedAt };
        });
        if (!claimed) return [];
        try {
          const rawMessages = findLiveBlock()?.l5Raw ?? liveBlock.l5Raw;
          const generated = await this.withDerivationLease('summary', blockId, () => this.summarizer!(rawMessages));
          if (!generated.l0Title.trim() || !generated.l1Summary.trim()
            || !Array.isArray(generated.l0Tags) || !Array.isArray(generated.l2Keypoints)
            || typeof generated.shouldExtract !== 'boolean') {
            throw new Error('Block summarizer returned invalid L0-L2 layers');
          }
          await this.commitDerivationMutation(blockId, (state) => {
            const currentBlock = state.block;
            const current = state.summaryJob;
            if (!currentBlock || !current || current.status !== 'running'
              || current.attempts !== claimed.attempts || current.updatedAt !== claimed.updatedAt) {
              throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
            }
            currentBlock.l0Title = generated.l0Title;
            currentBlock.l0Tags = [...generated.l0Tags];
            currentBlock.l1Summary = generated.l1Summary;
            currentBlock.l2Keypoints = [...generated.l2Keypoints];
            currentBlock.shouldExtract = generated.shouldExtract;
            state.summaryJob = {
              ...current,
              status: 'succeeded',
              lastError: null,
              nextRetryAt: null,
              updatedAt: toUtc8Iso(this.now()),
            };
          });
        } catch (error) {
          if (error instanceof StorageConflictError) throw error;
          await this.failSummary(blockId, error, claimed);
          return [];
        }
      }
    }
    liveBlock = findLiveBlock();
    if (!liveBlock || liveBlock.processingStatus === 'ready') return [];
    if (liveBlock.shouldExtract === false) {
      await this.commitDerivationMutation(blockId, (state) => {
        const currentBlock = state.block;
        if (!currentBlock || currentBlock.processingStatus === 'ready' || currentBlock.shouldExtract !== false) return;
        const now = toUtc8Iso(this.now());
        state.extractionJob = {
          blockId,
          status: 'skipped',
          attempts: state.extractionJob?.attempts ?? 0,
          lastError: null,
          nextRetryAt: null,
          updatedAt: now,
        };
        this.markBlockReady(currentBlock);
      });
      return [];
    }
    if (options.shouldYield?.() === true) return [];
    try {
      const extracted = await this.extractEligibleBlock({ blockId, retryFailed: options.retryFailed });
      return extracted ?? [];
    } catch (error) {
      // Storage conflicts mean this handle holds a stale revision and must abort
      // so callers can reload or yield instead of re-attempting every pending block.
      if (error instanceof StorageConflictError) throw error;
      // The job contains the full observable failure. A derived-task failure
      // must never roll back sealing or reject turn ingestion.
      return [];
    }
  }

  private jobCanRun(job: { status: string; attempts: number; nextRetryAt: string | null } | undefined, force: boolean): boolean {
    if (!job || job.attempts >= DERIVATION_MAX_ATTEMPTS || job.status === 'running' || job.status === 'succeeded' || job.status === 'skipped') return false;
    return force || job.status !== 'failed' || (job.nextRetryAt !== null && Date.parse(job.nextRetryAt) <= this.now().getTime());
  }

  private async failSummary(blockId: string, error: unknown, claimed?: { attempts: number; updatedAt: string }): Promise<void> {
    await this.commitDerivationMutation(blockId, (state) => {
      const job = state.summaryJob;
      if (!job) return;
      if (claimed && (job.status !== 'running' || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt)) {
        throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
      }
      state.summaryJob = {
        ...job,
        status: 'failed',
        lastError: errorMessage(error),
        nextRetryAt: isTerminalModelError(error) ? null : this.retryAt(job.attempts),
        updatedAt: toUtc8Iso(this.now()),
      };
    });
  }

  private retryAt(attempts: number): string | null {
    if (attempts >= DERIVATION_MAX_ATTEMPTS) return null;
    return toUtc8Iso(new Date(this.now().getTime() + DERIVATION_BACKOFF_MS * (2 ** Math.max(0, attempts - 1))));
  }

  private markBlockReady(block: MemoryBlock): void {
    const summarySkipped = this.summaryJobs.get(block.id)?.status === 'skipped';
    if (!summarySkipped && (!block.l0Title || !block.l0Tags || !block.l1Summary || !block.l2Keypoints || typeof block.shouldExtract !== 'boolean')) {
      throw new Error(`Block ${block.id} cannot become ready without validated L0-L2 layers`);
    }
    block.processingStatus = 'ready';
    if (summarySkipped) {
      block.pointerCurrentLevel = 5;
      block.surfaceCurrentLevel = 5;
      return;
    }
    // Derivation completion does not advance the sealed clock or reset age.
    const compressed = this.threadBlocks(block.threadId).filter((candidate) => this.isCompressedBlock(candidate));
    const position = buildBlockTimeline(compressed).get(block.id)!;
    block.pointerCurrentLevel = getBlockDecayView(block, position, this.blockDecayLambda).level;
  }

  private async extractEligibleBlock(options: { blockId?: string; retryFailed?: boolean } = {}): Promise<EventCard[] | null> {
    if (!this.extractor) return null;
    const initialTarget = this.blocks.find((block) => {
      if (block.processingStatus === 'ready' || block.shouldExtract !== true) return false;
      if (options.blockId !== undefined && block.id !== options.blockId) return false;
      const job = this.extractionJobs.get(block.id);
      return job === undefined || this.jobCanRun(job, options.retryFailed === true);
    });
    if (!initialTarget) return null;
    const blockId = initialTarget.id;
    const findLiveBlock = () => this.blocks.find((candidate) => candidate.id === blockId);
    const claimed = await this.commitDerivationMutation(blockId, (state) => {
      const currentBlock = state.block;
      if (!currentBlock || currentBlock.processingStatus === 'ready' || currentBlock.shouldExtract !== true) {
        return null;
      }
      const current = state.extractionJob;
      if (current !== undefined && !this.jobCanRun(current, options.retryFailed === true)) {
        return null;
      }
      const attempts = (current?.attempts ?? 0) + 1;
      const updatedAt = toUtc8Iso(this.now());
      const initialCheckpoint = current?.checkpoint ? structuredClone(current.checkpoint) : null;
      state.extractionJob = {
        blockId,
        status: 'running',
        attempts,
        lastError: null,
        nextRetryAt: null,
        leaseUntil: new Date(this.now().getTime() + DERIVATION_LEASE_MS).toISOString(),
        ...(initialCheckpoint ? { checkpoint: initialCheckpoint } : {}),
        updatedAt,
      };
      return { attempts, updatedAt, initialCheckpoint };
    });
    if (!claimed) return null;
    const target = findLiveBlock();
    if (!target) throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
    const threadBlocks = this.threadBlocks(target.threadId);
    const targetIndex = threadBlocks.indexOf(target);
    const next = threadBlocks.slice(targetIndex + 1).find((block) => block.l2Keypoints !== undefined) ?? null;

    let result: Awaited<ReturnType<EventExtractor>>;
    let allowedTimelineEventIds: ReadonlySet<string> = new Set();
    try {
      this.hydrateBlock(blockId);
      const query = [target.l0Title, target.l1Summary, ...(target.l2Keypoints ?? [])]
        .filter(Boolean).join(' ')
        || target.l3Condensed.slice(0, 600)
        || target.l5Raw.filter((message) => message.role === 'user').map((message) => message.content).join(' ').slice(0, 600);
      const relevant = query
        ? (await this.searchEvents(query, { limit: 8, trackRetrieval: false })).map(({ event }) => event)
        : [];
      // formedTurn is thread-local; Block sequence preserves order across threads.
      const sourceSequence = new Map(this.blocks.map((block) => [block.id, block.sequence]));
      const compareRecent = (left: EventCard, right: EventCard): number => (sourceSequence.get(right.sourceBlockId ?? '') ?? -1)
        - (sourceSequence.get(left.sourceBlockId ?? '') ?? -1)
        || (right.formedTurn ?? -1) - (left.formedTurn ?? -1)
        || right.createdAt.localeCompare(left.createdAt)
        || right.id.localeCompare(left.id);
      const recent: EventCard[] = [];
      for (const event of this.events) {
        if (event.status !== 'active' && event.status !== 'superseded') continue;
        let position = recent.findIndex((item) => compareRecent(event, item) < 0);
        if (position < 0) position = recent.length;
        if (position < 4) { recent.splice(position, 0, event); if (recent.length > 4) recent.pop(); }
      }
      const timelineEvents = new Map(relevant.map((event) => [event.id, event]));
      for (const event of recent) {
        if (!timelineEvents.has(event.id)) timelineEvents.set(event.id, event);
      }
      // Capture permissions before calling any integration/custom extractor.
      // Its mutable context must not broaden the historical relationship scope.
      allowedTimelineEventIds = new Set(timelineEvents.keys());
      const saveCheckpoint = async (checkpoint: ExtractionCheckpoint): Promise<void> => {
        const snapshot = structuredClone(checkpoint);
        await this.commitDerivationMutation(blockId, (state) => {
          const job = state.extractionJob;
          if (!job || job.status !== 'running' || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
            throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
          }
          state.extractionJob = {
            ...job,
            checkpoint: snapshot,
          };
        });
      };
      result = await this.withDerivationLease('extraction', blockId, () => this.extractor!({
        previous: threadBlocks.slice(0, targetIndex).reverse().find((block) => block.l2Keypoints !== undefined) ?? null,
        target,
        next,
        timeline: [...timelineEvents.values()].map((event) => ({
          id: event.id, title: event.title, summary: event.summary.slice(0, 400),
          scope: event.scope, criticality: event.criticality, status: event.status, supersededBy: event.supersededBy,
          temporal: normalizeEventTemporal(structuredClone(event.temporal)),
        })),
        checkpoint: {
          initial: claimed.initialCheckpoint ? structuredClone(claimed.initialCheckpoint) : null,
          save: saveCheckpoint,
        },
      }));
    } catch (error) {
      if (error instanceof StorageConflictError) throw error;
      if (error instanceof ExtractionPausedError) {
        const nextPauseCount = (error.checkpoint.pauseCount ?? 0) + 1;
        const canContinue = error.madeProgress && nextPauseCount <= MAX_EXTRACTION_PAUSE_WAVES;
        const pausedCheckpoint: ExtractionCheckpoint = {
          ...structuredClone(error.checkpoint),
          pauseCount: nextPauseCount,
        };
        await this.commitDerivationMutation(blockId, (state) => {
          const job = state.extractionJob;
          if (!job) return;
          if (job.status !== 'running' || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
            throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
          }
          const { leaseUntil: _pausedLease, ...pausedBase } = job;
          state.extractionJob = canContinue
            ? {
                ...pausedBase,
                status: 'pending',
                attempts: Math.max(0, job.attempts - 1),
                lastError: null,
                nextRetryAt: null,
                checkpoint: pausedCheckpoint,
                updatedAt: toUtc8Iso(this.now()),
              }
            : {
                ...pausedBase,
                status: 'failed',
                lastError: errorMessage(error),
                nextRetryAt: null,
                checkpoint: pausedCheckpoint,
                updatedAt: toUtc8Iso(this.now()),
              };
        });
        if (canContinue) return [];
        throw error;
      }
      await this.commitDerivationMutation(blockId, (state) => {
        const job = state.extractionJob;
        if (!job) return;
        if (job.status !== 'running' || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
          throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
        }
        state.extractionJob = {
          ...job,
          status: 'failed',
          lastError: errorMessage(error),
          nextRetryAt: isTerminalModelError(error) ? null : this.retryAt(job.attempts),
          updatedAt: toUtc8Iso(this.now()),
        };
      });
      throw error;
    }

    if (result.shouldExtract && result.events.length === 0) {
      const reason = `Extractor requested extraction but returned no valid events${result.reason.trim() ? `: ${result.reason.trim()}` : '.'}`;
      await this.commitDerivationMutation(blockId, (state) => {
        const job = state.extractionJob;
        if (!job) return;
        if (job.status !== 'running' || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
          throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
        }
        state.extractionJob = {
          ...job,
          status: 'failed',
          lastError: reason,
          nextRetryAt: this.retryAt(job.attempts),
          updatedAt: toUtc8Iso(this.now()),
        };
      });
      throw new Error(reason);
    }

    const duplicateReviews = new Map<EventCardInput, { id: string; fingerprint: string; action: 'KEEP_LEFT' | 'KEEP_RIGHT'; draft: EventMergeDraft }>();
    if (this.eventDuplicateDecider && result.shouldExtract) {
      await this.withDerivationLease('extraction', blockId, async () => {
        const reviewedCandidateKeys = new Set<string>();
        for (const candidate of result.events) {
          const key = JSON.stringify(candidate);
          if (reviewedCandidateKeys.has(key)) continue;
          reviewedCandidateKeys.add(key);
          const matches = this.eventSearchCache.findDuplicateCandidates(candidate, this.listAllEvents());
          const match = matches[0]?.event;
          if (!match) continue;
          const existing = structuredClone(match);
          const liveRaw = findLiveBlock()?.l5Raw ?? target.l5Raw;
          const input = structuredClone({ left: { card: existing, messages: existing.sourceMessageIds.flatMap((id) => {
            const message = this.rawMessageLookup.get(id)?.message ?? this.openTail.find((item) => item.id === id);
            return message ? [message] : [];
          }) }, right: { card: candidate, messages: liveRaw } });
          // Preserve all facts when evidence exceeds the bounded adjudication input.
          if (JSON.stringify(input).length > 16_000) continue;
          try {
            const decision = await this.eventDuplicateDecider!(input);
            if ((decision.action === 'KEEP_LEFT' || decision.action === 'KEEP_RIGHT')
              && Number.isFinite(decision.confidence) && decision.confidence >= EVENT_DUPLICATE_AUTO_CONFIDENCE && decision.confidence <= 1
              && validEventMergeDraft(decision.draft)) {
              duplicateReviews.set(candidate, { id: existing.id, fingerprint: eventDuplicateFingerprint(existing), action: decision.action, draft: decision.draft });
            }
          } catch { /* Adjudication failures never discard a new fact. */ }
        }
      });
    }

    return this.withMutationQueue(async () => {
      const currentBlock = findLiveBlock();
      const job = this.extractionJobs.get(blockId);
      if (!currentBlock || currentBlock.processingStatus === 'ready' || !job || job.status !== 'running'
        || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
        throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
      }
      let fast = Boolean(this.storage?.commitRecords && this.namespace && !this.hasPendingRecordChanges()
        && this.canReuseCommittedTopicState() && this.cachedTopicWakeTimes !== null);
      const allowedIds = new Set([...allowedTimelineEventIds].filter(id => {
        const event = this.findEvent(id); return event?.status === 'active' || event?.status === 'superseded';
      }));
      const candidates: EventCardInput[] = [];
      const comparisons: EventCard[] = [];
      const seen = new Set<string>();
      if (fast) for (const event of result.shouldExtract ? result.events : []) {
        const candidate = { ...event, sourceBlockId: blockId,
          ...(event.temporal ? { temporal: restrictExtractionRelations(event.temporal, allowedIds) } : {}) };
        if ((!candidate.quotes || candidate.quotes.length === 0) && candidate.sourceMessageIds.length > 0) {
          const sourceIds = new Set(candidate.sourceMessageIds);
          const quote = findBestVerbatimQuote(`${candidate.title} ${candidate.summary}`, currentBlock.l5Raw.filter(message => sourceIds.has(message.id)));
          if (quote) { candidate.quotes = [quote]; candidate.quotesOrigin = 'auto_extracted'; }
        }
        const key = JSON.stringify(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        const review = duplicateReviews.get(event);
        const existing = review ? this.findEvent(review.id) : undefined;
        if (review && existing?.status === 'active' && eventDuplicateStructuralCompatible(candidate, existing)
          && eventDuplicateFingerprint(existing) === review.fingerprint) { fast = false; break; }
        if (this.listAllEvents().some(current => current.status === 'active' && current.sourceBlockId === blockId && isExactEventDuplicate(candidate, current))
          || comparisons.some(current => isExactEventDuplicate(candidate, current))) continue;
        if (candidate.temporal?.supersedesEventIds?.some(id => (this.findEvent(id) || candidates.some(previous => previous.id === id)) && id !== candidate.id)) { fast = false; break; }
        candidates.push(candidate);
        comparisons.push(this.buildPassiveEventCard({ ...candidate, id: candidate.id ?? '__staged_comparison__' }));
      }
      if (fast) {
        const wake = this.cachedTopicWakeTimes!;
        const fresh = (time: number | null) => time === null || time === 0 || time > Date.now();
        fast = candidates.length === 0 ? Object.values(wake).every(fresh)
          : this.topicDirectory.canFastAppendVisibleEvents() && fresh(wake.bootstrap);
      }
      if (fast) {
        const stagedEvents = candidates.map(candidate => this.buildPassiveEventCard(candidate));
        const ids = new Set(this.listAllEvents().map(event => event.id));
        for (const event of stagedEvents) {
          if (ids.has(event.id)) throw new Error(`Duplicate event ID: ${event.id}`);
          ids.add(event.id);
        }
        const blockCopy = { ...currentBlock };
        this.markBlockReady(blockCopy);
        const { checkpoint: _clearedCheckpoint, leaseUntil: _clearedLease, ...completedJobBase } = job;
        const nextExtractionJob: ExtractionJob = { ...completedJobBase, status: result.shouldExtract ? 'succeeded' : 'skipped',
          lastError: null, nextRetryAt: null, updatedAt: toUtc8Iso(this.now()) };
        const eventIds = stagedEvents.map(event => event.id);
        let elementProjectionJob: ElementProjectionJob | undefined;
        if (eventIds.length && !this.disableElementProjection) {
          const now = toUtc8Iso(this.now());
          elementProjectionJob = { id: this.elementIdFactory('proj'), sourceEventIds: eventIds, status: 'pending', attempts: 0,
            elementIds: [], reason: null, lastError: null, createdAt: now, updatedAt: now };
        }
        const graphProjectionJobs: GraphProjectionJob[] = [];
        if (eventIds.length && this.graphProjector && this.graphCanProcess()) {
          const now = toUtc8Iso(this.now());
          for (let i = 0; i < eventIds.length; i += GRAPH_PROJECTION_BATCH_SIZE) graphProjectionJobs.push({
            id: this.graphIdFactory('gproj'), sourceEventIds: eventIds.slice(i, i + GRAPH_PROJECTION_BATCH_SIZE),
            projectorVersion: KNOWLEDGE_GRAPH_PROJECTOR_VERSION, status: 'pending', attempts: 0, priority: 1000, nodeIds: [], edgeIds: [],
            createdEpoch: this.currentGraphPolicy().epoch, nameProvenanceRecoveryVersion: 1,
            reason: null, lastError: null, nextRetryAt: null, createdAt: now, updatedAt: now,
          });
        }
        const markIncrementalTopicDue = stagedEvents.length > 0;
        const committed = await this.storage!.commitRecords!(this.namespace!, this.revision, {
          kind: 'extraction-complete', block: blockCopy, extractionJob: nextExtractionJob, events: stagedEvents,
          ...(elementProjectionJob ? { elementProjectionJob } : {}), graphProjectionJobs, graphEpoch: this.graphEpoch,
          leaseGuard: { kind: 'extraction', id: blockId, attempts: job.attempts, leaseUntil: job.leaseUntil ?? null },
          markIncrementalTopicDue, updatedAt: toUtc8Iso(this.now()),
        });
        this.revision = committed.revision;
        this.events.push(...stagedEvents);
        const baseline = this.committedMetadata!;
        baseline.events.push(...structuredClone(stagedEvents));
        currentBlock.processingStatus = blockCopy.processingStatus;
        currentBlock.pointerCurrentLevel = blockCopy.pointerCurrentLevel;
        Object.assign(currentBlock, { surfaceCurrentLevel: blockCopy.surfaceCurrentLevel });
        const index = baseline.blocks.findIndex(block => block.id === blockId);
        const raw = baseline.blocks[index]!.l5Raw;
        baseline.blocks[index] = structuredClone(copyBlockWithoutRaw(currentBlock));
        baseline.blocks[index]!.l5Raw = raw;
        this.extractionJobs.set(blockId, nextExtractionJob);
        const jobIndex = baseline.extractionJobs.findIndex(item => item.blockId === blockId);
        if (jobIndex < 0) baseline.extractionJobs.push({ ...nextExtractionJob }); else baseline.extractionJobs[jobIndex] = { ...nextExtractionJob };
        if (elementProjectionJob) { this.elementProjectionJobs.set(elementProjectionJob.id, elementProjectionJob); baseline.elementProjectionJobs.push(structuredClone(elementProjectionJob)); }
        if (!committed.suppressedGraphJobs) for (const graphJob of graphProjectionJobs) { this.graphProjectionJobs.set(graphJob.id, graphJob); baseline.graphProjectionJobs.push(structuredClone(graphJob)); }
        if (markIncrementalTopicDue) this.cachedTopicWakeTimes = { ...this.cachedTopicWakeTimes!, incremental: 0 };
        this.registerCommittedReadyPayloads();
        return stagedEvents;
      }
      return this.applyMutation(() => {
      const currentBlock = findLiveBlock();
      const job = this.extractionJobs.get(blockId);
      if (!currentBlock || currentBlock.processingStatus === 'ready' || !job || job.status !== 'running'
        || job.attempts !== claimed.attempts || job.updatedAt !== claimed.updatedAt) {
        throw new StorageConflictError(this.namespace ?? '', this.revision, this.revision);
      }
      // A timeline Event can be forgotten/archived while the model is running.
      // Never let its later output revive or re-link that excluded memory.
      const allowedIds = new Set([...allowedTimelineEventIds].filter((id) => {
        const event = this.findEvent(id);
        return event?.status === 'active' || event?.status === 'superseded';
      }));
      const extracted: EventCard[] = [];
      const seenCandidates = new Set<string>();
      for (const event of result.shouldExtract ? result.events : []) {
        const candidate = { ...event, sourceBlockId: blockId,
          ...(event.temporal ? { temporal: restrictExtractionRelations(event.temporal, allowedIds) } : {}) };
        if ((!candidate.quotes || candidate.quotes.length === 0) && candidate.sourceMessageIds.length > 0) {
          const sourceIds = new Set(candidate.sourceMessageIds);
          const sourceMessages = currentBlock.l5Raw.filter((message) => sourceIds.has(message.id));
          const quote = findBestVerbatimQuote(`${candidate.title} ${candidate.summary}`, sourceMessages);
          if (quote) {
            candidate.quotes = [quote];
            candidate.quotesOrigin = 'auto_extracted';
          }
        }
        const candidateKey = JSON.stringify(candidate);
        if (seenCandidates.has(candidateKey)) continue;
        seenCandidates.add(candidateKey);
        const reviewed = duplicateReviews.get(event);
        const existing = reviewed ? this.findEvent(reviewed.id) : undefined;
        const validReview = reviewed && existing?.status === 'active' && eventDuplicateStructuralCompatible(candidate, existing)
          && eventDuplicateFingerprint(existing) === reviewed.fingerprint ? reviewed : undefined;
        if (validReview?.action === 'KEEP_LEFT') {
          const added = this.addEventInMemory(candidate);
          if (this.archiveDuplicateEventInMemory({ leftId: existing!.id, rightId: added.id,
            leftFingerprint: validReview.fingerprint, rightFingerprint: eventDuplicateFingerprint(added),
            exact: false, similarity: eventDuplicateSimilarity(candidate, existing!),
          }, existing!.id, true, true, validReview.draft)) continue;
          extracted.push(added);
          continue;
        }
        // A valid KEEP_RIGHT explicitly selects the new source; an exact match cannot override it.
        // Without that decision, re-check both pools and earlier cards in this output at commit.
        if (validReview?.action !== 'KEEP_RIGHT'
          && this.listAllEvents().some((current) => current.status === 'active' && current.sourceBlockId === blockId && isExactEventDuplicate(candidate, current))) continue;
        const added = this.addEventInMemory(candidate);
        extracted.push(added);
        if (validReview?.action === 'KEEP_RIGHT') {
          // Shared guards preserve a pinned/changed/history-anchor old card. The new card stays saved either way.
          this.archiveDuplicateEventInMemory({ leftId: validReview.id, rightId: added.id,
            leftFingerprint: validReview.fingerprint, rightFingerprint: eventDuplicateFingerprint(added),
            exact: false, similarity: eventDuplicateSimilarity(candidate, existing!),
          }, added.id, false, true, validReview.draft);
        }
      }
      if (extracted.length > 0) {
        const ids = extracted.map(({ id }) => id);
        this.queueElementProjection(ids);
        this.queueGraphProjection(ids, 1_000);
      }
      const { checkpoint: _clearedSlowCheckpoint, leaseUntil: _clearedSlowLease, ...completedSlowJobBase } = job;
      this.extractionJobs.set(blockId, {
        ...completedSlowJobBase,
        status: result.shouldExtract ? 'succeeded' : 'skipped',
        lastError: null,
        nextRetryAt: null,
        updatedAt: toUtc8Iso(this.now()),
      });
      this.markBlockReady(currentBlock);
      return extracted;
    });
    });
  }

  private async projectEligibleElements(): Promise<ElementCard[] | null> {
    if (!this.elementProjector) return null;
    const batch = await this.claimNextElementProjection();
    if (!batch) return null;
    try {
      const result = await this.elementProjector(batch);
      return await this.completeElementProjection(batch.jobId, result);
    } catch (error) {
      if (error instanceof StorageConflictError) throw error;
      await this.failElementProjection(batch.jobId, error);
      throw error;
    }
  }

  private async projectEligibleGraph(): Promise<{ nodeIds: string[]; edgeIds: string[] } | null> {
    if (!this.graphProjector) return null;
    const batch = await this.claimNextGraphProjection();
    if (!batch) return null;
    try {
      return await this.completeGraphProjection(batch.jobId, await this.withDerivationLease('graph', batch.jobId, () => { batch.assertActive?.(); return this.graphProjector!(batch); }), batch.claimToken);
    } catch (error) {
      if (error instanceof StorageConflictError) throw error;
      await this.failGraphProjection(batch.jobId, error, batch.claimToken);
      return null;
    }
  }

  private async withDerivationLease<T>(kind: 'summary' | 'extraction' | 'graph' | 'topic', id: string, operation: () => Promise<T>): Promise<T> {
    const storage = this.storage; const namespace = this.namespace;
    if (!storage?.renewDerivationLease || !namespace) return operation();
    const getJob = () => kind === 'summary' ? this.summaryJobs.get(id)
      : kind === 'extraction' ? this.extractionJobs.get(id) : kind === 'graph' ? this.graphProjectionJobs.get(id) : this.topicDirectory.jobs().find((job) => job.id === id);
    const claimed = getJob();
    if (!claimed || claimed.status !== 'running') throw new Error(`Derivation ${id} has no running claim`);
    const attempts = claimed.attempts; const claimedAt = claimed.updatedAt;
    let pending: Promise<void> | undefined; let failure: unknown;
    const timer = setInterval(() => {
      if (pending) return;
      pending = storage.renewDerivationLease!(namespace, kind, id, attempts, claimedAt, this.now().getTime())
        .then((until) => {
          const current = getJob();
          if (!until || !current || current.status !== 'running' || current.attempts !== attempts || current.updatedAt !== claimedAt) {
            failure = new StorageConflictError(namespace, this.revision, this.revision);
            return;
          }
          if (kind === 'topic') this.topicDirectory.renewLease(id, attempts, claimedAt, until);
          else {
            current.leaseUntil = until;
            const baseline = kind === 'summary' ? this.committedMetadata?.summaryJobs : kind === 'extraction' ? this.committedMetadata?.extractionJobs : undefined;
            const saved = baseline?.find(job => job.blockId === id && job.status === 'running' && job.attempts === attempts && job.updatedAt === claimedAt);
            if (saved) saved.leaseUntil = until;
          }
          failure = undefined;
        }).catch((error: unknown) => { failure = error; }).finally(() => { pending = undefined; });
    }, (kind === 'topic' ? TOPIC_LEASE_MS : DERIVATION_LEASE_MS) / 3);
    timer.unref?.();
    try {
      const result = await operation();
      // Stop renewals before completion changes the attempt's status.
      clearInterval(timer);
      await pending;
      if (failure) throw failure;
      return result;
    } finally { clearInterval(timer); await pending; }
  }

  private async commitMutation<T>(mutation: () => T | Promise<T>, graphEpoch?: number, options?: { skipTopicSync?: boolean }): Promise<T> {
    return this.withMutationQueue(() => this.applyMutation(mutation, graphEpoch, options));
  }

  private hasPendingRecordChanges(): boolean {
    return !this.committedMetadata || hasRecordChanges(this.committedMetadata, this.snapshotView(false));
  }

  /** getBlockContext historically updates the derived pointer while reading.
   * Include those pending pointer values in the next surface transaction;
   * semantic or external record edits still take the general Unit of Work.
   */
  private pendingPointerUpdates(): Array<Pick<MemoryBlock, 'id' | 'pointerCurrentLevel'>> | null {
    if (!this.committedMetadata) return null;
    const changes = snapshotWriteSet(this.committedMetadata, this.snapshotView(false));
    if (changes.graph || changes.messages.length || changes.deletedMessages.size
      || [...changes.removed.values()].some(ids => ids.size)
      || [...changes.changed].some(([collection, ids]) => collection !== 'blocks' && ids.size)) return null;
    const previous = new Map(this.committedMetadata.blocks.map(block => [block.id, block]));
    const updates: Array<Pick<MemoryBlock, 'id' | 'pointerCurrentLevel'>> = [];
    for (const block of this.blocks) if (changes.changed.get('blocks')!.has(block.id)) {
      const old = previous.get(block.id);
      if (!old) return null;
      const { l5Raw: _raw, pointerCurrentLevel: _level, ...metadata } = copyBlockWithoutRaw(block);
      const { l5Raw: _oldRaw, pointerCurrentLevel: _oldLevel, ...oldMetadata } = old;
      if (!isDeepStrictEqual(metadata, oldMetadata)) return null;
      updates.push({ id: block.id, pointerCurrentLevel: block.pointerCurrentLevel });
    }
    return updates;
  }

  private async withMutationQueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.storage?.readonly) throw new Error('Cannot mutate read-only StrataGate storage.');
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    this.mutationDepth++;
    try {
      return await operation();
    } finally {
      this.mutationDepth--;
      release();
      this.evictColdPayloads();
    }
  }

  /** The caller owns mutationQueue, including any no-op preflight. */
  private synchronizeTopics(): void {
    const events = this.listAllEvents();
    const versions = this.topicDirectory.synchronize(events, toUtc8Iso(this.now()));
    this.cachedTopicWakeTimes = this.topicDirectory.nextWakeTimes(events, Date.now(), versions);
  }

  private async applyMutation<T>(mutation: () => T | Promise<T>, graphEpoch?: number, options?: { skipTopicSync?: boolean }): Promise<T> {
    if (!this.storage) {
      const result = await mutation();
      this.synchronizeTopics();
      return result;
    }

    const before = captureMutationState(this.snapshotView(), this.canReuseCommittedTopicState());
    const beforeDeferredGraph = this.deferredGraph;
    const previousMutationBefore = this.activeMutationBefore;
    const beforeRevision = this.revision;
    const beforeRawUpserts = new Map(this.pendingRawUpserts);
    const beforeRawDeletes = new Set(this.pendingRawDeletes);
    const beforeDeferredBlocks = [...this.deferredBlockPayloadIds];
    const beforeDeferredTools = [...this.deferredToolCallMessageIds];
    const beforeDeferredContents = [...this.deferredContentMessageIds];
    try {
      this.activeMutationBefore = before;
      const result = await mutation();
      this.pruneDeletedDeferredPayloads();
      const cached = this.cachedTopicWakeTimes;
      const canSkip = options?.skipTopicSync === true && cached !== null && this.canReuseCommittedTopicState()
        && Object.values(cached).every(time => time === null || time === 0 || time > Date.now())
        && isDeepStrictEqual(this.events, this.committedMetadata?.events)
        && isDeepStrictEqual(this.agentEvents, this.committedMetadata?.agentEvents);
      if (!canSkip) this.synchronizeTopics();
      await this.persist(before, graphEpoch);
      this.registerCommittedReadyPayloads();
      return result;
    } catch (error) {
      this.blockTurnSizeValue = before.blockTurnSize;
      if (beforeDeferredGraph && !this.deferredGraph) {
        for (const baseline of this.hydrationBaselines([before])) {
          baseline.graphNodes = []; baseline.graphEdges = []; baseline.graphProjectionJobs = [];
          baseline.elements = []; baseline.elementProjectionJobs = [];
        }
      }
      this.restoreSnapshot(before, false, true, beforeDeferredGraph);
      this.setDeferredPayloads(beforeDeferredBlocks, beforeDeferredTools, beforeDeferredContents);
      this.revision = beforeRevision;
      this.pendingRawUpserts.clear();
      for (const [id, message] of beforeRawUpserts) this.pendingRawUpserts.set(id, message);
      this.pendingRawDeletes.clear();
      for (const id of beforeRawDeletes) this.pendingRawDeletes.add(id);
      throw error;
    } finally {
      this.activeMutationBefore = previousMutationBefore;
    }
  }

  /** Deferred IDs belong only to live records; reconcile all mutation paths before saving. */
  private pruneDeletedDeferredPayloads(): void {
    if (this.deferredBlockPayloadIds.size === 0 && this.deferredToolCallMessageIds.size === 0 && this.deferredContentMessageIds.size === 0) return;
    const blockIds = new Set(this.blocks.map(block => block.id));
    const messageIds = new Set(this.openTail.map(message => message.id));
    for (const block of this.blocks) for (const message of block.l5Raw) messageIds.add(message.id);
    for (const id of this.deferredBlockPayloadIds) if (!blockIds.has(id)) this.deferredBlockPayloadIds.delete(id);
    for (const id of this.deferredToolCallMessageIds) if (!messageIds.has(id)) this.deferredToolCallMessageIds.delete(id);
    for (const id of this.deferredContentMessageIds) if (!messageIds.has(id)) this.deferredContentMessageIds.delete(id);
  }

  private async persist(before?: StrataGateSnapshot, graphEpoch?: number): Promise<void> {
    if (!this.storage || !this.namespace) return;
    if (this.deferredGraph && (!before || !this.storage.saveChanges || !this.storage.supportsDeferredChanges)) {
      this.ensureGraphLoaded(before ? [before] : undefined);
    }
    const delta = {
      upsert: [...this.pendingRawUpserts.values()],
      deleteIds: [...this.pendingRawDeletes],
    };
    if (this.deferredBlockPayloadIds.size > 0 || this.deferredToolCallMessageIds.size > 0 || this.deferredContentMessageIds.size > 0) {
      if (!before || !this.storage.saveChanges || !this.storage.supportsDeferredChanges) {
        this.hydrateAllDeferredPayloads(before ? [before] : undefined);
      } else {
        const beforeState = this.committedMetadata ?? before;
        const changes = snapshotWriteSet(beforeState, this.snapshotView(), delta);
        const dirtyBlockIds = [...(changes.changed.get('blocks') ?? [])].filter((id) => this.deferredBlockPayloadIds.has(id));
        const dirtyToolIds = changes.messages
          .map(({ message }) => message.id)
          .filter((id) => this.deferredToolCallMessageIds.has(id));
        const dirtyContentIds = changes.messages
          .map(({ message }) => message.id)
          .filter((id) => this.deferredContentMessageIds.has(id));
        if (dirtyBlockIds.length > 0) this.hydrateBlockPayloads(dirtyBlockIds, [before]);
        if (dirtyToolIds.length > 0) this.hydrateMessageToolCalls(dirtyToolIds, [before]);
        if (dirtyContentIds.length > 0) this.hydrateMessageContents(dirtyContentIds, [before]);
      }
    }
    // Capture the values being written before yielding to an asynchronous adapter.
    // A legacy caller can still edit live records while that write is in flight.
    const snapshot = captureMutationState(this.snapshotView(), this.canReuseCommittedTopicState());
    const guards: DerivationLeaseGuard[] = [];
    if (before) {
      for (const kind of ['summary', 'extraction', 'graph', 'topic'] as const) {
        const jobs = kind === 'summary' ? before.summaryJobs : kind === 'extraction' ? before.extractionJobs
          : kind === 'graph' ? before.graphProjectionJobs : before.memoryTopicState?.jobs ?? [];
        for (const job of jobs) if (job.status === 'running') guards.push({ kind, id: 'blockId' in job ? job.blockId : job.id,
          attempts: job.attempts, leaseUntil: job.leaseUntil ?? null });
      }
    }
    this.savingMetadata = snapshot;
    try {
      this.revision = before && this.storage.saveChanges
        ? await this.storage.saveChanges(this.namespace, this.committedMetadata ?? before, snapshot, this.revision, delta, guards, graphEpoch, this.cachedTopicWakeTimes ?? undefined)
        : await this.storage.save(this.namespace, snapshot, this.revision, delta, guards, graphEpoch);
    } finally {
      this.savingMetadata = undefined;
    }
    const persistedGraphIds = new Set(snapshot.graphProjectionJobs.map(job => job.id));
    for (const id of this.graphProjectionJobs.keys()) if (!persistedGraphIds.has(id)) this.graphProjectionJobs.delete(id);
    // SQLite may merge a concurrent heartbeat from the owner of a live attempt.
    for (const [jobs, live] of [[snapshot.summaryJobs, this.summaryJobs], [snapshot.extractionJobs, this.extractionJobs]] as const) {
      for (const job of jobs) {
        const current = live.get(job.blockId);
        if (current?.status === 'running' && current.attempts === job.attempts && current.updatedAt === job.updatedAt) current.leaseUntil = job.leaseUntil ?? null;
      }
    }
    for (const job of snapshot.graphProjectionJobs) {
      const current = this.graphProjectionJobs.get(job.id);
      if (current?.status === 'running' && current.attempts === job.attempts && current.updatedAt === job.updatedAt) current.leaseUntil = job.leaseUntil ?? null;
    }
    const topicRevisionBeforeMerge = this.topicDirectory.revision;
    for (const job of snapshot.memoryTopicState?.jobs ?? []) if (job.leaseUntil) this.topicDirectory.renewLease(job.id, job.attempts, job.updatedAt, job.leaseUntil);
    if (this.topicDirectory.revision !== topicRevisionBeforeMerge) this.cachedTopicWakeTimes = null;
    this.pendingRawUpserts.clear();
    this.pendingRawDeletes.clear();
    this.committedMetadata = snapshot;
    this.committedTopicRevision = this.topicDirectory.revision;
  }

  private restoreSnapshot(snapshot: StrataGateSnapshot, committed = false, owned = false, deferredGraph = false): void {
    this.eventSearchCache.clear();
    const copy = owned ? snapshot : normalizeSnapshot(snapshot);
    if (copy.blockTurnSize !== this.blockTurnSize) {
      throw new Error(`Snapshot blockTurnSize ${copy.blockTurnSize} does not match ${this.blockTurnSize}`);
    }
    this.deferredGraph = deferredGraph;
    this.deferredBlockPayloadIds.clear();
    this.deferredToolCallMessageIds.clear();
    this.deferredContentMessageIds.clear();
    this.hydratedBlockPayloadLru.clear();
    this.hydratedToolCallMessageLru.clear();
    this.hydratedContentMessageLru.clear();
    this.blockDecayLambdaValue = copy.blockDecayLambda;
    this.eventDecayLambdaValue = copy.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA;
    this.graphEnabledValue = copy.graphEnabled === true;
    this.graphEpoch = copy.graphEpoch ?? 0;
    this.graphApprovedEventIds = copy.graphBackfillEventIds ?? [];
    this.currentTurn = copy.currentTurn;
    replaceArray(this.openTail, copy.openTail);
    replaceArray(this.blocks, copy.blocks);
    this.rebuildRawMessageLookup();
    this.pendingRawUpserts.clear();
    this.pendingRawDeletes.clear();
    this.summaryJobs.clear();
    for (const job of copy.summaryJobs) this.summaryJobs.set(job.blockId, job);
    replaceArray(this.events, copy.events);
    replaceArray(this.agentEvents, copy.agentEvents);
    replaceArray(this.graphNodes, copy.graphNodes);
    replaceArray(this.graphEdges, copy.graphEdges);
    replaceArray(this.elements, copy.elements);
    this.extractionJobs.clear();
    for (const job of copy.extractionJobs) this.extractionJobs.set(job.blockId, job);
    this.elementProjectionJobs.clear();
    for (const job of copy.elementProjectionJobs) this.elementProjectionJobs.set(job.id, job);
    this.graphProjectionJobs.clear();
    for (const job of copy.graphProjectionJobs) this.graphProjectionJobs.set(job.id, job);
    this.usageReceipts.clear();
    for (const receipt of copy.usageReceipts) this.usageReceipts.set(receipt.id, receipt);
    this.ingestionReceipts.clear();
    for (const receipt of copy.ingestionReceipts) this.ingestionReceipts.set(receipt.id, receipt);
    this.externalMemoryImportJobs.clear();
    for (const job of copy.externalMemoryImportJobs) this.externalMemoryImportJobs.set(job.id, job);
    replaceArray(this.experiences, (copy.experiences ?? []));
    replaceArray(this.successfulModelResponses, (copy.successfulModelResponses ?? []));
    const loadedTopicState = committed && copy.memoryTopicState !== undefined
      ? structuredClone(copy.memoryTopicState)
      : undefined;
    this.topicDirectory.restore(copy.memoryTopicState);
    this.synchronizeTopics();
    this.validateReferences();
    if (committed) {
      this.committedMetadata = captureMutationState(this.snapshotView());
      // Keep committedMetadata.memoryTopicState faithful to what is actually on
      // disk before load-time normalize/synchronize mutations, so split-table
      // delta persistence removes any retired V2 jobs/versions cleanly.
      const topicChangedOnLoad = loadedTopicState !== undefined
        && !isDeepStrictEqual(loadedTopicState, this.topicDirectory.peekState());
      if (topicChangedOnLoad) {
        this.committedMetadata.memoryTopicState = loadedTopicState;
        this.committedTopicRevision = -1;
      } else {
        this.committedTopicRevision = this.topicDirectory.revision;
      }
    } else {
      this.committedTopicRevision = -1;
    }
  }

  private currentGraphPolicy(): GraphRuntimePolicy {
    return this.graphPolicy?.() ?? { enabled: this.graphEnabledValue, paused: false, epoch: this.graphEpoch, backfillEventIds: this.graphApprovedEventIds };
  }

  get graphEnabled(): boolean { return this.currentGraphPolicy().enabled; }
  private graphCanProcess(): boolean { const policy = this.currentGraphPolicy(); return policy.enabled && !policy.paused; }
  private assertGraphEpoch(epoch: number): void {
    if (!this.graphCanProcess() || this.currentGraphPolicy().epoch !== epoch) throw new Error('Knowledge Graph claim revoked; late result discarded');
  }

  /** Count only events that are not already covered by a current-version job. */
  graphBackfillStatus(): { enabled: boolean; pending: number; running: number; failed: number; total: number } {
    this.ensureGraphLoaded();
    const events = this.listAllEvents().filter(event => event.status !== 'forgotten' && event.status !== 'archived');
    const covered = new Set([...this.graphProjectionJobs.values()]
      .filter(job => job.projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION && job.status === 'completed')
      .flatMap(job => job.sourceEventIds));
    const pending = events.filter(event => !covered.has(event.id)
      && ![...this.graphProjectionJobs.values()].some(job => job.status !== 'completed' && job.sourceEventIds.includes(event.id))).length;
    return { enabled: this.graphEnabledValue, pending, running: [...this.graphProjectionJobs.values()].filter(job => job.status === 'running').length,
      failed: [...this.graphProjectionJobs.values()].filter(job => job.status === 'failed').length, total: events.length };
  }

  async setGraphEnabled(enabled: boolean, approvedEventIds?: readonly string[]): Promise<{ enabled: boolean; pending: number }> {
    if (enabled || this.graphEnabledValue) this.ensureGraphLoaded();
    return this.commitMutation(() => {
      if (enabled === this.graphEnabledValue) return this.graphBackfillStatus();
      this.graphEnabledValue = enabled;
      this.graphEpoch += 1;
      this.graphApprovedEventIds = enabled ? [...new Set(approvedEventIds ?? [])] : [];
      if (!enabled) {
        for (const job of this.graphProjectionJobs.values()) if (job.status === 'running') {
          job.status = 'failed'; job.lastError = 'Knowledge Graph disabled before completion.'; job.nextRetryAt = null;
          job.leaseUntil = null; job.updatedAt = toUtc8Iso(this.now());
        }
      } else if (approvedEventIds) {
        this.queueGraphProjection(approvedEventIds, 1);
      }
      return this.graphBackfillStatus();
    });
  }

  graphBackfillEventIds(): string[] {
    this.ensureGraphLoaded();
    const covered = new Set([...this.graphProjectionJobs.values()].filter(job => job.status === 'completed').flatMap(job => job.sourceEventIds));
    return this.listAllEvents().filter(event => event.status !== 'forgotten' && event.status !== 'archived' && !covered.has(event.id)).map(event => event.id);
  }

  private validateReferences(): void {
    const blockIds = new Set<string>();
    const messageBlockIds = new Map<string, string>();
    for (const block of this.blocks) {
      if (blockIds.has(block.id)) throw new Error(`Duplicate block ID in snapshot: ${block.id}`);
      blockIds.add(block.id);
      for (const message of block.l5Raw) {
        if (messageBlockIds.has(message.id)) throw new Error(`Duplicate message ID in snapshot: ${message.id}`);
        messageBlockIds.set(message.id, block.id);
      }
    }
    for (const message of this.openTail) {
      if (messageBlockIds.has(message.id)) throw new Error(`Duplicate message ID in snapshot: ${message.id}`);
      messageBlockIds.set(message.id, 'open-tail');
    }
    const eventIds = new Set<string>();
    for (const event of this.listAllEvents()) {
      if (eventIds.has(event.id)) throw new Error(`Duplicate event ID in snapshot: ${event.id}`);
      eventIds.add(event.id);
      if (event.sourceBlockId === undefined) {
        // Agent-recorded events may cite real conversation messages directly
        // (open tail or any sealed block) without a provenance block.
        for (const messageId of event.sourceMessageIds) {
          if (!messageBlockIds.has(messageId)) {
            throw new Error(`Event ${event.id} references unknown source message ${messageId}`);
          }
        }
        continue;
      }
      if (!blockIds.has(event.sourceBlockId)) throw new Error(`Unknown event source block in snapshot: ${event.sourceBlockId}`);
      const mergedSources = new Set<string>();
      for (const id of event.mergedFromEventIds ?? []) {
        const source = this.findEvent(id);
        if (!source || source.id === event.id || source.status !== 'archived'
          || !eventDuplicateStructuralCompatible(event, source)) throw new Error(`Invalid merged source for Event ${event.id}`);
        // Provenance and version succession are independent: a human-reviewed source
        // may retain its original successor. Validate the explicit provenance graph,
        // not a supersededBy chain that would overwrite that historical relationship.
        const seen = new Set<string>(); const pending = [source];
        while (pending.length) {
          const current = pending.pop()!;
          if (current.id === event.id) throw new Error(`Cyclic merged source for Event ${event.id}`);
          if (seen.has(current.id)) continue;
          seen.add(current.id);
          for (const sourceId of current.mergedFromEventIds ?? []) {
            const ancestor = this.findEvent(sourceId);
            if (ancestor) pending.push(ancestor);
          }
        }
        for (const messageId of source.sourceMessageIds) mergedSources.add(messageId);
      }
      for (const messageId of event.sourceMessageIds) {
        const blockId = messageBlockIds.get(messageId);
        if (!blockId || (blockId !== 'open-tail' && blockId !== event.sourceBlockId && !(blockIds.has(blockId) && event.sourceBlockIds?.includes(blockId)) && !mergedSources.has(messageId))) {
          throw new Error(`Event ${event.id} references a message outside source block ${event.sourceBlockId}`);
        }
      }
    }
    for (const job of this.extractionJobs.values()) {
      if (!blockIds.has(job.blockId) && job.status !== 'failed') throw new Error(`Unknown extraction job block in snapshot: ${job.blockId}`);
    }
    for (const job of this.summaryJobs.values()) {
      if (!blockIds.has(job.blockId) && job.status !== 'failed') throw new Error(`Unknown summary job block in snapshot: ${job.blockId}`);
    }
    if (!this.deferredGraph) {
    const elementIds = new Set<string>();
    for (const element of this.elements) {
      if (elementIds.has(element.id)) throw new Error(`Duplicate element ID in snapshot: ${element.id}`);
      elementIds.add(element.id);
      for (const eventId of element.sourceEventIds) {
        if (!eventIds.has(eventId)) throw new Error(`Element ${element.id} references unknown event ${eventId}`);
      }
      const sourceMessageIds = new Set(element.sourceEventIds.flatMap((eventId) =>
        this.findEvent(eventId)?.sourceMessageIds ?? []));
      for (const messageId of element.sourceMessageIds) {
        if (!sourceMessageIds.has(messageId)) {
          throw new Error(`Element ${element.id} references message ${messageId} outside its source events`);
        }
      }
      for (const fact of element.facts) {
        for (const eventId of fact.sourceEventIds) {
          if (!eventIds.has(eventId)) throw new Error(`Element fact ${fact.id} references unknown event ${eventId}`);
        }
      }
    }
    for (const job of this.elementProjectionJobs.values()) {
      for (const eventId of job.sourceEventIds) {
        if (!eventIds.has(eventId)) throw new Error(`Element projection ${job.id} references unknown event ${eventId}`);
      }
      for (const elementId of job.elementIds) {
        if (!elementIds.has(elementId)) throw new Error(`Element projection ${job.id} references unknown element ${elementId}`);
      }
    }
    const graphNodeIds = new Set<string>();
    for (const node of this.graphNodes) {
      if (graphNodeIds.has(node.id)) throw new Error(`Duplicate graph node ID in snapshot: ${node.id}`);
      graphNodeIds.add(node.id);
      for (const eventId of node.sourceEventIds) {
        if (!eventIds.has(eventId)) throw new Error(`Graph node ${node.id} references unknown event ${eventId}`);
      }
      for (const fact of node.facts) for (const eventId of fact.sourceEventIds) {
        if (!eventIds.has(eventId)) throw new Error(`Graph fact ${fact.id} references unknown event ${eventId}`);
      }
    }
    const graphEdgeIds = new Set<string>();
    for (const edge of this.graphEdges) {
      if (graphEdgeIds.has(edge.id)) throw new Error(`Duplicate graph edge ID in snapshot: ${edge.id}`);
      graphEdgeIds.add(edge.id);
      if (!graphNodeIds.has(edge.fromNodeId) || !graphNodeIds.has(edge.toNodeId)) {
        throw new Error(`Graph edge ${edge.id} references an unknown node`);
      }
      for (const eventId of edge.sourceEventIds) {
        if (!eventIds.has(eventId)) throw new Error(`Graph edge ${edge.id} references unknown event ${eventId}`);
      }
    }
    for (const event of this.listAllEvents()) for (const nodeId of event.temporal.participantNodeIds ?? []) {
      if (!graphNodeIds.has(nodeId)) throw new Error(`Event ${event.id} references unknown graph node ${nodeId}`);
    }
    for (const job of this.graphProjectionJobs.values()) {
      for (const eventId of job.sourceEventIds) if (!eventIds.has(eventId)) {
        if (job.status === 'failed') continue; // Retained failure history may outlive a deleted source.
        throw new Error(`Graph projection ${job.id} references unknown event ${eventId}`);
      }
      for (const nodeId of job.nodeIds) if (!graphNodeIds.has(nodeId)) {
        throw new Error(`Graph projection ${job.id} references unknown node ${nodeId}`);
      }
      for (const edgeId of job.edgeIds) if (!graphEdgeIds.has(edgeId)) {
        throw new Error(`Graph projection ${job.id} references unknown edge ${edgeId}`);
      }
    }
    }
  }
}
