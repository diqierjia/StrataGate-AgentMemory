import { validDate } from './daily-notes.js'
import { createHash } from 'node:crypto'
import { dreamingStatus } from './dreaming.js'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import {
  DERIVATION_MAX_ATTEMPTS,
  DEFAULT_EVENT_DECAY_LAMBDA,
  AUTO_EXTRACTED_QUOTES_NOTICE,
  deterministicBlockLayers,
  buildBlockTimeline,
  effectiveGraphNodeView,
  estimateTokens,
  EXTERNAL_MEMORY_EXPORT_PROMPT_ZH_CN,
  formatRawTranscript,
  getBlockDecayView,
  hasBlockSummaryLayers,
  KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
  MEMORY_TOPIC_PROJECTOR_VERSION,
  MemoryTopicDirectory,
  memoryTopicEventFingerprint,
  memoryTopicUnfinishedJobEventIds,
  memoryWeightAt,
  PROFILE_FIELDS,
  preserveAttachmentReferences,
  profileLength,
  TOPIC_MAX_ATTEMPTS,
  safeTopicDiagnostics,
  staleFailedJobs,
  type ElementCard,
  type EventCard,
  type ExternalMemoryAction,
  type MemoryBlock,
  type RawMessage,
  type AdminReadModel,
  type AdminReadEntry,
  type UsageReceipt,
} from '@diqier/stratagate'
import type { FeedbackDraftInput, StrataGateRuntime } from './runtime.js'
import { clusterKnowledgeGraph } from './graph-clustering.js'
import { memoryOverview, type MemoryOverviewStats } from './memory-overview.js'
import { memoryTopicSections, memoryTopicSectionNavigation, renderMemoryDirectory, sortMemoryTopics } from './topics.js'

const LEGACY_THREAD_ID = '__legacy__'
const nodeRequire = createRequire(import.meta.url)

function currentPluginVersion(): string {
  try {
    const value = nodeRequire('../package.json') as { version?: unknown }
    if (typeof value.version === 'string' && value.version.trim()) return value.version
  } catch {}
  return 'unknown'
}

const STRATAGATE_DSH_VERSION = currentPluginVersion()
// Invalidate cached paragraph-based views even for prerelease builds that share
// a package version and unchanged database revision.
const TOPIC_DIRECTORY_VIEW_VERSION = 7

function graphProjectionIsProcessing(job: {
  status: string
  attempts: number
  nextRetryAt: string | null
}): boolean {
  return derivationJobState(job, false) === 'processing'
    || derivationJobState(job, false) === 'retryable'
}

type DerivationJobState = 'processing' | 'retryable' | 'terminal-failed' | 'completed' | 'blocked'

function derivationJobState(job: {
  status: string
  attempts: number
  nextRetryAt: string | null
}, completed: boolean): DerivationJobState {
  if (completed || job.status === 'succeeded' || job.status === 'skipped' || job.status === 'completed') return 'completed'
  if (job.status === 'running') return 'processing'
  if (job.status === 'pending') return job.attempts < DERIVATION_MAX_ATTEMPTS ? 'processing' : 'blocked'
  if (job.status === 'failed') {
    const retryable = job.attempts < DERIVATION_MAX_ATTEMPTS
      && job.nextRetryAt !== null
      && Number.isFinite(Date.parse(job.nextRetryAt))
    return retryable ? 'retryable' : 'terminal-failed'
  }
  return 'blocked'
}

function summarizeDerivationJobs(jobs: ReadonlyArray<{
  status: string
  attempts: number
  nextRetryAt: string | null
}>, completed: (job: { status: string }) => boolean): {
  processing: number
  retryable: number
  terminalFailed: number
  completed: number
  blocked: number
} {
  const result = { processing: 0, retryable: 0, terminalFailed: 0, completed: 0, blocked: 0 }
  for (const job of jobs) {
    const state = derivationJobState(job, completed(job))
    if (state === 'processing') result.processing += 1
    else if (state === 'retryable') {
      result.retryable += 1
      result.processing += 1
    } else if (state === 'terminal-failed') result.terminalFailed += 1
    else if (state === 'completed') result.completed += 1
    else result.blocked += 1
  }
  return result
}

function installedPackageVersion(names: readonly string[]): string {
  for (const name of names) {
    try {
      const value = nodeRequire(`${name}/package.json`) as { version?: unknown }
      if (typeof value.version === 'string' && value.version.trim()) return value.version
    } catch {}
  }
  return 'unknown'
}

interface DisplayBlock {
  id: string
  source: MemoryBlock
  threadId: string
  messages: RawMessage[]
  virtual: boolean
  turnRange: [number, number]
}

interface RecoveredSnapshotView {
  blocks: DisplayBlock[]
  openMessages: Array<{ message: RawMessage; threadId: string }>
  receiptThreads: Map<string, string>
  receiptActivity: Map<string, string>
  receiptTurns: Map<string, number>
}

export interface WebResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body: string): void
}

export interface WebRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  /** Parsed JSON body supplied by the host web server (or a JSON string). */
  body?: unknown
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>
}

export interface WebServerLike {
  register(route: {
    readonly kind: 'prefix'
    readonly path: string
    readonly handler: (req: WebRequest, res: WebResponse) => Promise<void>
  }): () => void
}

function sendJson(res: WebResponse, status: number, body: unknown, preserveProfileText = false): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(preserveProfileText ? body : redactValue(body)))
}

function numeric(value: string | null, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, Math.floor(parsed))) : fallback
}

function redact(text: string): string {
  return text
    .replace(/\b(?:sk|gh[opasu]|github_pat)_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}={0,2}\b/gi, '$1[REDACTED]')
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*([^\s,;]+)/gi, '$1=[REDACTED]')
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]))
  }
  return value
}

function redactedMessage(message: RawMessage, blockId: string | null): RawMessage & { blockId: string | null } {
  const { toolCalls, ...base } = message
  const common = { ...base, content: redact(message.content), blockId }
  return toolCalls
    ? { ...common, toolCalls: redactValue(toolCalls) as NonNullable<RawMessage['toolCalls']> }
    : common
}

function sourceMessages(snapshot: AdminReadModel, ids?: ReadonlySet<string>): Array<RawMessage & { blockId: string | null }> {
  const output: Array<RawMessage & { blockId: string | null }> = []
  for (const block of snapshot.blocks) {
    for (const message of block.l5Raw) {
      if (!ids || ids.has(message.id)) {
        output.push(redactedMessage(message, block.id))
      }
    }
  }
  for (const message of snapshot.openTail) {
    if (!ids || ids.has(message.id)) {
      output.push(redactedMessage(message, null))
    }
  }
  return output
}

interface DisplayLayer {
  level: number
  content: string
  tokens: number
  percentOfL5: number
}

function withLayerMetrics(layers: Array<{ level: number; content: string }>): DisplayLayer[] {
  const tokenCounts = new Map(layers.map(({ level, content }) => [level, estimateTokens(content)]))
  const l5Tokens = tokenCounts.get(5) ?? 0
  return layers.map((layer) => {
    const tokens = tokenCounts.get(layer.level) ?? 0
    const percentOfL5 = layer.level === 5
      ? 100
      : l5Tokens > 0 ? Math.round(tokens / l5Tokens * 100) : 0
    return { ...layer, tokens, percentOfL5 }
  })
}

function blockLayers(block: MemoryBlock): DisplayLayer[] {
  const deterministic = deterministicBlockLayers(block.l5Raw)
  if (!hasBlockSummaryLayers(block)) {
    return withLayerMetrics([
      { level: 3, content: preserveAttachmentReferences(deterministic.l3Condensed, block.l5Raw) },
      { level: 4, content: preserveAttachmentReferences(deterministic.l4Readable, block.l5Raw) },
      { level: 5, content: preserveAttachmentReferences(formatRawTranscript(block.l5Raw), block.l5Raw) },
    ])
  }
  return withLayerMetrics([
    { level: 0, content: preserveAttachmentReferences(`${block.l0Title}\nTags: ${block.l0Tags.join(', ') || 'none'}`, block.l5Raw) },
    { level: 1, content: preserveAttachmentReferences(block.l1Summary || block.l0Title, block.l5Raw) },
    { level: 2, content: preserveAttachmentReferences(block.l2Keypoints.map((point) => `- ${point}`).join('\n') || block.l1Summary || block.l0Title, block.l5Raw) },
    { level: 3, content: preserveAttachmentReferences(deterministic.l3Condensed || block.l2Keypoints.join('\n') || block.l1Summary, block.l5Raw) },
    { level: 4, content: preserveAttachmentReferences(deterministic.l4Readable || deterministic.l3Condensed, block.l5Raw) },
    { level: 5, content: preserveAttachmentReferences(formatRawTranscript(block.l5Raw), block.l5Raw) },
  ])
}

interface EventWeightTrajectoryPoint {
  turn: number
  weight: number
  kind: 'sample' | 'creation' | 'adoption' | 'current'
  label?: string
  adoptionCount?: number
}

interface EventWeightTrajectorySegment {
  certainty: 'known' | 'incomplete'
  points: EventWeightTrajectoryPoint[]
}

function sampledEventWeight(
  event: EventCard,
  turn: number,
  lastAdoptedTurn: number,
  mentionCount: number,
  eventDecayLambda = DEFAULT_EVENT_DECAY_LAMBDA,
): number {
  return memoryWeightAt({
    status: event.status,
    weight: { ...event.weight, lastAdoptedTurn, mentionCount },
  }, turn, eventDecayLambda)
}

function appendWeightSegment(
  points: EventWeightTrajectoryPoint[],
  event: EventCard,
  fromTurn: number,
  toTurn: number,
  mentionCount: number,
  eventDecayLambda = DEFAULT_EVENT_DECAY_LAMBDA,
): void {
  if (toTurn < fromTurn) return
  if (toTurn === fromTurn) return
  const span = toTurn - fromTurn
  const samples = Math.min(256, Math.max(12, Math.ceil(span * 12)))
  const step = span / samples
  for (let turn = fromTurn; turn < toTurn; turn += step) {
    points.push({ turn, weight: sampledEventWeight(event, turn, fromTurn, mentionCount, eventDecayLambda), kind: 'sample' })
  }
  points.push({ turn: toTurn, weight: sampledEventWeight(event, toTurn, fromTurn, mentionCount, eventDecayLambda), kind: 'sample' })
}

function eventWeightTrajectory(snapshot: AdminReadModel, event: EventCard): unknown {
  const currentTurn = snapshot.currentTurn
  const eventDecayLambda = snapshot.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA
  const formedTurn = Number.isSafeInteger(event.formedTurn) && event.formedTurn! >= 0
    ? event.formedTurn!
    : null
  const sourceBlock = snapshot.blocks.find(({ id }) => id === event.sourceBlockId)
  const sourceBlockEndTurn = Number.isSafeInteger(sourceBlock?.endTurn) && sourceBlock!.endTurn >= 0
    ? sourceBlock!.endTurn
    : null
  const effectiveAdoptions = Math.max(0, event.weight.mentionCount - 1)
  const adoptionReceipts = snapshot.usageReceipts.filter(({ eventIds }) => eventIds.includes(event.id))
  const adoptionTurns = adoptionReceipts
    .map(({ audit }) => audit?.turn)
    .filter((turn): turn is number => Number.isSafeInteger(turn) && turn! >= 0)
    .sort((left, right) => left - right)
  const confirmedAdoptionTurns = [...adoptionTurns]
  if (effectiveAdoptions > 0 && Number.isSafeInteger(event.weight.lastAdoptedTurn) && event.weight.lastAdoptedTurn >= 0) {
    confirmedAdoptionTurns.push(event.weight.lastAdoptedTurn)
  }
  confirmedAdoptionTurns.sort((left, right) => left - right)
  const groupedAdoptions = [...new Set(confirmedAdoptionTurns)].map((turn) => ({
    turn,
    adoptionCount: Math.max(1, adoptionTurns.filter((value) => value === turn).length),
  }))
  const earliestKnownAdoptionTurn = groupedAdoptions[0]?.turn ?? null
  const trajectoryStartTurn = formedTurn ?? sourceBlockEndTurn ?? earliestKnownAdoptionTurn ?? currentTurn
  const formationTurnSource = formedTurn !== null ? 'formedTurn' : sourceBlockEndTurn !== null ? 'sourceBlock' : null
  const historyComplete = adoptionReceipts.length === effectiveAdoptions
    && adoptionTurns.length === adoptionReceipts.length
    && (effectiveAdoptions === 0 || adoptionTurns.at(-1) === event.weight.lastAdoptedTurn)
    && adoptionTurns.every((turn) => turn >= trajectoryStartTurn)
    && (effectiveAdoptions > 0 || event.weight.lastAdoptedTurn === trajectoryStartTurn)
  const adoptionHistoryComplete = adoptionReceipts.length === effectiveAdoptions
    && adoptionReceipts.every((receipt) => Boolean(receipt.createdAt)
      && Number.isFinite(Date.parse(receipt.createdAt))
      && Boolean(receipt.audit?.sessionId?.trim())
      && Number.isSafeInteger(receipt.audit?.turn)
      && receipt.audit!.turn! >= 0)
    && (formedTurn === null || adoptionReceipts.every((receipt) => receipt.audit!.turn! >= formedTurn))
  const adoptionHistory = adoptionReceipts
      .filter((receipt) => Boolean(receipt.createdAt)
        && Number.isFinite(Date.parse(receipt.createdAt))
        && Boolean(receipt.audit?.sessionId?.trim())
        && Number.isSafeInteger(receipt.audit?.turn)
        && receipt.audit!.turn! >= 0
        && (formedTurn === null || receipt.audit!.turn! >= formedTurn))
      .map((receipt) => ({
        receiptId: receipt.id,
        createdAt: receipt.createdAt,
        sessionId: receipt.audit!.sessionId!,
        turn: receipt.audit!.turn!,
        ...(formedTurn === null ? {} : { relativeTurn: receipt.audit!.turn! - formedTurn }),
        evidenceRefs: receipt.audit?.evidenceRefs ?? [],
      }))
      .sort((left, right) => left.turn - right.turn || left.createdAt.localeCompare(right.createdAt))
  const canInterpolate = event.status !== 'forgotten' && event.status !== 'archived'
    && event.weight.forcedCap === null && !event.weight.pinned
  const segments: EventWeightTrajectorySegment[] = []
  const originPoint: EventWeightTrajectoryPoint | null = formationTurnSource
    ? { turn: trajectoryStartTurn, weight: 1, kind: 'creation', label: formationTurnSource === 'formedTurn' ? '形成' : '来源' }
    : null

  if (canInterpolate && historyComplete && originPoint) {
    const lifecycle: EventWeightTrajectoryPoint[] = [originPoint]
    let anchorTurn = trajectoryStartTurn
    let mentionCount = 1
    for (const { turn, adoptionCount } of groupedAdoptions) {
      if (turn < trajectoryStartTurn || turn > currentTurn) continue
      appendWeightSegment(lifecycle, event, anchorTurn, turn, mentionCount, eventDecayLambda)
      lifecycle.push({ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' })
      anchorTurn = turn
      mentionCount += adoptionCount
    }
    appendWeightSegment(lifecycle, event, anchorTurn, currentTurn, mentionCount, eventDecayLambda)
    segments.push({ certainty: 'known', points: lifecycle })
  } else if (canInterpolate) {
    let anchorPoint = originPoint
    let mentionCount = 1
    const visibleAdoptions = groupedAdoptions.filter(({ turn }) => turn >= trajectoryStartTurn && turn <= currentTurn)
    for (const { turn, adoptionCount } of visibleAdoptions) {
      if (anchorPoint && turn > anchorPoint.turn) {
        const incomplete: EventWeightTrajectoryPoint[] = [anchorPoint]
        appendWeightSegment(incomplete, event, anchorPoint.turn, turn, mentionCount, eventDecayLambda)
        incomplete.push({ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' })
        segments.push({ certainty: 'incomplete', points: incomplete })
      } else {
        segments.push({ certainty: 'known', points: [{ turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' }] })
      }
      anchorPoint = { turn, weight: 1, kind: 'adoption', adoptionCount, label: adoptionCount > 1 ? `采纳 ×${adoptionCount}` : '采纳' }
      mentionCount += adoptionCount
    }
    if (anchorPoint && anchorPoint.turn <= currentTurn) {
      const latestIsReliable = effectiveAdoptions > 0
        && anchorPoint.turn === event.weight.lastAdoptedTurn
        && visibleAdoptions.at(-1)?.turn === event.weight.lastAdoptedTurn
      const tail: EventWeightTrajectoryPoint[] = [anchorPoint]
      appendWeightSegment(tail, event, anchorPoint.turn, currentTurn, latestIsReliable ? event.weight.mentionCount : mentionCount, eventDecayLambda)
      if (tail.length > 1) segments.push({ certainty: latestIsReliable ? 'known' : 'incomplete', points: tail })
    } else if (originPoint && originPoint.turn <= currentTurn) {
      const tail: EventWeightTrajectoryPoint[] = [originPoint]
      appendWeightSegment(tail, event, originPoint.turn, currentTurn, 1, eventDecayLambda)
      if (tail.length > 1) segments.push({ certainty: historyComplete ? 'known' : 'incomplete', points: tail })
      else segments.push({ certainty: 'known', points: [originPoint] })
    }
  } else if (originPoint) {
    segments.push({ certainty: 'known', points: [originPoint] })
  }

  const currentWeight = memoryWeightAt(event, currentTurn, eventDecayLambda)
  const lastSegment = segments.at(-1)
  if (!lastSegment || lastSegment.points.at(-1)?.turn !== currentTurn) {
    segments.push({ certainty: 'known', points: [{ turn: currentTurn, weight: currentWeight, kind: 'current', label: '当前' }] })
  } else if (lastSegment.points.at(-1)?.kind === 'sample') {
    lastSegment.points[lastSegment.points.length - 1] = { ...lastSegment.points[lastSegment.points.length - 1]!, weight: currentWeight, kind: 'current', label: '当前' }
  } else {
    segments.push({ certainty: 'known', points: [{ turn: currentTurn, weight: currentWeight, kind: 'current', label: '当前' }] })
  }
  const points = segments.flatMap(({ points: segmentPoints }) => segmentPoints)

  return {
    scale: 'conversation_turn',
    formedTurn,
    trajectoryStartTurn,
    formationTurnSource,
    currentTurn,
    currentWeight,
    effectiveAdoptions,
    floorWeight: event.weight.floorWeight,
    criticality: event.criticality,
    latestAdoptionTurn: effectiveAdoptions > 0 ? event.weight.lastAdoptedTurn : null,
    turnsSinceLatestAdoption: effectiveAdoptions > 0
      ? Math.max(0, currentTurn - event.weight.lastAdoptedTurn)
      : null,
    lastRetrievedAt: event.weight.lastRetrievedAt,
    recordedAdoptionTurns: adoptionTurns,
    historyComplete,
    adoptionHistoryComplete,
    adoptionHistory,
    segments,
    points,
    note: !canInterpolate
      ? '固定、封存或状态上限的变更轮次没有历史记录，因此仅显示当前真实权重。'
      : !historyComplete
        ? '旧版本未记录部分采纳的具体轮次；确定节点与区间照常显示，缺失区间仅作趋势连接。'
        : effectiveAdoptions > 0
          ? '采纳轮次来自真实使用回执。'
          : '尚未被 Agent 采纳。',
  }
}

function eventSummary(event: EventCard, snapshot?: AdminReadModel): unknown {
  return {
    id: event.id,
    formedTurn: event.formedTurn,
    title: event.title,
    summary: event.summary,
    quotes: event.quotes,
    ...(event.mergedFromEventIds?.length ? { mergedFromEventIds: event.mergedFromEventIds } : {}),
    tags: event.tags,
    sourceBlockId: event.sourceBlockId,
    sourceMessageIds: event.sourceMessageIds,
    temporal: event.temporal,
    scope: event.scope,
    criticality: event.criticality,
    ...(event.catalogHints === undefined ? {} : { catalogHints: event.catalogHints }),
    ...(event.extractorVersion === undefined ? {} : { extractorVersion: event.extractorVersion }),
    ...(event.quotesOrigin === 'auto_extracted' ? { quotesOrigin: event.quotesOrigin, quotesNotice: AUTO_EXTRACTED_QUOTES_NOTICE } : {}),
    status: event.status,
    supersededBy: event.supersededBy,
    weight: event.weight,
    ...(snapshot ? { weightTrajectory: eventWeightTrajectory(snapshot, event) } : {}),
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
  }
}

function elementSummary(element: ElementCard): unknown {
  return {
    id: element.id,
    name: element.name,
    type: element.type,
    aliases: element.aliases,
    currentState: element.currentState,
    facts: element.facts,
    sourceEventIds: element.sourceEventIds,
    sourceMessageIds: element.sourceMessageIds,
    weight: element.weight,
    createdAt: element.createdAt,
    updatedAt: element.updatedAt,
  }
}

function matchesQuery(value: unknown, query: string): boolean {
  if (!query) return true
  return JSON.stringify(value).toLocaleLowerCase().includes(query.toLocaleLowerCase())
}

function associationIndex<T>(values: readonly T[], keys: (value: T) => readonly string[]): Map<string, T[]> {
  const index = new Map<string, T[]>()
  for (const value of values) for (const key of new Set(keys(value))) {
    const group = index.get(key) ?? []
    group.push(value)
    index.set(key, group)
  }
  return index
}

function indexedAssociations<T>(index: ReadonlyMap<string, readonly T[]>, keys: Iterable<string>, order: ReadonlyMap<T, number>): T[] {
  const values = new Set<T>()
  for (const key of keys) for (const value of index.get(key) ?? []) values.add(value)
  return [...values].sort((left, right) => order.get(left)! - order.get(right)!)
}

async function requiredSnapshot(runtime: StrataGateRuntime, namespace: string): Promise<AdminReadModel> {
  const snapshot = await runtime.adminSnapshot(namespace)
  if (!snapshot) throw new AdminHttpError(404, `Unknown StrataGate namespace: ${namespace}`)
  return snapshot
}

class AdminHttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message)
  }
}

/** Rebuild the display on a clone, without opening a writer or claiming work. */
function topicDirectoryProjection(snapshot: AdminReadModel, agentMemoryWeight: number) {
  const visibleEvents = [...snapshot.events, ...(agentMemoryWeight > 0 ? snapshot.agentEvents : [])]
    .filter((event) => event.status === 'active' || event.status === 'superseded')
  const directory = new MemoryTopicDirectory()
  directory.restore(snapshot.memoryTopicState)
  const state = directory.snapshot(visibleEvents)
  directory.restore(state)
  let topics = directory.list(visibleEvents)
  if (agentMemoryWeight <= 0) {
    // Match the tool/context lane control: a mixed topic's language is hidden,
    // while each allowed conversation Event remains independently reachable.
    topics = topics.filter((topic) => !topic.isFallback)
    const assigned = new Set(topics.flatMap((topic) => topic.sourceEventIds))
    topics.push(...new MemoryTopicDirectory().list(visibleEvents.filter(({ id }) => !assigned.has(id))))
  }
  topics = sortMemoryTopics(topics)
  const chapters = topics.filter((topic) => !topic.isFallback)
  const pendingIds = new Set(topics.filter((topic) => topic.isFallback).flatMap((topic) => topic.sourceEventIds))
  const pending = visibleEvents.filter(({ id }) => pendingIds.has(id))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
  const versions = new Map(visibleEvents.map((event) => [event.id, memoryTopicEventFingerprint(event)]))
  const frozen = state.bootstrap?.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION ? state.bootstrap : null
  // Changed, forgotten, archived or disabled-lane sources no longer belong to
  // this frozen history. Failures are never counted as successful completions.
  const relationKey = (topicId: string | undefined, id: string, version: string) => JSON.stringify([topicId ?? null, id, version])
  const backfillRelations = Object.entries(state.sectionBackfill ?? {}).flatMap(([topicId, pending]) =>
    Object.entries(pending).filter(([id, version]) => versions.get(id) === version)
      .map(([id, version]) => ({ topicId, id, version })))
  const budgetedVersions = { ...(frozen?.sourceVersions ?? {}), ...state.rebuildVersions }
  const history = frozen ? Object.entries(budgetedVersions)
    .filter(([id, version]) => versions.get(id) === version) : []
  const ordinaryOutstanding = history.filter(([id, version]) => state.projectedVersions[id] !== version)
  const outstanding = new Set([...ordinaryOutstanding.map(([id]) => id), ...backfillRelations.map(({ id }) => id)])
  const outstandingWork = new Set([...ordinaryOutstanding.map(([id, version]) => relationKey(undefined, id, version)),
    ...backfillRelations.map(({ topicId, id, version }) => relationKey(topicId, id, version))])
  const failedWork = new Set<string>()
  const failures = state.jobs.flatMap((job) => {
    if (job.superseded || job.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
      || job.status !== 'failed' || (job.attempts < TOPIC_MAX_ATTEMPTS && job.nextRetryAt !== null)
      || !Object.entries({ ...job.sourceVersions, ...job.dependencyVersions })
        .every(([id, version]) => versions.get(id) === version)) return []
    const diagnostics = safeTopicDiagnostics(job.diagnostics)
    const ids = memoryTopicUnfinishedJobEventIds(job, state, versions).filter((id) => {
      const key = relationKey(job.sectionBackfillTopicId, id, job.sourceVersions[id]!)
      if (!outstandingWork.has(key)) return false
      failedWork.add(key); return true
    })
    return ids.length > 0 ? [{
      jobId: job.id, eventIds: ids, attempts: job.attempts,
      // Topic failures store reason codes, never raw model output.
      diagnostics,
      lastError: diagnostics
        ? `${diagnostics.category}: ${diagnostics.reason}`
        : ['timeout', 'source-changed', 'invalid-output', 'worker-failed'].includes(job.lastError ?? '')
        ? job.lastError : 'worker-failed',
      updatedAt: job.updatedAt,
    }] : []
  })
  const total = new Set([...history.map(([id]) => id), ...backfillRelations.map(({ id }) => id)]).size
  const failedRelations = backfillRelations.filter(({ topicId, id, version }) => failedWork.has(relationKey(topicId, id, version))).length
  const bootstrap = frozen ? {
    status: outstandingWork.size === 0 ? 'completed'
      : outstandingWork.size === failedWork.size ? 'failed'
      : frozen.status === 'pending' ? 'pending' : 'running',
    total,
    completed: total - outstanding.size,
    failedEvents: new Set(failures.flatMap(({ eventIds }) => eventIds)).size,
    sectionBackfill: { pendingRelations: backfillRelations.length, failedRelations },
    failures,
  } : null
  // Failure pages are directory scopes too: a job-only change must invalidate
  // their cached token even when every Event and chapter remains unchanged.
  const revision = createHash('sha256').update(JSON.stringify({
    viewVersion: TOPIC_DIRECTORY_VIEW_VERSION,
    topics: chapters,
    pending: pending.map(({ id }) => id),
    versions: [...versions].sort(([left], [right]) => left.localeCompare(right)),
    bootstrap,
    agentMemoryWeight,
  })).digest('hex')
  return {
    visibleEvents,
    pending,
    chapters,
    failures,
    data: {
      navigationOnly: true as const,
      dreaming: dreamingStatus(snapshot.memoryTopicState?.dreaming, snapshot.memoryTopicState?.dreamingSnapshots ?? []),
      revision,
      context: renderMemoryDirectory(topics, visibleEvents),
      topics: chapters.map((topic) => ({
        id: topic.id, title: topic.title, description: topic.description,
        createdAt: topic.createdAt, updatedAt: topic.updatedAt,
        coverage: { ...topic.coverage, unassignedEvents: (() => {
          const assigned = new Set(memoryTopicSections(topic).flatMap((section) => section.sourceEventIds))
          return topic.sourceEventIds.filter((id) => !assigned.has(id)).length
        })() },
        sections: memoryTopicSectionNavigation(topic),
        overview: topic.overview.map((part) => ({
          kind: part.kind, text: part.text,
          ...(part.title === undefined ? {} : { title: part.title }),
          sourceEventCount: new Set(part.sourceEventIds).size,
        })),
      })),
      pending: { total: pending.length },
      bootstrap: bootstrap ? {
        ...bootstrap,
        failures: failures.map(({ eventIds, ...failure }) => ({ ...failure, eventCount: eventIds.length })),
      } : null,
    },
  }
}

async function topicDirectory(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  return { namespace, ...topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1).data }
}

const TOPIC_EVENT_PAGE_LIMIT = 9

function topicEventPageNumber(url: URL, name: 'offset' | 'limit', fallback: number): number {
  const value = url.searchParams.get(name)
  if (value === null) return fallback
  if (!/^\d{1,32}$/.test(value)) throw new AdminHttpError(400, `${name} must be a non-negative integer`)
  const parsed = Number(value)
  if (name === 'offset' && !Number.isSafeInteger(parsed)) {
    throw new AdminHttpError(400, 'offset must be a safe integer')
  }
  return name === 'limit' ? Math.max(1, Math.min(TOPIC_EVENT_PAGE_LIMIT, parsed)) : parsed
}

/** Only current topic-owned references can be paged; arbitrary IDs are never accepted. */
async function topicEvents(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const allowed = new Set(['namespace', 'topicId', 'sectionKey', 'offset', 'limit', 'expectedRevision'])
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
      throw new AdminHttpError(400, 'Unknown or repeated topic Event parameter')
    }
  }
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const topicId = url.searchParams.get('topicId')?.trim() ?? ''
  const sectionKey = url.searchParams.get('sectionKey')?.trim() || null
  const expectedRevision = url.searchParams.get('expectedRevision')
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (!topicId) throw new AdminHttpError(400, 'topicId is required')
  if (namespace.length > 512 || topicId.length > 512 || (sectionKey?.length ?? 0) > 512) {
    throw new AdminHttpError(400, 'Topic Event parameter is too long')
  }
  if (expectedRevision !== null && !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    throw new AdminHttpError(400, 'expectedRevision must be a directory revision')
  }
  const offset = topicEventPageNumber(url, 'offset', 0)
  const limit = topicEventPageNumber(url, 'limit', TOPIC_EVENT_PAGE_LIMIT)
  const snapshot = await requiredSnapshot(runtime, namespace)
  const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1)
  const { data } = projection
  if (expectedRevision !== null && expectedRevision !== data.revision) {
    throw new AdminHttpError(409, 'Memory directory changed; reload the directory before reading more Events', {
      code: 'directory-changed', revision: data.revision,
    })
  }
  let ids: string[]
  if (topicId === 'pending') {
    if (sectionKey === null) ids = projection.pending.map(({ id }) => id)
    else if (sectionKey.startsWith('failure:')) {
      const failure = projection.failures.find(({ jobId }) => jobId === sectionKey.slice('failure:'.length))
      if (!failure) throw new AdminHttpError(404, 'Unknown or unavailable Topic failure')
      // A partially rebuilt chapter already indexes its unchanged members.
      // Current failed inputs remain inspectable even outside fallback rows.
      ids = failure.eventIds
    } else throw new AdminHttpError(404, 'Unknown or unavailable pending Topic section')
  } else {
    const topic = projection.chapters.find(({ id }) => id === topicId)
    if (!topic) throw new AdminHttpError(404, 'Unknown or unavailable memory topic')
    if (sectionKey === null) ids = topic.sourceEventIds
    else if (sectionKey === 'uncovered') {
      const covered = new Set(memoryTopicSections(topic).flatMap((section) => section.sourceEventIds))
      ids = topic.sourceEventIds.filter((id) => !covered.has(id))
    } else {
      const resolvedKey = topic.sectionAliases?.[sectionKey] ?? sectionKey
      const section = memoryTopicSections(topic).find((candidate) => candidate.key === resolvedKey)
      if (!section) throw new AdminHttpError(404, 'Unknown or unavailable memory topic section')
      ids = section.sourceEventIds
    }
  }
  const byId = new Map(projection.visibleEvents.map((event) => [event.id, event]))
  const sources = [...new Set(ids)].flatMap((id) => byId.get(id) ?? [])
  const page = sources.slice(offset, offset + limit)
  return {
    namespace, revision: data.revision, topicId, sectionKey, total: sources.length, offset, limit,
    nextOffset: offset + page.length < sources.length ? offset + page.length : null,
    items: page.map(({ id, title, status, createdAt }) => ({ id, title, status, createdAt })),
  }
}

/** Read-only graph work view. Retained jobs without a live source are history. */
function liveGraphProjection(snapshot: AdminReadModel, processing = true) {
  const eventIds = new Set([...snapshot.events, ...snapshot.agentEvents]
    .filter(({ status }) => status !== 'forgotten' && status !== 'archived')
    .map(({ id }) => id))
  const stale = new Set(staleFailedJobs(snapshot, false).filter(job => job.kind === 'graph-projection').map(job => job.id))
  const jobs = snapshot.graphProjectionJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(job.id))) && job.lastError !== 'Graph claim revoked'
    && (processing || job.status === 'completed' || job.status === 'failed') && job.sourceEventIds.some((id) => eventIds.has(id)))
  const status = summarizeDerivationJobs(jobs, (job) => job.status === 'completed')
  const projected = new Set(jobs
    .filter(({ status, projectorVersion }) => status === 'completed' && projectorVersion === KNOWLEDGE_GRAPH_PROJECTOR_VERSION)
    .flatMap(({ sourceEventIds }) => sourceEventIds.filter((id) => eventIds.has(id)))).size
  const total = eventIds.size
  const complete = projected === total && status.processing === 0 && status.terminalFailed === 0 && status.blocked === 0
  const state = status.processing > 0 ? 'processing' : status.terminalFailed > 0 ? 'failed' : complete ? 'complete' : 'incomplete'
  return {
    jobs, status,
    migration: {
      projected, total,
      pending: jobs.filter(({ status }) => status === 'pending').length,
      running: jobs.filter(({ status }) => status === 'running').length,
      failed: status.terminalFailed, retryable: status.retryable, processing: status.processing, state, complete,
    },
  }
}

function latestIso(values: Array<string | null | undefined>): string | null {
  let latest = Number.NEGATIVE_INFINITY
  for (const value of values) {
    const parsed = value ? Date.parse(value) : Number.NaN
    if (Number.isFinite(parsed) && parsed > latest) latest = parsed
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null
}

/** 画像和短期记忆不在记忆快照里；读不到就留空，不让总览整页失败。 */
async function memoryOverviewRows(runtime: StrataGateRuntime, entries: readonly AdminReadEntry[]): Promise<Map<string, { profile: MemoryOverviewStats['layers']['profile']; shortTerm: MemoryOverviewStats['layers']['shortTerm'] }>> {
  const result = new Map<string, { profile: MemoryOverviewStats['layers']['profile']; shortTerm: MemoryOverviewStats['layers']['shortTerm'] }>()
  let profile: MemoryOverviewStats['layers']['profile'] = null
  try {
    const snapshot = runtime.getProfileSnapshot?.()
    if (snapshot) {
      const characters = (Object.keys(PROFILE_FIELDS) as Array<keyof typeof PROFILE_FIELDS>)
        .reduce((sum, field) => sum + profileLength(snapshot.profile[field] ?? ''), 0)
      const updatedAt = runtime.getProfileChanges?.()
        .map((change) => Date.parse(change.updatedAt))
        .filter((value) => Number.isFinite(value))
        .reduce((latest, value) => Math.max(latest, value), Number.NEGATIVE_INFINITY)
      profile = { characters, updatedAt: updatedAt !== undefined && Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : null }
    }
  } catch {
    profile = null
  }
  await Promise.all(entries.map(async ({ namespace }) => {
    let shortTerm: MemoryOverviewStats['layers']['shortTerm'] = null
    try {
      const notes = runtime.dailyNotes
      if (notes) {
        const usage = await notes.usage(namespace)
        shortTerm = { enabled: runtime.dailyNotesEnabled !== false, ...usage }
      }
    } catch {
      shortTerm = null
    }
    result.set(namespace, { profile, shortTerm })
  }))
  return result
}

async function overview(runtime: StrataGateRuntime, cachedEntries?: readonly AdminReadEntry[]): Promise<unknown> {
  let firstLoadError: unknown
  const loaded = cachedEntries ?? await Promise.all((await runtime.adminNamespaces()).map(async (namespace) => {
    try {
      return { namespace, revision: 0, snapshot: await runtime.adminSnapshot(namespace) }
    } catch (error) {
      firstLoadError ??= error
      return { namespace, revision: 0, snapshot: null }
    }
  }))
  const entries = loaded.flatMap((entry): AdminReadEntry[] => entry.snapshot ? [entry as AdminReadEntry] : [])
  if (!entries.length && firstLoadError !== undefined) throw firstLoadError
  const memoryOverviewByNamespace = await memoryOverviewRows(runtime, entries)
  const rows = []
  let firstRowError: unknown
  for (const { namespace, snapshot } of entries) {
    if (!snapshot) continue
    try {
    const recovered = recoverSnapshotView(snapshot)
    const blockDetails = (blockIds: string[]) => [...new Set(blockIds)].flatMap((blockId) => {
      const displayBlocks = recovered.blocks.filter(({ source, threadId }) => source.id === blockId && threadId !== LEGACY_THREAD_ID)
      if (displayBlocks.length > 0) {
        return displayBlocks.map((block) => ({
          id: block.id,
          sourceId: block.source.id,
          sequence: block.source.sequence,
          title: block.source.l0Title ?? null,
          threadId: block.threadId,
          turnRange: block.turnRange,
          shouldExtract: block.source.shouldExtract ?? null,
          rawAvailable: block.messages.some(({ content }) => Boolean(content.trim())),
        }))
      }
      const block = snapshot.blocks.find(({ id }) => id === blockId)
      return block ? [{
        id: block.id,
        sourceId: block.id,
        sequence: block.sequence,
        title: block.l0Title ?? null,
        threadId: block.threadId ?? null,
        turnRange: [block.startTurn, block.endTurn] as [number, number],
        shouldExtract: block.shouldExtract ?? null,
        rawAvailable: block.l5Raw.some(({ content }) => Boolean(content.trim())),
      }] : []
    })
    const describeBlockJob = (kind: 'block-summary' | 'event-extraction', job: {
      blockId: string
      status: string
      attempts: number
      nextRetryAt: string | null
      lastError: string | null
      updatedAt: string
    }) => {
      const state = derivationJobState(job, kind === 'block-summary'
        ? job.status === 'succeeded' || job.status === 'skipped'
        : job.status === 'succeeded' || job.status === 'skipped')
      const details = blockDetails([job.blockId])
      return {
        id: job.blockId,
        kind,
        state,
        status: job.status,
        attempts: job.attempts,
        nextRetryAt: job.nextRetryAt,
        lastError: job.lastError?.slice(0, 500) ?? null,
        lastErrorFull: job.lastError,
        updatedAt: job.updatedAt,
        threadId: details[0]?.threadId ?? null,
        blockIds: [job.blockId],
        threadIds: [...new Set(details.flatMap(({ threadId }) => threadId ?? []))],
        blockDetails: details,
        sequence: details[0]?.sequence ?? null,
        turnRange: details[0]?.turnRange ?? null,
      }
    }
    const describeGraphJob = (job: (typeof snapshot.graphProjectionJobs)[number]) => {
      const state = derivationJobState(job, job.status === 'completed')
      const blockIds = [...new Set(job.sourceEventIds.flatMap((eventId) =>
        snapshot.events.find(({ id }) => id === eventId)?.sourceBlockId ?? []))]
      const details = blockDetails(blockIds)
      return {
        id: job.id,
        kind: 'graph-projection' as const,
        state,
        status: job.status,
        attempts: job.attempts,
        nextRetryAt: job.nextRetryAt,
        lastError: job.lastError?.slice(0, 500) ?? null,
        lastErrorFull: job.lastError,
        updatedAt: job.updatedAt,
        blockIds,
        threadIds: [...new Set(details.flatMap(({ threadId }) => threadId ?? []))],
        blockDetails: details,
        sequences: details.map(({ sequence }) => sequence),
        sourceEventIds: job.sourceEventIds,
      }
    }
    const topicEvents = [...snapshot.events, ...((runtime.adminAgentMemoryRetrievalWeight?.() ?? 1) > 0 ? snapshot.agentEvents : [])]
      .filter((event) => event.status === 'active' || event.status === 'superseded')
    const topicDirectory = new MemoryTopicDirectory(); topicDirectory.restore(snapshot.memoryTopicState)
    const topicState = topicDirectory.snapshot(topicEvents)
    const topicVersions = new Map(topicEvents.map((event) => [event.id, memoryTopicEventFingerprint(event)]))
    const activeTopicVersions = new Map(topicEvents.filter(event => event.status === 'active').map((event) => [event.id, memoryTopicEventFingerprint(event)]))
    const stale = new Set(staleFailedJobs(snapshot, false).map(job => `${job.kind}\0${job.id}`))
    const topicJobs = topicState.jobs.filter((job) => !(job.status === 'failed' && (job.dismissedAt || !memoryTopicUnfinishedJobEventIds(job, topicState, activeTopicVersions).length)) && !job.superseded
      && (job.status === 'completed' || memoryTopicUnfinishedJobEventIds(job, topicState, topicVersions).length > 0))
    const describeTopicJob = (job: (typeof topicJobs)[number]) => {
      const diagnostics = safeTopicDiagnostics(job.diagnostics)
      const lastError = job.lastError && !['timeout', 'source-changed', 'invalid-output', 'worker-failed'].includes(job.lastError)
        && diagnostics?.category === 'worker-failed' ? redact(job.lastError).slice(0, 500)
        : diagnostics ? `${diagnostics.category}: ${diagnostics.reason}` : job.lastError ?? 'worker-failed'
      return { id: job.id, kind: 'topic-projection' as const,
        state: derivationJobState(job, job.status === 'completed'), status: job.status,
        attempts: job.attempts, nextRetryAt: job.nextRetryAt, updatedAt: job.updatedAt,
        lastError, lastErrorFull: lastError, diagnostics, eventCount: job.status === 'completed' ? job.sourceEventIds.length
          : memoryTopicUnfinishedJobEventIds(job, topicState, topicVersions).length,
        blockIds: [], threadIds: [], blockDetails: [] }
    }
    const topicStatus = summarizeDerivationJobs(topicJobs, (job) => job.status === 'completed')
    const summaryJobs = snapshot.summaryJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(`block-summary\0${job.blockId}`))))
    const extractionJobs = snapshot.extractionJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(`event-extraction\0${job.blockId}`))))
    const summaryStatus = summarizeDerivationJobs(summaryJobs, (job) => job.status === 'succeeded' || job.status === 'skipped')
    const extractionStatus = summarizeDerivationJobs(extractionJobs, (job) => job.status === 'succeeded' || job.status === 'skipped')
    const policy = runtime.adminGraphSettings?.()
    const graphWork = liveGraphProjection(snapshot, policy ? policy.enabled && !policy.paused : true)
    const graphStatus = graphWork.status
    const failedJobs = summaryStatus.terminalFailed + extractionStatus.terminalFailed + graphStatus.terminalFailed + topicStatus.terminalFailed
    const processingJobs = summaryStatus.processing + extractionStatus.processing + graphStatus.processing + topicStatus.processing
    const failedJobDetails = [
      ...topicJobs.filter((job) => derivationJobState(job, job.status === 'completed') === 'terminal-failed').map(describeTopicJob),
      ...summaryJobs
        .filter((job) => derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'terminal-failed')
        .map((job) => describeBlockJob('block-summary', job)),
      ...extractionJobs
        .filter((job) => derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'terminal-failed')
        .map((job) => describeBlockJob('event-extraction', job)),
      ...graphWork.jobs
        .filter((job) => derivationJobState(job, job.status === 'completed') === 'terminal-failed')
        .map(describeGraphJob),
    ]
    const processingJobDetails = [
      ...topicJobs.filter((job) => ['processing', 'retryable'].includes(derivationJobState(job, job.status === 'completed'))).map(describeTopicJob),
      ...snapshot.summaryJobs
        .filter((job) => derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'processing'
          || derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'retryable')
        .map((job) => describeBlockJob('block-summary', job)),
      ...snapshot.extractionJobs
        .filter((job) => derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'processing'
          || derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'retryable')
        .map((job) => describeBlockJob('event-extraction', job)),
      ...graphWork.jobs
        .filter(graphProjectionIsProcessing)
        .map(describeGraphJob),
    ]
    const timestamps = [
      ...snapshot.blocks.map(({ createdAt }) => createdAt),
      ...snapshot.events.map(({ updatedAt }) => updatedAt),
      ...snapshot.elements.map(({ updatedAt }) => updatedAt),
      ...snapshot.graphNodes.map(({ updatedAt }) => updatedAt),
      ...snapshot.usageReceipts.map(({ createdAt }) => createdAt),
    ].sort()
    // Optional directory metadata must not turn a region read failure into a
    // failure of the complete overview. The directory reader reports its own
    // failure; diagnostics must keep recovery disabled until a revision exists.
    let topicDirectoryRevision: string | null = null
    let topicDirectoryReadError = false
    let directoryLayer: MemoryOverviewStats['layers']['directory'] | null = null
    try {
      const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1)
      topicDirectoryRevision = projection.data.revision
      directoryLayer = {
        chapters: projection.chapters.length,
        updatedAt: latestIso(projection.chapters.map((chapter) => chapter.updatedAt)),
      }
    } catch {
      topicDirectoryReadError = true
    }
    const usage = memoryOverviewByNamespace.get(namespace)
    const skippedSummaryIds = new Set(snapshot.summaryJobs.filter((job) => job.status === 'skipped').map((job) => job.blockId))
    const compressedBlockCount = snapshot.blocks.filter((block) => !skippedSummaryIds.has(block.id)).length
    rows.push({
      namespace,
      duplicateRepair: runtime.adminDuplicateRepairStatus?.(namespace) ?? null,
      workspaceName: runtime.adminWorkspaceName(namespace) ?? '当前工作区',
      schemaVersion: 'schemaVersion' in snapshot ? snapshot.schemaVersion : snapshot.storedSchemaVersion,
      currentTurn: snapshot.currentTurn,
      blockTurnSize: snapshot.blockTurnSize,
      blockDecayLambda: snapshot.blockDecayLambda,
      eventDecayLambda: snapshot.eventDecayLambda ?? DEFAULT_EVENT_DECAY_LAMBDA,
      agentMemoryEnabled: runtime.adminAgentMemoryEnabled?.() ?? runtime.agentMemoryEnabled !== false,
      agentMemoryRetrievalWeight: runtime.adminAgentMemoryRetrievalWeight?.() ?? 1,
      blocks: compressedBlockCount,
      openTailMessages: snapshot.openTail.length,
      events: snapshot.events.length,
      activeEvents: snapshot.events.filter(({ status }) => status === 'active').length,
      elements: snapshot.elements.length,
      graphNodes: snapshot.graphNodes.length,
      graphEdges: snapshot.graphEdges.length,
      taskStatus: {
        blockSummary: summaryStatus,
        eventExtraction: extractionStatus,
        graphProjection: graphStatus,
        topicProjection: topicStatus,
      },
      topicDirectoryRevision,
      topicDirectoryReadError,
      graphMigration: graphWork.migration,
      // Only a live source Block in this namespace establishes a retrieval gap.
      longTermExtractionGap: snapshot.extractionJobs.some((job) =>
        derivationJobState(job, job.status === 'succeeded' || job.status === 'skipped') === 'terminal-failed'
        && snapshot.blocks.some((block) => block.id === job.blockId && block.shouldExtract === true)),
      usageReceipts: snapshot.usageReceipts.length,
      memoryUseCount: snapshot.usageReceipts.filter((receipt) =>
        receipt.eventIds.length > 0 || receipt.elementIds.length > 0).length,
      memoryOverview: usage
        ? memoryOverview(snapshot, {
          profile: usage.profile,
          session: { enabled: runtime.sessionMemoryEnabled !== false },
          shortTerm: usage.shortTerm,
          ...(directoryLayer ? { directory: directoryLayer } : {}),
        }, { agentMemoryWeight: runtime.adminAgentMemoryRetrievalWeight?.() ?? 1 })
        : null,
      failedJobs,
      processingJobs,
      failedJobDetails,
      processingJobDetails,
      successfulModelResponses: snapshot.successfulModelResponses ?? [],
      lastActivityAt: timestamps.at(-1) ?? null,
    })
    } catch (error) {
      firstRowError ??= error
      // Isolate one broken workspace row so healthy workspaces still render in overview.
    }
  }
  if (!rows.length && entries.length > 0 && firstRowError !== undefined) throw firstRowError
  return {
    readonly: true,
    settingsWritable: true,
    sessionMemoryEnabled: runtime.sessionMemoryEnabled !== false,
    dailyNotesScope: runtime.dailyNotesScope ?? 'global',
    defaultSearchScope: runtime.defaultSearchScope ?? 'all',
    agentMemoryEnabled: runtime.adminAgentMemoryEnabled?.() ?? runtime.agentMemoryEnabled !== false,
    graphSettings: runtime.adminGraphSettings?.() ?? { enabled: false, paused: false, legacy: false, noticeSeen: true, everEnabled: false },
    // Semantic-recall settings are read back through the same PATCH endpoint
    // that writes them, so the panel never has to guess the effective values.
    vectorSettings: runtime.adminVectorSettings?.() ?? { embeddingUrl: '', embeddingKey: '', embeddingKeyConfigured: false, embeddingModel: '', vectorWeight: 1, embeddingMinScore: 0.3, embeddingReady: false, rerankUrl: '', rerankKey: '', rerankKeyConfigured: false, rerankModel: '', rerankReady: false },
    dataDirectory: runtime.adminDataDirectory?.() ?? null,
    pluginVersion: STRATAGATE_DSH_VERSION,
    harnessVersion: installedPackageVersion(['@deepseek-ai/dsh', '@deepseek-ai/dsh-session']),
    namespaces: rows,
  }
}

async function jsonBody(req: WebRequest, label: string, limit = 16 * 1024): Promise<Record<string, unknown>> {
  let suppliedBody = req.body
  if (suppliedBody === undefined && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += value.length
      if (size > limit) throw new AdminHttpError(413, `${label} exceeds ${limit} bytes`)
      chunks.push(value)
    }
    suppliedBody = Buffer.concat(chunks).toString('utf8')
  }
  let body: unknown = suppliedBody
  if (typeof body === 'string') {
    if (!body.trim()) return {}
    try { body = JSON.parse(body) } catch { throw new AdminHttpError(400, `${label} must be valid JSON`) }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AdminHttpError(400, `${label} must be a JSON object`)
  }
  return body as Record<string, unknown>
}

async function updateSettings(runtime: StrataGateRuntime, url: URL, req: WebRequest): Promise<unknown> {
  const rawTurnSize = url.searchParams.get('blockTurnSize')?.trim()
  const rawLambda = url.searchParams.get('blockDecayLambda')?.trim()
  const rawEventLambda = url.searchParams.get('eventDecayLambda')?.trim()
  const rawAgentEnabled = url.searchParams.get('agentMemoryEnabled')?.trim()
  const rawAgentWeight = url.searchParams.get('agentMemoryRetrievalWeight')?.trim()
  const vectorParams = ['embeddingUrl', 'embeddingKey', 'embeddingModel', 'vectorWeight', 'embeddingMinScore',
    'rerankUrl', 'rerankKey', 'rerankModel'] as const
  const queryVectorParams = vectorParams.filter((name) => url.searchParams.has(name))
  if (queryVectorParams.length > 0) {
    throw new AdminHttpError(400, 'Embedding settings must be sent in a JSON body; credentials in the URL are not accepted')
  }
  const hasBody = req.body !== undefined || typeof req[Symbol.asyncIterator] === 'function'
  const body = hasBody ? await jsonBody(req, 'Embedding settings') : {}
  const suppliedVectorParams = vectorParams.filter((name) => Object.hasOwn(body, name))
  const suppliedProfileLimit = Object.hasOwn(body, 'profileMaxLength')
  const suppliedBodyAgentEnabled = Object.hasOwn(body, 'agentMemoryEnabled')
  if (rawTurnSize === undefined && rawLambda === undefined && rawEventLambda === undefined && rawAgentEnabled === undefined && !suppliedBodyAgentEnabled && rawAgentWeight === undefined && suppliedVectorParams.length === 0 && !suppliedProfileLimit) {
    throw new AdminHttpError(400, 'blockTurnSize, blockDecayLambda, eventDecayLambda, agentMemoryEnabled, agentMemoryRetrievalWeight, profileMaxLength, or an embedding setting is required')
  }
  let turnSize: number | undefined
  let lambda: number | undefined
  let eventLambda: number | undefined
  let agentEnabled: boolean | undefined
  let agentWeight: number | undefined
  if (rawTurnSize !== undefined) {
    const value = Number(rawTurnSize)
    if (!rawTurnSize || !Number.isSafeInteger(value) || value < 1) {
      throw new AdminHttpError(400, 'blockTurnSize must be a positive integer')
    }
    turnSize = value
  }
  if (rawLambda !== undefined) {
    const value = Number(rawLambda)
    if (!rawLambda || !Number.isFinite(value) || value < 0) {
      throw new AdminHttpError(400, 'blockDecayLambda must be a non-negative finite number')
    }
    lambda = value
  }
  if (rawEventLambda !== undefined) {
    const value = Number(rawEventLambda)
    if (!rawEventLambda || !Number.isFinite(value) || value < 0) {
      throw new AdminHttpError(400, 'eventDecayLambda must be a non-negative finite number')
    }
    eventLambda = value
  }
  if (rawAgentEnabled !== undefined) {
    if (rawAgentEnabled === 'true' || rawAgentEnabled === '1') agentEnabled = true
    else if (rawAgentEnabled === 'false' || rawAgentEnabled === '0') agentEnabled = false
    else throw new AdminHttpError(400, 'agentMemoryEnabled must be a boolean')
  } else if (suppliedBodyAgentEnabled) {
    if (typeof body.agentMemoryEnabled !== 'boolean') {
      throw new AdminHttpError(400, 'agentMemoryEnabled must be a boolean')
    }
    agentEnabled = body.agentMemoryEnabled
  }
  if (rawAgentWeight !== undefined) {
    const value = Number(rawAgentWeight)
    if (rawAgentWeight === '' || !Number.isFinite(value) || value < 0 || value > 5) {
      throw new AdminHttpError(400, 'agentMemoryRetrievalWeight must be a finite number between 0 and 5')
    }
    agentWeight = value
  }
  const result: { blockTurnSize?: number; blockDecayLambda?: number; eventDecayLambda?: number; agentMemoryEnabled?: boolean; agentMemoryRetrievalWeight?: number; profileMaxLength?: number; vectorSettings?: Record<string, unknown> } = {}
  if (turnSize !== undefined) result.blockTurnSize = await runtime.adminSetBlockTurnSize(turnSize)
  if (lambda !== undefined) result.blockDecayLambda = await runtime.adminSetBlockDecayLambda(lambda)
  if (eventLambda !== undefined) result.eventDecayLambda = await runtime.adminSetEventDecayLambda(eventLambda)
  if (agentEnabled !== undefined) result.agentMemoryEnabled = runtime.adminSetAgentMemoryEnabled(agentEnabled)
  if (agentWeight !== undefined) result.agentMemoryRetrievalWeight = runtime.adminSetAgentMemoryRetrievalWeight(agentWeight)
  if (suppliedProfileLimit) {
    const value = body.profileMaxLength
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new AdminHttpError(400, 'profileMaxLength must be an integer')
    try {
      result.profileMaxLength = runtime.adminSetProfileTotalMaxLength(value)
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
      throw error
    }
  }
  if (suppliedVectorParams.length > 0) {
    const paramText = (name: string): string => {
      const value = body[name]
      if (typeof value !== 'string') throw new AdminHttpError(400, `${name} must be a string`)
      return value.trim()
    }
    const paramNumber = (name: string): number => {
      const value = body[name]
      if (typeof value !== 'number' && typeof value !== 'string') throw new AdminHttpError(400, `${name} must be a number`)
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) throw new AdminHttpError(400, `${name} must be a finite number`)
      return parsed
    }
    try {
      result.vectorSettings = runtime.adminSetVectorSettings({
        ...(suppliedVectorParams.includes('embeddingUrl') ? { embeddingUrl: paramText('embeddingUrl') } : {}),
        ...(suppliedVectorParams.includes('embeddingKey') ? { embeddingKey: paramText('embeddingKey') } : {}),
        ...(suppliedVectorParams.includes('embeddingModel') ? { embeddingModel: paramText('embeddingModel') } : {}),
        ...(suppliedVectorParams.includes('vectorWeight') ? { vectorWeight: paramNumber('vectorWeight') } : {}),
        ...(suppliedVectorParams.includes('embeddingMinScore') ? { embeddingMinScore: paramNumber('embeddingMinScore') } : {}),
        ...(suppliedVectorParams.includes('rerankUrl') ? { rerankUrl: paramText('rerankUrl') } : {}),
        ...(suppliedVectorParams.includes('rerankKey') ? { rerankKey: paramText('rerankKey') } : {}),
        ...(suppliedVectorParams.includes('rerankModel') ? { rerankModel: paramText('rerankModel') } : {}),
      })
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
      throw error
    }
  }
  return result
}

async function persistentProfile(runtime: StrataGateRuntime, req: WebRequest): Promise<unknown> {
  if (req.method === 'GET') {
    const snapshot = runtime.getProfileSnapshot()
    return { ...snapshot.profile, _revisions: snapshot.revisions, _limits: { totalMaxLength: runtime.getProfileTotalMaxLength?.() ?? undefined } }
  }
  if (req.method !== 'PATCH') throw new AdminHttpError(405, 'Persistent Profile requires GET or PATCH')
  let suppliedBody = req.body
  if (suppliedBody === undefined && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += value.length
      if (size > 16 * 1024) throw new AdminHttpError(413, 'Profile update exceeds 16 KB')
      chunks.push(value)
    }
    suppliedBody = Buffer.concat(chunks).toString('utf8')
  }
  let body: unknown = suppliedBody
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { throw new AdminHttpError(400, 'Profile update must be valid JSON') }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AdminHttpError(400, 'Profile update must be an object')
  const input = body as Record<string, unknown>
  if (Object.keys(input).length !== 4 || !Object.hasOwn(input, 'field') || !Object.hasOwn(input, 'value') || !Object.hasOwn(input, 'expectedValue') || !Object.hasOwn(input, 'expectedRevision')
    || typeof input.field !== 'string' || typeof input.value !== 'string' || typeof input.expectedValue !== 'string'
    || !Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0) {
    throw new AdminHttpError(400, 'Profile update requires field, value, expectedValue strings and expectedRevision number')
  }
  try {
    const result = runtime.updatePersistentProfile(input.field, input.value, 'settings', null, input.expectedValue, input.expectedRevision as number)
    if (result.conflict) throw new AdminHttpError(409, '该项刚刚在其他位置更新')
    const snapshot = runtime.getProfileSnapshot()
    return { ...result, snapshot: { ...snapshot.profile, _revisions: snapshot.revisions, _limits: { totalMaxLength: runtime.getProfileTotalMaxLength?.() ?? undefined } } }
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new AdminHttpError(400, error.message)
    throw error
  }
}

async function feedback(runtime: StrataGateRuntime, req: WebRequest, url: URL): Promise<unknown> {
  if (req.method === 'GET') {
    const namespace = url.searchParams.get('namespace')?.trim() ?? ''
    if (!namespace) throw new AdminHttpError(400, 'namespace is required')
    const result = runtime.adminFeedbackDraft(namespace)
    return { ...result, diagnostics: result.draft?.diagnostics ?? await runtime.diagnosticReport?.(namespace) }
  }
  if (req.method !== 'PUT') throw new AdminHttpError(405, 'StrataGate feedback requires GET or PUT')
  let suppliedBody = req.body
  if (suppliedBody === undefined && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += value.length
      if (size > 128 * 1024) throw new AdminHttpError(413, 'feedback draft cannot exceed 128 KB')
      chunks.push(value)
    }
    suppliedBody = Buffer.concat(chunks).toString('utf8')
  }
  let body: Record<string, unknown>
  if (typeof suppliedBody === 'string') {
    try { body = JSON.parse(suppliedBody) as Record<string, unknown> } catch { throw new AdminHttpError(400, 'feedback draft must be valid JSON') }
  } else if (suppliedBody && typeof suppliedBody === 'object' && !Array.isArray(suppliedBody)) {
    body = suppliedBody as Record<string, unknown>
  } else {
    throw new AdminHttpError(400, 'feedback request requires a JSON body')
  }
  const namespace = typeof body.namespace === 'string' ? body.namespace.trim() : ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const draft: FeedbackDraftInput = {}
  if (typeof body.title === 'string') draft.title = body.title
  if (typeof body.description === 'string') draft.description = body.description
  if (Array.isArray(body.reproduction)) draft.reproduction = body.reproduction.filter((value): value is string => typeof value === 'string')
  if (typeof body.expected === 'string') draft.expected = body.expected
  if (typeof body.actual === 'string') draft.actual = body.actual
  if (typeof body.errorContext === 'string') draft.errorContext = body.errorContext
  if (typeof body.bodyMarkdown === 'string') draft.bodyMarkdown = body.bodyMarkdown
  return runtime.adminSaveFeedbackDraft(namespace, draft)
}

async function importExternalMemory(runtime: StrataGateRuntime, req: WebRequest): Promise<unknown> {
  let suppliedBody = req.body
  if (suppliedBody === undefined && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += value.length
      if (size > 4 * 1024 * 1024) throw new AdminHttpError(413, '导入数据不能超过 4 MB')
      chunks.push(value)
    }
    suppliedBody = Buffer.concat(chunks).toString('utf8')
  }
  let body: Record<string, unknown>
  if (typeof suppliedBody === 'string') {
    try { body = JSON.parse(suppliedBody) as Record<string, unknown> } catch { throw new AdminHttpError(400, '导入数据必须是合法 JSON') }
  } else if (suppliedBody && typeof suppliedBody === 'object' && !Array.isArray(suppliedBody)) {
    body = suppliedBody as Record<string, unknown>
  } else {
    throw new AdminHttpError(400, '导入请求缺少 JSON body')
  }
  const namespace = typeof body.namespace === 'string' ? body.namespace.trim() : ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const operation = typeof body.operation === 'string' ? body.operation : 'preview'
  if (operation === 'preview') {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) throw new AdminHttpError(400, 'text is required')
    return runtime.adminPreviewExternalMemory(namespace, text)
  }
  if (operation === 'status') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : undefined
    return runtime.adminExternalMemoryStatus(namespace, jobId)
  }
  if (operation === 'retry') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    return runtime.adminRetryExternalMemory(namespace, jobId)
  }
  if (operation === 'abandon') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    return runtime.adminAbandonExternalMemory(namespace, jobId)
  }
  if (operation === 'commit') {
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
    if (!jobId) throw new AdminHttpError(400, 'jobId is required')
    const allowed = new Set<ExternalMemoryAction>(['ADD', 'MERGE', 'SUPERSEDE', 'CONFLICT', 'IGNORE'])
    const choices = Array.isArray(body.choices) ? body.choices.flatMap((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return []
      const item = value as Record<string, unknown>
      const index = item.index
      const action = typeof item.action === 'string' ? item.action.toUpperCase() as ExternalMemoryAction : 'IGNORE'
      return Number.isSafeInteger(index) && allowed.has(action) ? [{ index: index as number, action }] : []
    }) : []
    return runtime.adminCommitExternalMemory(namespace, jobId, choices)
  }
  if (operation === 'undo') {
    const sourceBlockId = typeof body.sourceBlockId === 'string' ? body.sourceBlockId.trim() : ''
    if (!sourceBlockId) throw new AdminHttpError(400, 'sourceBlockId is required')
    return runtime.adminUndoExternalMemory(namespace, sourceBlockId)
  }
  throw new AdminHttpError(400, 'operation must be preview, status, retry, abandon, commit, or undo')
}

function externalMemoryPrompt(): unknown {
  return { prompt: EXTERNAL_MEMORY_EXPORT_PROMPT_ZH_CN, schemaVersion: 'stratagate.external-memory.v2' }
}

function receiptThreadId(id: string): string | null {
  const match = /^dsh:(.+):turn:\d+$/.exec(id)
  return match?.[1]?.trim() || null
}

function receiptTurnNumber(id: string): number | null {
  const match = /^dsh:(.+):turn:(\d+)$/.exec(id)
  if (!match) return null
  const turn = Number(match[2])
  return Number.isSafeInteger(turn) ? turn : null
}

function receiptTurnKey(threadId: string, createdAt: string): string {
  return `${threadId}\u0000${timestampKey(createdAt)}`
}

function timestampKey(value: string): string {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? String(parsed) : value
}

function recoverSnapshotView(snapshot: AdminReadModel): RecoveredSnapshotView {
  const failedSummaries = new Set(snapshot.summaryJobs.filter(job => derivationJobState(job, job.status === 'succeeded') === 'terminal-failed').map(job => job.blockId))
  const receiptThreads = new Map<string, string>()
  const receiptActivity = new Map<string, string>()
  const receiptTurns = new Map<string, number>()
  const receiptCandidates = new Map<string, Set<string>>()
  for (const receipt of snapshot.ingestionReceipts) {
    const threadId = receiptThreadId(receipt.id)
    if (!threadId) continue
    receiptThreads.set(receipt.id, threadId)
    const turn = receiptTurnNumber(receipt.id)
    if (turn !== null) receiptTurns.set(receiptTurnKey(threadId, receipt.createdAt), turn)
    const currentActivity = receiptActivity.get(threadId)
    if (!currentActivity || receipt.createdAt > currentActivity) receiptActivity.set(threadId, receipt.createdAt)
    const key = timestampKey(receipt.createdAt)
    const candidates = receiptCandidates.get(key) ?? new Set<string>()
    candidates.add(threadId)
    receiptCandidates.set(key, candidates)
  }
  const exactThreadAt = new Map([...receiptCandidates]
    .filter(([, ids]) => ids.size === 1)
    .map(([createdAt, ids]) => [createdAt, [...ids][0]!] as const))

  const recoverMessages = (messages: readonly RawMessage[]): Array<{ message: RawMessage; threadId: string }> => {
    let precedingThreadId: string | null = null
    return messages.map((message) => {
      const explicit = message.threadId?.trim()
      const exact = exactThreadAt.get(timestampKey(message.createdAt))
      const recovered = explicit || exact || (message.role === 'assistant' ? precedingThreadId : null)
      const threadId = recovered || LEGACY_THREAD_ID
      if (message.role === 'user' || explicit || exact) precedingThreadId = threadId
      return { message, threadId }
    })
  }

  const blocks: DisplayBlock[] = []
  for (const source of snapshot.blocks) {
    const recovered = recoverMessages(source.l5Raw)
    const groups = new Map<string, RawMessage[]>()
    for (const item of recovered) {
      const messages = groups.get(item.threadId) ?? []
      messages.push(item.message)
      groups.set(item.threadId, messages)
    }
    // A terminal summary still needs its own Block notice when no raw source
    // can be read. Use only the recorded thread, or the existing legacy scope.
    if (groups.size === 0 && failedSummaries.has(source.id)) {
      groups.set(source.threadId?.trim() || LEGACY_THREAD_ID, [])
    }
    const entries = [...groups]
    for (const [threadId, messages] of entries) {
      const virtual = !source.threadId && (entries.length > 1 || threadId !== LEGACY_THREAD_ID)
      blocks.push({
        id: entries.length > 1 ? `virtual:${source.id}:${encodeURIComponent(threadId)}` : source.id,
        source,
        threadId,
        messages,
        virtual,
        turnRange: [0, 0],
      })
    }
  }

  const turnCounters = new Map<string, number>()
  for (const block of blocks) {
    if (block.source.threadId) {
      const turnMessages = block.messages.filter(({ role }) => role === 'user')
      const dshTurns = turnMessages
        .map((message) => receiptTurns.get(receiptTurnKey(block.threadId, message.createdAt)))
      block.turnRange = dshTurns.length > 0 && dshTurns.every((turn): turn is number => turn !== undefined)
        ? [Math.min(...dshTurns), Math.max(...dshTurns)]
        : [block.source.startTurn, block.source.endTurn]
      turnCounters.set(block.threadId, Math.max(turnCounters.get(block.threadId) ?? 0, block.turnRange[1]))
      continue
    }
    const turns = Math.max(1, block.messages.filter(({ role }) => role === 'user').length)
    const start = (turnCounters.get(block.threadId) ?? 0) + 1
    block.turnRange = [start, start + turns - 1]
    turnCounters.set(block.threadId, start + turns - 1)
  }

  return {
    blocks,
    openMessages: recoverMessages(snapshot.openTail),
    receiptThreads,
    receiptActivity,
    receiptTurns,
  }
}

function virtualBlockLayers(block: DisplayBlock): DisplayLayer[] {
  if (!block.virtual || block.messages.length === block.source.l5Raw.length) return blockLayers(block.source)
  const deterministic = deterministicBlockLayers(block.messages)
  const natural = block.messages.filter(({ role }) => role === 'user' || role === 'assistant')
  const firstUser = natural.find(({ role, content }) => role === 'user' && content.trim())
  const title = firstUser?.content.replace(/\s+/g, ' ').trim().slice(0, 80) || '旧会话片段'
  const summary = natural.map(({ content }) => content.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 500)
  const keypoints = natural.filter(({ role }) => role === 'user').map(({ content }) => content.replace(/\s+/g, ' ').trim().slice(0, 160))
  return withLayerMetrics([
    { level: 0, content: title },
    { level: 1, content: summary || title },
    { level: 2, content: keypoints.map((point) => `• ${point}`).join('\n') || summary || title },
    { level: 3, content: deterministic.l3Condensed },
    { level: 4, content: deterministic.l4Readable },
    { level: 5, content: formatRawTranscript(block.messages) },
  ])
}

function conversationRows(snapshot: AdminReadModel, view = recoverSnapshotView(snapshot)): Array<{ id: string; label: string; blocks: number; lastActivityAt: string | null }> {
  const skippedSummaryIds = new Set(snapshot.summaryJobs.filter((job) => job.status === 'skipped').map((job) => job.blockId))
  const blocksByThread = associationIndex(view.blocks, block => [block.threadId])
  const openByThread = associationIndex(view.openMessages, message => [message.threadId])
  const ids = new Set([
    ...view.blocks.map((block) => block.threadId),
    ...view.openMessages.map(({ threadId }) => threadId),
    ...view.receiptThreads.values(),
  ])
  return [...ids].map((id) => {
    const blocks = blocksByThread.get(id) ?? []
    const visibleBlocks = blocks.filter((block) => !skippedSummaryIds.has(block.source.id))
    const messages = [
      ...blocks.flatMap((block) => block.messages),
      ...(openByThread.get(id) ?? []).map(({ message }) => message),
    ]
    const firstUser = messages.find(({ role, content }) => role === 'user' && content.trim())
    const title = firstUser?.content.replace(/\s+/g, ' ').trim().slice(0, 28)
    const timestamps = [
      ...blocks.map(({ source }) => source.createdAt),
      ...messages.map(({ createdAt }) => createdAt),
      ...(view.receiptActivity.get(id) ? [view.receiptActivity.get(id)!] : []),
    ].sort()
    return {
      id,
      label: id === LEGACY_THREAD_ID ? '历史对话' : title || `对话 ${id.slice(0, 8)}`,
      blocks: visibleBlocks.length,
      lastActivityAt: timestamps.at(-1) ?? null,
    }
  }).sort((left, right) => String(right.lastActivityAt).localeCompare(String(left.lastActivityAt)))
}

async function memories(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const kind = url.searchParams.get('kind') ?? 'events'
  const query = url.searchParams.get('q')?.trim() ?? ''
  const offset = numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = numeric(url.searchParams.get('limit'), 100, 1, 200)
  const blockPage = kind === 'blocks' && !query && runtime.adminReadBlockPage
    ? await runtime.adminReadBlockPage(namespace, { threadId: url.searchParams.get('threadId')?.trim() ?? '', offset, limit },
      model => conversationRows(model)[0]?.id ?? null)
    : null
  const eventModel = kind === 'events' && runtime.adminReadEventModel ? await runtime.adminReadEventModel(namespace) : null
  const snapshot = blockPage?.model ?? eventModel ?? await requiredSnapshot(runtime, namespace)
  let values: unknown[]
  if (kind === 'events') {
    const timeline = url.searchParams.get('timeline') === 'true'
    const timeFilter = url.searchParams.get('time')?.trim() ?? ''
    const participant = url.searchParams.get('participant')?.trim() ?? ''
    const eventType = url.searchParams.get('eventType')?.trim() ?? ''
    const eventStatus = url.searchParams.get('eventStatus')?.trim() ?? ''
    const now = new Date()
    const weekAgo = now.getTime() - 7 * 86_400_000
    const occurrence = (event: EventCard): { value: string; known: boolean } => {
      const happened = event.temporal.happenedStart ?? event.temporal.happenedEnd
      return { value: happened ?? event.temporal.mentionedAt ?? event.createdAt, known: Boolean(happened) }
    }
    const nodesById = new Map(snapshot.graphNodes.map(node => [node.id, node]))
    const nodeOrder = new Map(snapshot.graphNodes.map((node, index) => [node, index]))
    const elementsByEvent = associationIndex(snapshot.elements, element => element.sourceEventIds)
    const includeAgentEvents = timeline && (runtime.adminAgentMemoryRetrievalWeight?.() ?? 1) > 0
    const candidates = [...snapshot.events, ...(includeAgentEvents ? snapshot.agentEvents : [])]
      .sort((left, right) => occurrence(right).value.localeCompare(occurrence(left).value))
      .filter((event) => !timeline || (event.status !== 'forgotten' && event.status !== 'archived'))
      .filter((event) => !eventType || event.temporal.eventType === eventType)
      .filter((event) => !eventStatus || event.temporal.status === eventStatus)
      .filter((event) => !participant || (event.temporal.participantNodeIds ?? []).includes(participant))
      .filter((event) => {
        if (!timeFilter) return true
        const info = occurrence(event)
        if (timeFilter === 'unknown') return !info.known
        const time = Date.parse(info.value)
        if (timeFilter === 'today') return Number.isFinite(time) && new Date(time).toDateString() === now.toDateString()
        if (timeFilter === 'week') return Number.isFinite(time) && time >= weekAgo
        return true
      })
    values = (query ? candidates : candidates.slice(offset, offset + limit)).map((event) => ({
        ...(eventSummary(event, snapshot) as object),
        relatedNodes: [...new Set(event.temporal.participantNodeIds ?? [])]
          .flatMap(id => nodesById.get(id) ?? []).sort((left, right) => nodeOrder.get(left)! - nodeOrder.get(right)!)
          .filter(({ name }) => Boolean(name.trim()))
          .map(({ id, name, type, aliases }) => ({ id, name, type, aliases })),
        relatedElements: (elementsByEvent.get(event.id) ?? [])
          .map(({ id, name }) => ({ id, name })),
      }))
    if (!query) return { namespace, kind, total: candidates.length, offset, limit, items: values }
  }
  else if (kind === 'graph') {
    const eventMap = new Map(snapshot.events.map((event) => [event.id, event]))
    return {
      namespace,
      kind,
      projectorVersion: KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
      nodes: snapshot.graphNodes.map((node) => ({
        ...node,
        supportingEvents: node.sourceEventIds.flatMap((id) => eventMap.get(id) ?? []).map((event) => eventSummary(event)),
      })),
      edges: snapshot.graphEdges,
      clusters: clusterKnowledgeGraph(snapshot.graphNodes, snapshot.graphEdges),
      migration: liveGraphProjection(snapshot).migration,
    }
  }
  else if (kind === 'elements') values = snapshot.elements.map(elementSummary)
  else if (kind === 'blocks') {
    const recovered = recoverSnapshotView(snapshot)
    const conversations = conversationRows(snapshot, recovered)
    const requestedThreadId = url.searchParams.get('threadId')?.trim() ?? ''
    const activeThreadId = blockPage?.threadId ?? (requestedThreadId || conversations[0]?.id || null)
    const skippedSummaryIds = new Set(snapshot.summaryJobs.filter((job) => job.status === 'skipped').map((job) => job.blockId))
    const scopedBlocks = activeThreadId
      ? recovered.blocks.filter((block) => block.threadId === activeThreadId && !skippedSummaryIds.has(block.source.id))
      : []
    const timeline = buildBlockTimeline(scopedBlocks.map((block) => ({
      id: block.id, threadId: block.threadId, sequence: block.source.sequence,
    })))
    const sourceTimeline = buildBlockTimeline(snapshot.blocks.filter((block) => !skippedSummaryIds.has(block.id)))
    const summaries = new Map(snapshot.summaryJobs.map(job => [job.blockId, job]))
    const extractions = new Map(snapshot.extractionJobs.map(job => [job.blockId, job]))
    const eventsByBlock = associationIndex(snapshot.events, event => event.sourceBlockId ? [event.sourceBlockId] : [])
    const projectionsByEvent = associationIndex(snapshot.graphProjectionJobs, job => job.sourceEventIds)
    const nodesByEvent = associationIndex(snapshot.graphNodes, node => node.sourceEventIds)
    const projectionOrder = new Map(snapshot.graphProjectionJobs.map((job, index) => [job, index]))
    const nodeOrder = new Map(snapshot.graphNodes.map((node, index) => [node, index]))
    const pageIds = blockPage ? new Set(blockPage.blockIds) : null
    const pageBlocks = query ? scopedBlocks : pageIds
      ? scopedBlocks.filter(block => pageIds.has(block.id)) : scopedBlocks.slice(offset, offset + limit)
    values = pageBlocks.map((block) => {
      const source = block.source
      const layers = virtualBlockLayers(block)
      const layerTokens = layers.map(({ level, tokens, percentOfL5 }) => ({ level, tokens, percentOfL5 }))
      const extraction = extractions.get(source.id)
      const summary = summaries.get(source.id)
      const blockMessageIds = new Set(block.messages.map(({ id }) => id))
      const relatedEvents = (eventsByBlock.get(source.id) ?? []).filter(event => !block.virtual || event.sourceMessageIds.some(id => blockMessageIds.has(id)))
      const eventIds = new Set(relatedEvents.map(({ id }) => id))
      const projections = indexedAssociations(projectionsByEvent, eventIds, projectionOrder)
      const relatedNodes = indexedAssociations(nodesByEvent, eventIds, nodeOrder)
        .map(({ id, name, type }) => ({ id, name, type }))
      const failedProjection = projections.find((job) => derivationJobState(job, job.status === 'completed') === 'terminal-failed')
      const pendingProjection = projections.some(graphProjectionIsProcessing)
      const needsExtraction = source.shouldExtract === true
      const summaryState = summary ? derivationJobState(summary, summary.status === 'succeeded') : null
      const extractionState = extraction ? derivationJobState(extraction, extraction.status === 'succeeded' || extraction.status === 'skipped') : null
      const status = summaryState === 'terminal-failed'
        ? 'failed'
        : summaryState === 'processing' || summaryState === 'retryable' || (!summary && source.processingStatus === 'pending')
          ? 'processing'
          : extractionState === 'terminal-failed' || failedProjection
            ? 'failed'
            : extractionState === 'processing' || extractionState === 'retryable' ? 'processing'
            : extraction?.status === 'succeeded' || extraction?.status === 'skipped'
              ? pendingProjection ? 'processing' : 'organized'
              : needsExtraction ? 'waiting' : 'organized'
      const position = (block.virtual ? timeline.get(block.id) : sourceTimeline.get(source.id))!
      const { blockPosition } = position
      // Legacy mixed-thread sources can be split into virtual display blocks.
      // Keep their display-only anchor bounded to that recovered conversation.
      const { age, level: targetLevel } = getBlockDecayView({
        pointerAnchorLevel: source.pointerAnchorLevel,
        pointerAnchorBlockPosition: block.virtual
          ? Math.min(source.pointerAnchorBlockPosition, blockPosition)
          : source.pointerAnchorBlockPosition,
      }, position, snapshot.blockDecayLambda)
      const currentLevel = source.surfaceCurrentLevel ?? targetLevel
      const currentMetrics = layerTokens.find(({ level }) => level === currentLevel)
      const l5Tokens = layerTokens.find(({ level }) => level === 5)?.tokens ?? 0
      return {
        id: block.id,
        sourceBlockId: source.id,
        threadId: block.threadId,
        sequence: source.sequence,
        blockIndex: blockPosition,
        turnRange: block.turnRange,
        title: block.virtual && block.messages.length !== source.l5Raw.length
          ? block.messages.find(({ role }) => role === 'user')?.content.replace(/\s+/g, ' ').trim().slice(0, 80) || '旧会话片段'
          : source.l0Title,
        tags: source.l0Tags,
        summary: source.l1Summary,
        keypoints: source.l2Keypoints,
        currentLevel,
        surfaceLevelKnown: source.surfaceCurrentLevel !== undefined,
        targetLevel,
        currentTokens: currentMetrics?.tokens ?? 0,
        l5Tokens,
        compressionPercent: currentMetrics?.percentOfL5 ?? (currentLevel === 5 ? 100 : 0),
        layerTokens,
        distanceFromLatest: age,
        expansionSource: source.lastLiftedAt ? source.lastLiftedBy ?? 'legacy' : null,
        surfaceSync: source.lastLiftedBy === 'user'
          ? runtime.adminBlockSurfaceSync?.(namespace, source.id) ?? (source.surfaceCurrentLevel === undefined || currentLevel !== targetLevel && targetLevel === source.pointerAnchorLevel
            ? { status: 'pending', reason: 'session-unloaded', message: '已保存选择，打开这段对话后生效。' }
            : { status: 'applied', message: '已应用，供助手后续回复参考。' })
          : null,
        lastLiftedAt: source.lastLiftedAt,
        sourceMessages: block.messages.length,
        createdAt: source.createdAt,
        virtual: block.virtual,
        rawAvailable: block.messages.some(({ content }) => Boolean(content.trim())),
        processingStatus: source.processingStatus,
        summaryJob: summary ? {
          state: derivationJobState(summary, summary.status === 'succeeded'),
          status: summary.status,
          attempts: summary.attempts,
          nextRetryAt: summary.nextRetryAt,
          updatedAt: summary.updatedAt,
        } : null,
        status,
        eventExtraction: extraction ? {
          status: extraction.status,
          attempts: extraction.attempts,
          updatedAt: extraction.updatedAt,
          lastError: extraction.lastError,
        } : null,
        graphProjection: projections.length ? {
          status: failedProjection ? 'failed' : pendingProjection ? 'processing' : 'completed',
          jobs: projections.length,
          lastError: failedProjection?.lastError ?? null,
        } : null,
        relatedEvents: relatedEvents.map((event) => eventSummary(event)),
        relatedNodes,
      }
    })
    const filtered = values.filter((value) => matchesQuery(value, query))
    const latestSealedTurn = scopedBlocks.reduce((latest, block) => Math.max(latest, block.turnRange[1]), 0)
    const openMessages = activeThreadId
      ? recovered.openMessages.filter((message) => message.threadId === activeThreadId).map(({ message }) => message)
      : []
    const openTurns = openMessages.filter(({ role }) => role === 'user').length
    const openDshTurns = activeThreadId
      ? openMessages.filter(({ role }) => role === 'user')
        .map((message) => recovered.receiptTurns.get(receiptTurnKey(activeThreadId, message.createdAt)))
      : []
    return {
      namespace,
      kind,
      total: query ? filtered.length : blockPage?.total ?? scopedBlocks.length,
      offset,
      limit,
      items: query ? filtered.slice(offset, offset + limit) : filtered,
      openBlock: {
        turnRange: openTurns > 0
          ? openDshTurns.length > 0 && openDshTurns.every((turn): turn is number => turn !== undefined)
            ? [Math.min(...openDshTurns), Math.max(...openDshTurns)]
            : [latestSealedTurn + 1, latestSealedTurn + openTurns]
          : null,
        messages: openMessages.length,
        turns: openTurns,
        capacity: snapshot.blockTurnSize,
        status: 'open',
      },
      blockTurnSize: snapshot.blockTurnSize,
      sessionMemoryEnabled: runtime.sessionMemoryEnabled !== false,
      conversations,
      activeThreadId,
    }
  }
  else throw new AdminHttpError(400, `Unsupported memory kind: ${kind}`)
  const filtered = values.filter((value) => matchesQuery(value, query))
  return { namespace, kind, total: filtered.length, offset, limit, items: filtered.slice(offset, offset + limit) }
}

function eventTopicContext(snapshot: AdminReadModel, eventId: string, agentMemoryWeight: number) {
  try {
    const projection = topicDirectoryProjection(snapshot, agentMemoryWeight)
    const eventById = new Map(projection.visibleEvents.map((item) => [item.id, item]))
    const pickSiblings = (ids: string[]) => ids
      .filter((id) => id !== eventId)
      .map((id) => eventById.get(id))
      .filter((item): item is EventCard => Boolean(item))
      .sort((left, right) => String(right.updatedAt || right.createdAt).localeCompare(String(left.updatedAt || left.createdAt)))
      .slice(0, 12)
      .map((item) => ({
        id: item.id,
        title: item.title,
        formedTurn: item.formedTurn,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        temporal: {
          happenedStart: item.temporal.happenedStart,
          status: item.temporal.status,
          eventType: item.temporal.eventType,
        },
      }))
    for (const [chapterIdx, chapter] of projection.chapters.entries()) {
      const sections = memoryTopicSections(chapter)
      for (const [sectionIdx, section] of sections.entries()) {
        if (section.sourceEventIds.includes(eventId)) {
          return {
            chapterId: chapter.id,
            chapterIndex: chapterIdx + 1,
            chapterTitle: chapter.title,
            sectionId: section.key,
            sectionIndex: sectionIdx + 1,
            sectionNumber: `${chapterIdx + 1}.${sectionIdx + 1}`,
            sectionTitle: section.title,
            sectionEventCount: section.sourceEventIds.length,
            siblingEvents: pickSiblings(section.sourceEventIds),
          }
        }
      }
      if (chapter.sourceEventIds.includes(eventId)) {
        const assigned = new Set(sections.flatMap((section) => section.sourceEventIds))
        const unassignedIds = chapter.sourceEventIds.filter((id) => !assigned.has(id))
        return {
          chapterId: chapter.id,
          chapterIndex: chapterIdx + 1,
          chapterTitle: chapter.title,
          sectionId: null,
          sectionIndex: null,
          sectionNumber: null,
          sectionTitle: null,
          sectionEventCount: unassignedIds.length,
          siblingEvents: pickSiblings(unassignedIds),
        }
      }
    }
    return null
  } catch {
    return null
  }
}

function eventRelatedSummaries(snapshot: AdminReadModel, event: EventCard, agentMemoryWeight = 1) {
  const relationSpecs: Array<[string, string[]]> = [
    ['替代', event.temporal.supersedesEventIds ?? []],
    ['冲突', event.temporal.conflictsWithEventIds ?? []],
    ['同一事件', event.temporal.sameEventId ? [event.temporal.sameEventId] : []],
    ['早于', event.temporal.beforeEventIds ?? []],
    ['晚于', event.temporal.afterEventIds ?? []],
    ['相关', event.temporal.relatedEventIds ?? []],
    ['合并来源', event.mergedFromEventIds ?? []],
  ]
  const byId = new Map([
    ...snapshot.events,
    ...(agentMemoryWeight > 0 ? snapshot.agentEvents.filter(({ status }) => status !== 'forgotten') : []),
  ].map((item) => [item.id, item]))
  const seen = new Set<string>([event.id])
  const results: Array<{ id: string; title: string; relation: string; createdAt: string; updatedAt: string }> = []
  for (const [relation, ids] of relationSpecs) {
    for (const id of ids) {
      if (!id || seen.has(id)) continue
      const target = byId.get(id)
      if (!target) continue
      seen.add(id)
      results.push({ id: target.id, title: target.title, relation, createdAt: target.createdAt, updatedAt: target.updatedAt })
    }
  }
  return results.slice(0, 12)
}

async function sources(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const eventId = url.searchParams.get('eventId')
  const nodeId = url.searchParams.get('nodeId')
  const elementId = url.searchParams.get('elementId')
  const blockId = url.searchParams.get('blockId')
  let events: EventCard[] = []
  let elements: ElementCard[] = []
  let ids = new Set<string>()
  if (eventId) {
    const event = snapshot.events.find(({ id }) => id === eventId)
      ?? ((runtime.adminAgentMemoryRetrievalWeight?.() ?? 1) > 0
        ? snapshot.agentEvents.find(({ id, status }) => id === eventId
          && (status === 'active' || status === 'superseded' || status === 'archived')) : undefined)
    if (!event) throw new AdminHttpError(404, `Unknown event: ${eventId}`)
    events = [event]
    ids = new Set(event.sourceMessageIds)
  } else if (nodeId) {
    const rawNode = snapshot.graphNodes.find(({ id }) => id === nodeId)
    if (!rawNode) throw new AdminHttpError(404, `Unknown graph node: ${nodeId}`)
    const view = effectiveGraphNodeView(rawNode, snapshot.graphEdges, snapshot.events)
    if (!view) throw new AdminHttpError(404, `Graph node has no retrievable Event evidence: ${nodeId}`)
    const edges = [...view.currentEdges, ...view.historicalEdges]
    const relatedNodeIds = new Set([rawNode.id, ...edges.flatMap(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId])])
    const nodes = snapshot.graphNodes
      .filter(({ id }) => relatedNodeIds.has(id))
      .flatMap((candidate) => effectiveGraphNodeView(candidate, snapshot.graphEdges, snapshot.events)?.node ?? [])
    const metadataEventIds = [
      ...(view.node.metadataProvenance?.name ?? []),
      ...(view.node.metadataProvenance?.aliases ?? []).flatMap(({ sourceEventIds }) => sourceEventIds),
      ...(view.node.metadataProvenance?.tags ?? []).flatMap(({ sourceEventIds }) => sourceEventIds),
    ]
    const eventIds = new Set([
      ...view.node.sourceEventIds,
      ...metadataEventIds,
      ...view.currentFacts.flatMap(({ sourceEventIds }) => sourceEventIds),
      ...view.historicalFacts.flatMap(({ sourceEventIds }) => sourceEventIds),
      ...edges.flatMap(({ sourceEventIds }) => sourceEventIds),
    ])
    events = snapshot.events.filter(({ id }) => eventIds.has(id))
    ids = new Set(events.flatMap(({ sourceMessageIds }) => sourceMessageIds))
    return {
      namespace,
      node: view.node,
      nodes,
      edges,
      currentFacts: view.currentFacts,
      historicalFacts: view.historicalFacts,
      currentEdges: view.currentEdges,
      historicalEdges: view.historicalEdges,
      events: events.map((event) => eventSummary(event)),
      messages: sourceMessages(snapshot, ids),
    }
  } else if (elementId) {
    const element = snapshot.elements.find(({ id }) => id === elementId)
    if (!element) throw new AdminHttpError(404, `Unknown element: ${elementId}`)
    elements = [element]
    events = snapshot.events.filter(({ id }) => element.sourceEventIds.includes(id))
    ids = new Set(events.flatMap(({ sourceMessageIds }) => sourceMessageIds))
  } else if (blockId) {
    const displayBlock = recoverSnapshotView(snapshot).blocks.find(({ id }) => id === blockId)
    const block = displayBlock?.source ?? snapshot.blocks.find(({ id }) => id === blockId)
    if (!block) throw new AdminHttpError(404, `Unknown block: ${blockId}`)
    const messages = displayBlock?.messages ?? block.l5Raw
    ids = new Set(messages.map(({ id }) => id))
    events = snapshot.events.filter((event) => event.sourceBlockId === block.id
      && (!displayBlock?.virtual || event.sourceMessageIds.some((id) => ids.has(id))))
    const eventIds = new Set(events.map(({ id }) => id))
    elements = snapshot.elements.filter(({ sourceEventIds }) => sourceEventIds.some((id) => eventIds.has(id)))
    return {
      namespace,
      events: events.map((event) => eventSummary(event)),
      elements: elements.map(elementSummary),
      messages: sourceMessages(snapshot, ids),
      layers: displayBlock ? virtualBlockLayers(displayBlock) : blockLayers(block),
      virtual: displayBlock?.virtual ?? false,
    }
  } else {
    throw new AdminHttpError(400, 'eventId, nodeId, elementId, or blockId is required')
  }
  return {
    namespace,
    events: events.map((event) => eventSummary(event, eventId ? snapshot : undefined)),
    ...(eventId && events[0] ? {
      relatedNodes: snapshot.graphNodes
        .filter(({ id }) => events[0]?.temporal.participantNodeIds?.includes(id))
        .flatMap((candidate) => effectiveGraphNodeView(candidate, snapshot.graphEdges, snapshot.events)?.node ?? [])
        .filter(({ name }) => Boolean(name.trim()))
        .map(({ id, name, type, aliases }) => ({ id, name, type, aliases })),
      topicContext: eventTopicContext(snapshot, eventId, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1),
      relatedEvents: eventRelatedSummaries(snapshot, events[0], runtime.adminAgentMemoryRetrievalWeight?.() ?? 1),
      adoptionReceipts: snapshot.usageReceipts
        .filter(({ eventIds }) => eventIds.includes(eventId))
        .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')))
        .slice(0, 8)
        .map((receipt) => ({
          receiptId: receipt.id,
          createdAt: receipt.createdAt,
          turn: Number.isSafeInteger(receipt.audit?.turn) && receipt.audit!.turn! >= 0 ? receipt.audit!.turn! : null,
          fit: String(receipt.audit?.fit || '').trim(),
        })),
    } : {}),
    elements: elements.map(elementSummary),
    blocks: snapshot.blocks.filter(block => events.some(event => event.sourceBlockId === block.id)
      || block.l5Raw.some(message => ids.has(message.id)))
      .map((block) => ({
        id: block.id,
        title: block.l0Title,
        summary: block.l1Summary,
        sequence: block.sequence,
        startTurn: block.startTurn,
        endTurn: block.endTurn,
        threadId: block.threadId,
        createdAt: block.createdAt,
        summarySkipped: snapshot.summaryJobs.some((job) => job.blockId === block.id && job.status === 'skipped'),
      })),
    messages: sourceMessages(snapshot, ids),
  }
}

async function expandBlock(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const blockId = url.searchParams.get('blockId')?.trim() ?? ''
  const target = url.searchParams.get('level')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (!blockId) throw new AdminHttpError(400, 'blockId is required')
  if (blockId.startsWith('virtual:')) throw new AdminHttpError(409, 'Recovered legacy fragments are read-only display data')
  if (!/^L?[0-5]$/i.test(target)) throw new AdminHttpError(400, 'level must be L0 through L5')
  try {
    return await runtime.adminExpandBlock(namespace, blockId, target)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'BLOCK_SELECTION_REJECTED') {
      throw new AdminHttpError(409, error.message, { code: 'BLOCK_SELECTION_REJECTED' })
    }
    throw error
  }
}

async function retryBlockSummary(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const blockId = url.searchParams.get('blockId')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (!blockId) throw new AdminHttpError(400, 'blockId is required')
  if (blockId.startsWith('virtual:')) throw new AdminHttpError(409, 'Recovered legacy fragments cannot be retried')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const job = snapshot.summaryJobs.find(({ blockId: candidateId }) => candidateId === blockId)
  if (!job) throw new AdminHttpError(404, `Unknown Block Summary job: ${blockId}`)
  if (job.status !== 'failed') throw new AdminHttpError(409, `Block Summary is ${job.status}, not failed`)
  return runtime.adminRetryBlockSummary(namespace, blockId)
}

async function retryJob(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const kind = url.searchParams.get('kind')?.trim() ?? ''
  const jobId = url.searchParams.get('jobId')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  if (!['block-summary', 'event-extraction', 'graph-projection', 'topic-projection'].includes(kind)) {
    throw new AdminHttpError(400, 'kind must be block-summary, event-extraction, graph-projection, or topic-projection')
  }
  if (!jobId) throw new AdminHttpError(400, 'jobId is required')
  if (jobId.startsWith('virtual:')) throw new AdminHttpError(409, 'Recovered legacy fragments cannot be retried')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const job = kind === 'block-summary'
    ? snapshot.summaryJobs.find(({ blockId }) => blockId === jobId)
    : kind === 'event-extraction'
      ? snapshot.extractionJobs.find(({ blockId }) => blockId === jobId)
      : kind === 'topic-projection' ? snapshot.memoryTopicState?.jobs.find(({ id }) => id === jobId)
        : snapshot.graphProjectionJobs.find(({ id }) => id === jobId)
  if (!job) throw new AdminHttpError(404, `Unknown ${kind} job: ${jobId}`)
  if (job.status !== 'failed') throw new AdminHttpError(409, `${kind} job is ${job.status}, not failed`)
  try {
    return await runtime.adminRetryJob(
      namespace,
      kind as 'block-summary' | 'event-extraction' | 'graph-projection' | 'topic-projection',
      jobId,
    )
  } catch (error) {
    if (kind === 'topic-projection' && error instanceof Error && /Topic retry conflict|Unknown topic projection/.test(error.message)) throw new AdminHttpError(409, '来源或任务已更新，请重新读取目录')
    throw new AdminHttpError(422, error instanceof Error ? error.message : String(error))
  }
}

async function retryTopicProjection(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const jobId = url.searchParams.get('jobId')?.trim() ?? ''
  const expectedRevision = url.searchParams.get('expectedRevision')?.trim() ?? ''
  if (!namespace || !jobId || !expectedRevision) throw new AdminHttpError(400, 'namespace, jobId and expectedRevision are required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight())
  if (projection.data.revision !== expectedRevision) throw new AdminHttpError(409, '目录已更新，请重新读取后重试', { code: 'directory-changed' })
  // Only failures visible in the selected lane and frozen history may be retried.
  if (!projection.failures.some((failure) => failure.jobId === jobId)) throw new AdminHttpError(409, '该失败批次已变化或不再需要重试', { code: 'directory-changed' })
  try {
    return { namespace, ...(await runtime.adminRetryTopicProjection(namespace, jobId)) }
  } catch (error) {
    if (error instanceof Error && /Topic retry conflict|Unknown topic projection/.test(error.message)) {
      throw new AdminHttpError(409, '来源或任务已更新，请重新读取目录', { code: 'directory-changed' })
    }
    throw error
  }
}

function receiptSources(snapshot: AdminReadModel, receipt: UsageReceipt): unknown {
  const events = snapshot.events.filter(({ id }) => receipt.eventIds.includes(id))
  const elements = snapshot.elements.filter(({ id }) => receipt.elementIds.includes(id))
  const eventIds = new Set([...receipt.eventIds, ...elements.flatMap(({ sourceEventIds }) => sourceEventIds)])
  const supportingEvents = snapshot.events.filter(({ id }) => eventIds.has(id))
  const messageIds = new Set(supportingEvents.flatMap(({ sourceMessageIds }) => sourceMessageIds))
  return {
    ...receipt,
    events: events.map((event) => eventSummary(event)),
    elements: elements.map(elementSummary),
    sourceMessages: sourceMessages(snapshot, messageIds),
  }
}

async function audit(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const offset = numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = numeric(url.searchParams.get('limit'), 50, 1, 100)
  const receipts = [...snapshot.usageReceipts].reverse()
  return {
    namespace,
    total: receipts.length,
    offset,
    limit,
    items: receipts.slice(offset, offset + limit).map((receipt) => receiptSources(snapshot, receipt)),
  }
}

interface DashboardResult {
  etag: string
  notModified: boolean
  body?: unknown
}

function requestHeader(req: WebRequest, name: string): string {
  const headers = req.headers ?? {}
  const key = Object.keys(headers).find((candidate) => candidate.toLocaleLowerCase() === name.toLocaleLowerCase())
  const value = key ? headers[key] : undefined
  return Array.isArray(value) ? value.join(', ') : value ?? ''
}

async function dashboard(runtime: StrataGateRuntime, url: URL, ifNoneMatch: string): Promise<DashboardResult> {
  const requestedNamespace = url.searchParams.get('namespace')?.trim() ?? ''
  const threadId = url.searchParams.get('threadId')?.trim() ?? ''
  const queryKey = JSON.stringify(['offset', 'q', 'time', 'eventType', 'eventStatus', 'participant', 'timeline'].map(key => url.searchParams.get(key) ?? ''))
  const agentMemoryWeight = runtime.adminAgentMemoryRetrievalWeight?.() ?? 1
  const sessionMemoryEnabled = runtime.sessionMemoryEnabled !== false
  const dailyNotesScope = runtime.dailyNotesScope ?? 'global'
  const defaultSearchScope = runtime.defaultSearchScope ?? 'all'
  const etagFor = (entries: readonly { namespace: string; revision: number }[]): string => {
    const selectedNamespace = requestedNamespace || entries[0]?.namespace || ''
    const revisionKey = entries.map(({ namespace, revision }) => `${namespace}:${revision}`).join('|')
    const duplicateKey = JSON.stringify([
      entries.map(({ namespace }) => runtime.adminDuplicateRepairStatus?.(namespace) ?? null),
      entries.map(({ namespace }) => runtime.adminSurfaceSyncFingerprint?.(namespace) ?? ''),
      runtime.adminGraphSettings?.(), sessionMemoryEnabled, dailyNotesScope, defaultSearchScope,
    ])
    return `"${createHash('sha256').update(`${STRATAGATE_DSH_VERSION}\0${TOPIC_DIRECTORY_VIEW_VERSION}\0${revisionKey}\0${selectedNamespace}\0${threadId}\0${agentMemoryWeight}\0${duplicateKey}\0${queryKey}`).digest('base64url').slice(0, 24)}"`
  }
  if (ifNoneMatch && typeof runtime.adminReadNamespaceRevisions === 'function') {
    const etag = etagFor(await runtime.adminReadNamespaceRevisions())
    if (ifNoneMatch.split(',').map(value => value.trim()).includes(etag)) return { etag, notModified: true }
  }
  const entries = typeof runtime.adminReadDashboardEntries === 'function' && !url.searchParams.get('q')?.trim()
    ? await runtime.adminReadDashboardEntries({ namespace: requestedNamespace, threadId, offset: numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER), limit: 40 }, model => conversationRows(model)[0]?.id ?? null)
    : await runtime.adminSnapshotEntries()
  const selected = requestedNamespace ? entries.find(({ namespace }) => namespace === requestedNamespace) : entries[0]
  // Include the plugin version so an upgraded server cannot validate an ETag
  // generated by the previous UI/server pair when the memory revision is unchanged.
  const etag = etagFor(entries)
  if (ifNoneMatch.split(',').map((value) => value.trim()).includes(etag)) return { etag, notModified: true }

  const overviewValue = await overview(runtime, entries)
  if (!selected) {
    return { etag, notModified: false, body: { namespace: requestedNamespace || null, overview: overviewValue, data: null, processing: false } }
  }

  const snapshotRuntime = {
    adminSnapshot: async (namespace: string) => namespace === selected.namespace ? selected.snapshot : null,
    adminAgentMemoryRetrievalWeight: () => agentMemoryWeight,
    adminBlockSurfaceSync: runtime.adminBlockSurfaceSync
      ? (namespace: string, blockId: string) => runtime.adminBlockSurfaceSync(namespace, blockId)
      : undefined,
    sessionMemoryEnabled,
  } as unknown as StrataGateRuntime
  const memoryUrl = (kind: string, limit?: string): URL => {
    const target = new URL(url)
    target.searchParams.set('namespace', selected.namespace)
    target.searchParams.set('kind', kind)
    if (limit) target.searchParams.set('limit', limit)
    return target
  }
  const safePanel = async <T,>(load: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await load() } catch { return fallback }
  }
  const [eventResult, graphResult, blockResult, auditResult] = await Promise.all([
    safePanel(() => memories(snapshotRuntime, memoryUrl('events', '40')), { items: [], total: 0, offset: 0, limit: 40 }),
    safePanel(() => memories(snapshotRuntime, memoryUrl('graph')), { nodes: [], edges: [], pending: 0, failed: 0 }),
    safePanel(() => memories(snapshotRuntime, memoryUrl('blocks', '40')), { items: [], openBlock: null, conversations: [], activeThreadId: null, total: 0, offset: 0, limit: 40 }),
    safePanel(() => audit(snapshotRuntime, memoryUrl('audit', '100')), { items: [], total: 0, offset: 0, limit: 100 }),
  ]) as [any, any, any, any]
  const selectedOverview = (overviewValue as { namespaces?: Array<{ namespace: string; processingJobs?: number; duplicateRepair?: { status: string } | null }> })
    .namespaces?.find(({ namespace }) => namespace === selected.namespace)
  let topicDirectoryData: ReturnType<typeof topicDirectoryProjection>['data']
  try {
    topicDirectoryData = topicDirectoryProjection(selected.snapshot, agentMemoryWeight).data
  } catch {
    topicDirectoryData = {
      navigationOnly: true as const,
      dreaming: dreamingStatus(selected.snapshot.memoryTopicState?.dreaming, selected.snapshot.memoryTopicState?.dreamingSnapshots ?? []),
      revision: '',
      context: '',
      topics: [],
      pending: { total: 0 },
      bootstrap: null,
    }
  }
  return {
    etag,
    notModified: false,
    body: {
      namespace: selected.namespace,
      revision: selected.revision,
      overview: overviewValue,
      processing: Number(selectedOverview?.processingJobs ?? 0) > 0
        || selectedOverview?.duplicateRepair?.status === 'pending'
        || (topicDirectoryData.bootstrap !== null && topicDirectoryData.bootstrap.total > 0
          && (topicDirectoryData.bootstrap.status === 'pending' || topicDirectoryData.bootstrap.status === 'running')),
      data: {
        events: eventResult.items ?? [],
        graph: graphResult,
        blocks: blockResult.items ?? [],
        openBlock: blockResult.openBlock ?? null,
        conversations: blockResult.conversations ?? [],
        activeThreadId: blockResult.activeThreadId ?? null,
        audit: auditResult.items ?? [],
        topicDirectory: topicDirectoryData,
        pagination: {
          events: { total: eventResult.total ?? 0, offset: eventResult.offset ?? 0, limit: eventResult.limit ?? 40 },
          blocks: { total: blockResult.total ?? 0, offset: blockResult.offset ?? 0, limit: blockResult.limit ?? 40 },
          audit: { total: auditResult.total ?? 0, offset: auditResult.offset ?? 0, limit: auditResult.limit ?? 100 },
        },
      },
    },
  }
}

function sendDashboard(res: WebResponse, result: DashboardResult): void {
  res.setHeader('ETag', result.etag)
  res.setHeader('Cache-Control', 'private, no-cache')
  if (result.notModified) {
    res.statusCode = 304
    res.end('')
    return
  }
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(redactValue(result.body)))
}

export async function handleAdminRequest(runtime: StrataGateRuntime, req: WebRequest, res: WebResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/$/, '')
    if (path === '/api/stratagate/duplicates') {
      const namespace = url.searchParams.get('namespace')?.trim() ?? ''
      if (!namespace) throw new AdminHttpError(400, 'namespace is required')
      await requiredSnapshot(runtime, namespace)
      if (req.method === 'GET') {
        if (!['all', 'review', 'ai', 'history'].includes(url.searchParams.get('queue') ?? 'all')) throw new AdminHttpError(400, 'Invalid duplicate queue')
        sendJson(res, 200, await runtime.adminDuplicateRepairPairs(namespace,
          numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER), numeric(url.searchParams.get('limit'), 20, 1, 50), url.searchParams.get('queue') ?? 'all',
          url.searchParams.has('focusLeft') && url.searchParams.has('focusRight') ? { leftId: url.searchParams.get('focusLeft')!, rightId: url.searchParams.get('focusRight')! } : undefined))
      } else if (req.method === 'POST') {
        let body = req.body
        if (body === undefined && typeof req[Symbol.asyncIterator] === 'function') {
          const chunks: Buffer[] = []; let size = 0
          for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
            const value = Buffer.from(chunk); size += value.length
            if (size > 65536) throw new AdminHttpError(413, 'Duplicate control exceeds 64 KB')
            chunks.push(value)
          }
          body = Buffer.concat(chunks).toString('utf8')
        }
        if (typeof body === 'string') { try { body = JSON.parse(body) } catch { throw new AdminHttpError(400, 'Invalid JSON') } }
        if (!body || typeof body !== 'object') throw new AdminHttpError(400, 'Invalid duplicate control')
        const input = body as Record<string, unknown>
        if (!['rescan', 'merge', 'select', 'keep', 'undo', 'draft', 'takeover'].includes(String(input.action))) throw new AdminHttpError(400, 'Invalid duplicate action')
        const pair = input.pair as { leftId: string; rightId: string; leftFingerprint: string; rightFingerprint: string; exact: boolean; similarity: number } | undefined
        if (input.action !== 'rescan' && (!pair || ![pair.leftId, pair.rightId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)
          || ![pair.leftFingerprint, pair.rightFingerprint].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))) throw new AdminHttpError(400, 'Invalid duplicate pair')
        if ((input.action === 'merge' || input.action === 'select') && (!pair || input.keepId !== pair.leftId && input.keepId !== pair.rightId)) throw new AdminHttpError(400, 'Invalid keeper')
        if (input.action === 'undo' && (typeof input.undoId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.undoId))) throw new AdminHttpError(400, 'Invalid undo record')
        const draft = input.draft as { title?: unknown; summary?: unknown } | undefined
        if (input.action === 'merge' && (!draft || typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 200
          || typeof draft.summary !== 'string' || !draft.summary.trim() || draft.summary.length > 12000)) throw new AdminHttpError(400, '请提供完整的合并标题和正文')
        try {
          if (input.regenerate !== undefined && typeof input.regenerate !== 'boolean') throw new AdminHttpError(400, 'Invalid regeneration option')
          const result = await runtime.adminDuplicateRepairControl(namespace, input.action as 'rescan' | 'merge' | 'select' | 'keep' | 'undo' | 'draft' | 'takeover', pair, input.keepId as string | undefined, input.undoId as string | undefined, draft as { title: string; summary: string } | undefined, input.regenerate === true)
          if (!result.ok) throw new AdminHttpError(409, '卡片已变化、置顶或存在时间/冲突关系，未执行合并；请刷新查看')
          sendJson(res, 200, result)
        } catch (error) {
          if (error instanceof AdminHttpError) throw error
          throw new AdminHttpError(409, error instanceof Error ? error.message : String(error))
        }
      } else throw new AdminHttpError(405, 'Duplicate review requires GET or POST')
    } else if (path === '/api/stratagate/feedback') {
      sendJson(res, 200, await feedback(runtime, req, url))
    } else if (path === '/api/stratagate/diagnostics') {
      const namespace = url.searchParams.get('namespace')?.trim() ?? ''
      if (!namespace) throw new AdminHttpError(400, 'namespace is required')
      if (req.method === 'POST') {
        const category = url.searchParams.get('category') ?? ''
        if (!['timeout', 'network', 'request-failed'].includes(category)) throw new AdminHttpError(400, 'Unknown frontend diagnostic category')
        runtime.diagnostics.record({ namespace, stage: 'frontend' }, { errors: 1 }, { error: category })
        sendJson(res, 200, { recorded: true })
        return
      }
      if (req.method !== 'GET') throw new AdminHttpError(405, 'StrataGate diagnostics require GET or POST')
      const id = url.searchParams.get('id') ?? undefined
      sendJson(res, 200, await runtime.diagnosticReport(namespace, { ...(id ? { id, details: true } : {}), offset: numeric(url.searchParams.get('offset'), 0, 0, 2000) }))
    } else if (path === '/api/stratagate/profile') {
      // This is the authenticated Settings editor. Redacting its editable values
      // would replace user data with placeholders on the next save.
      sendJson(res, 200, await persistentProfile(runtime, req), true)
    } else if (path === '/api/stratagate/graph/control') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'Graph control requires POST')
      sendJson(res, 200, await runtime.adminGraphControl(url.searchParams.get('action') ?? '', url.searchParams.get('token') ?? undefined))
    } else if (path === '/api/stratagate/settings') {
      if (req.method !== 'PATCH') throw new AdminHttpError(405, 'StrataGate settings require PATCH')
      sendJson(res, 200, await updateSettings(runtime, url, req))
    } else if (path === '/api/stratagate/models') {
      // Keep the existing memory-processing model picker separate from the
      // endpoint-based embedding/rerank model lists.
      if (req.method === 'GET' && !url.searchParams.has('kind')) {
        if (url.searchParams.has('url') || url.searchParams.has('key')) {
          throw new AdminHttpError(400, 'Model credentials must be sent in a JSON body; credentials in the URL are not accepted')
        }
        sendJson(res, 200, await runtime.adminMemoryModelCatalog(url.searchParams.get('provider') || undefined))
        return
      }
      if (req.method === 'POST' && req.body === undefined && typeof req[Symbol.asyncIterator] !== 'function') {
        throw new AdminHttpError(405, 'Memory models require GET; embedding/rerank listing requires a JSON body')
      }
      if (req.method !== 'GET' && req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate model listing requires GET or POST')
      if (req.method === 'GET' && (url.searchParams.has('url') || url.searchParams.has('key'))) {
        throw new AdminHttpError(400, 'Model credentials must be sent in a JSON body; credentials in the URL are not accepted')
      }
      const body = req.method === 'POST' ? await jsonBody(req, 'Model listing') : {}
      const kindValue = req.method === 'POST' ? body.kind : url.searchParams.get('kind')
      const kind = typeof kindValue === 'string' && kindValue ? kindValue : 'embedding'
      if (kind !== 'embedding' && kind !== 'rerank') throw new AdminHttpError(400, 'Unsupported model list kind')
      if (req.method === 'POST' && (body.url !== undefined && typeof body.url !== 'string'
        || body.key !== undefined && typeof body.key !== 'string')) {
        throw new AdminHttpError(400, 'Model url and key must be strings')
      }
      // Optional body overrides let the settings form test credentials before saving.
      const override = {
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(typeof body.key === 'string' ? { key: body.key } : {}),
      }
      const models = kind === 'rerank'
        ? await runtime.adminListRerankModels(override)
        : await runtime.adminListEmbeddingModels(override)
      sendJson(res, 200, { kind, models })
    } else if (['/api/stratagate/daily', '/api/stratagate/daily/note', '/api/stratagate/daily/open-directory'].includes(path)) {
      const namespace = url.searchParams.get('namespace')?.trim() ?? ''
      if (runtime.dailyNotes.scope === 'namespace' && !namespace) throw new AdminHttpError(400, 'namespace is required')
      if (path.endsWith('/open-directory')) {
        if (req.method !== 'POST') throw new AdminHttpError(405, 'Daily directory open requires POST')
        sendJson(res, 200, await runtime.adminOpenDailyDirectory(namespace, AbortSignal.timeout(15_000)))
      } else if (req.method === 'POST' || req.method === 'PATCH') {
        const body = await jsonBody(req, 'Daily note', 1024 * 1024)
        if (typeof body.title !== 'string' || typeof body.content !== 'string' || (body.date !== undefined && typeof body.date !== 'string') || (body.old_text !== undefined && typeof body.old_text !== 'string')) throw new AdminHttpError(400, 'date、title、content 或 old_text 格式无效')
        try {
          const result = await runtime.dailyNotes.write(namespace, { title: body.title, content: body.content, ...(typeof body.date === 'string' ? { date: body.date } : {}), ...(typeof body.old_text === 'string' ? { old_text: body.old_text } : {}) })
          sendJson(res, 200, { scope: runtime.dailyNotes.scope, ...result })
        } catch (error) {
          if (error instanceof TypeError) throw new AdminHttpError(400, error.message)
          throw new AdminHttpError(409, error instanceof Error ? error.message : String(error))
        }
      } else {
        if (req.method !== 'GET') throw new AdminHttpError(405, 'Daily notes require GET, POST or PATCH')
        if (path.endsWith('/note')) {
          const date = url.searchParams.get('date') ?? ''
          try { validDate(date) } catch { throw new AdminHttpError(400, 'date 必须是有效的 YYYY-MM-DD') }
          try { sendJson(res, 200, await runtime.adminDailyNote(namespace, date), true) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AdminHttpError(404, '该日期的笔记文件不存在'); throw error }
        } else sendJson(res, 200, await runtime.adminDailyNotes(namespace))
      }
    } else if (path === '/api/stratagate/storage/open-directory') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate data directory open requires POST')
      sendJson(res, 200, await runtime.adminOpenDataDirectory(AbortSignal.timeout(15_000)))
    } else if (path === '/api/stratagate/blocks/expand') {
      if (req.method !== 'PATCH') throw new AdminHttpError(405, 'StrataGate Block expansion requires PATCH')
      sendJson(res, 200, await expandBlock(runtime, url))
    } else if (path === '/api/stratagate/blocks/retry-summary') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate Block Summary retry requires POST')
      sendJson(res, 200, await retryBlockSummary(runtime, url))
    } else if (path === '/api/stratagate/jobs/retry') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate job retry requires POST')
      sendJson(res, 200, await retryJob(runtime, url))
    } else if (path === '/api/stratagate/jobs/dismiss') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate job dismissal requires POST')
      let body = req.body
      if (body === undefined && typeof req[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = []; let size = 0
        for await (const chunk of req as AsyncIterable<Uint8Array | string>) {
          const value = Buffer.from(chunk); size += value.length
          if (size > 65536) throw new AdminHttpError(413, 'Job dismissal exceeds 64 KB')
          chunks.push(value)
        }
        body = Buffer.concat(chunks).toString('utf8')
      }
      if (typeof body === 'string') { try { body = JSON.parse(body) } catch { throw new AdminHttpError(400, 'Invalid JSON') } }
      const input = body && typeof body === 'object' ? body as Record<string, unknown> : {}
      const namespace = typeof input.namespace === 'string' ? input.namespace.trim() : ''
      const kinds = ['block-summary', 'event-extraction', 'graph-projection', 'topic-projection']
      if (!namespace || (input.dismissAll !== true && (typeof input.kind !== 'string' || !kinds.includes(input.kind) || typeof input.id !== 'string' || !input.id.trim()))) throw new AdminHttpError(400, 'Invalid job dismissal')
      await requiredSnapshot(runtime, namespace)
      sendJson(res, 200, await runtime.adminDismissFailedJob(namespace, input.dismissAll === true ? { dismissAll: true } : {
        kind: input.kind as 'block-summary' | 'event-extraction' | 'graph-projection' | 'topic-projection', id: input.id as string,
      }))
    } else if (path === '/api/stratagate/topics/retry') {
      if (req.method !== 'POST') throw new AdminHttpError(405, 'Topic retry requires POST')
      sendJson(res, 200, await retryTopicProjection(runtime, url))
    } else if (path === '/api/stratagate/letters/note') {
      if (req.method !== 'GET') throw new AdminHttpError(405, 'Letters require GET')
      const namespace = url.searchParams.get('namespace')?.trim()
      if (!namespace) throw new AdminHttpError(400, 'namespace is required')
      const date = url.searchParams.get('date') ?? ''
      try { validDate(date) } catch { throw new AdminHttpError(400, 'date 必须是有效的 YYYY-MM-DD') }
      const letter = await runtime.adminDailyLetterView(namespace, date)
      if (!letter) throw new AdminHttpError(404, '该日期没有来信')
      sendJson(res, 200, letter, true)
    } else if (path === '/api/stratagate/dreaming') {
      const namespace = url.searchParams.get('namespace')?.trim() ?? ''
      if (!namespace) throw new AdminHttpError(400, 'namespace is required')
      if (req.method === 'GET') sendJson(res, 200, await runtime.adminDreamingStatus(namespace))
      else if (req.method === 'POST') {
        const action = url.searchParams.get('action') ?? ''
        const id = url.searchParams.get('id') || undefined
        if (action === 'open-session') {
          if (!id) throw new AdminHttpError(400, 'id is required')
          sendJson(res, 200, await runtime.adminDreamingSession(namespace, id))
          return
        }
        if (action === 'settings') {
          const body = await jsonBody(req, 'Dreaming settings')
          sendJson(res, 200, await runtime.adminUpdateDreamingSettings(namespace, body as {
            autoEnabled?: boolean
            dailyTokenBudget?: number
            dailyLettersEnabled?: boolean
            workspaceAutoEnabled?: boolean
          }))
          return
        }
        if (action === 'revert') {
          const body = await jsonBody(req, 'Dreaming revert') as { runId?: unknown; changeId?: unknown }
          const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : (id ?? '')
          const changeId = typeof body.changeId === 'string' && body.changeId.trim()
            ? body.changeId.trim()
            : (url.searchParams.get('changeId')?.trim() || undefined)
          if (!runId) throw new AdminHttpError(400, 'runId is required')
          sendJson(res, 200, await runtime.adminDreamingRevert(namespace, runId, changeId))
          return
        }
        if (!['start', 'pause', 'resume', 'terminate'].includes(action) || (action !== 'start' && !id)) throw new AdminHttpError(400, 'Invalid Dreaming control')
        sendJson(res, 200, await runtime.adminDreamingControl(namespace, action, id))
      } else throw new AdminHttpError(405, 'Dreaming requires GET or POST')
    } else if (path === '/api/stratagate/import') {
      if (req.method === 'GET') {
        const operation = url.searchParams.get('operation')
        if (operation === 'status') {
          const namespace = url.searchParams.get('namespace')?.trim() ?? ''
          if (!namespace) throw new AdminHttpError(400, 'namespace is required')
          const jobId = url.searchParams.get('jobId')?.trim() || undefined
          sendJson(res, 200, await runtime.adminExternalMemoryStatus(namespace, jobId))
        } else {
          sendJson(res, 200, externalMemoryPrompt())
        }
      }
      else if (req.method === 'POST') sendJson(res, 200, await importExternalMemory(runtime, req))
      else throw new AdminHttpError(405, 'External memory import requires GET or POST')
    } else if (req.method !== 'GET') throw new AdminHttpError(405, 'StrataGate memory data is read-only')
    else if (path === '/api/stratagate/dashboard') sendDashboard(res, await dashboard(runtime, url, requestHeader(req, 'if-none-match')))
    else if (path === '/api/stratagate/overview') sendJson(res, 200, await overview(runtime))
    else if (path === '/api/stratagate/memories') sendJson(res, 200, await memories(runtime, url))
    else if (path === '/api/stratagate/topics') sendJson(res, 200, await topicDirectory(runtime, url))
    else if (path === '/api/stratagate/topic-events') sendJson(res, 200, await topicEvents(runtime, url))
    else if (path === '/api/stratagate/sources') sendJson(res, 200, await sources(runtime, url))
    else if (path === '/api/stratagate/audit') sendJson(res, 200, await audit(runtime, url))
    else if (path === '/api/stratagate/agent-memories') {
      const sessionId = url.searchParams.get('session')?.trim() ?? ''
      sendJson(res, 200, await runtime.adminAgentMemories({
        ...(sessionId ? { sessionId } : {}),
        ...(url.searchParams.get('includeArchived') === 'true' ? { includeArchived: true } : {}),
      }))
    }
    else throw new AdminHttpError(404, 'Unknown StrataGate admin route')
  } catch (error) {
    const status = error instanceof AdminHttpError ? error.status : 500
    const message = error instanceof Error ? error.message : String(error)
    sendJson(res, status, { error: message, ...(error instanceof AdminHttpError ? error.details : {}) })
  }
}

export function registerAdminRoutes(ctx: Context, runtime: StrataGateRuntime): (() => void) | undefined {
  const webServer = ctx.get('webServer') as WebServerLike | undefined
  if (!webServer) return undefined
  return webServer.register({
    kind: 'prefix',
    path: '/api/stratagate',
    handler: (req, res) => handleAdminRequest(runtime, req, res),
  })
}
