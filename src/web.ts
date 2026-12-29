import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_EVENT_DECAY_LAMBDA,
  AUTO_EXTRACTED_QUOTES_NOTICE,
  buildBlockTimeline,
  effectiveGraphNodeView,
  getBlockDecayView,
  KNOWLEDGE_GRAPH_PROJECTOR_VERSION,
  MemoryTopicDirectory,
  memoryTopicEventFingerprint,
  memoryTopicUnfinishedJobEventIds,
  PROFILE_FIELDS,
  profileLength,
  safeTopicDiagnostics,
  staleFailedJobs,
  type ElementCard,
  type EventCard,
  type MemoryBlock,
  type AdminReadModel,
  type AdminReadEntry,
  type UsageReceipt,
} from '@diqier/stratagate'
import { dreamingStatus } from './dreaming.js'
import type { StrataGateRuntime } from './runtime.js'
import { eventWeightTrajectory } from './event-weight-trajectory.js'
import { clusterKnowledgeGraph } from './graph-clustering.js'
import { memoryOverview, type MemoryOverviewStats } from './memory-overview.js'
import {
  derivationJobState,
  graphProjectionIsProcessing,
  liveGraphProjection,
  summarizeDerivationJobs,
} from './web/derivation-status.js'
import {
  AdminHttpError,
  numeric,
  redact,
  redactValue,
  requestHeader,
  requiredSnapshot,
  sendJson,
  sourceMessages,
  type WebRequest,
  type WebResponse,
  type WebServerLike,
} from './web/http.js'
import {
  adminScopeSettings,
  handleAgentMemories,
  handleDailyNotes,
  handleDiagnostics,
  handleDreaming,
  handleDuplicates,
  handleFeedback,
  handleGraphControl,
  handleImport,
  handleJobDismiss,
  handleLettersNote,
  handleModels,
  handleProfile,
  handleSettings,
  handleStorageOpenDirectory,
} from './web/routes.js'
import {
  LEGACY_THREAD_ID,
  associationIndex,
  blockLayers,
  conversationRows,
  indexedAssociations,
  receiptTurnKey,
  recoverSnapshotView,
  virtualBlockLayers,
} from './web/snapshot-recovery.js'
import {
  TOPIC_DIRECTORY_VIEW_VERSION,
  eventTopicContext,
  openTopicDirectoryFile,
  retryTopicProjection,
  revertTopicDirectoryMd,
  topicDirectory,
  topicDirectoryProjection,
  topicEvents,
} from './web/topic-directory.js'

export type { WebRequest, WebResponse, WebServerLike }

const nodeRequire = createRequire(import.meta.url)

function currentPluginVersion(): string {
  try {
    const value = nodeRequire('../package.json') as { version?: unknown }
    if (typeof value.version === 'string' && value.version.trim()) return value.version
  } catch {}
  return 'unknown'
}

const STRATAGATE_DSH_VERSION = currentPluginVersion()

function installedPackageVersion(names: readonly string[]): string {
  for (const name of names) {
    try {
      const value = nodeRequire(`${name}/package.json`) as { version?: unknown }
      if (typeof value.version === 'string' && value.version.trim()) return value.version
    } catch {}
  }
  return 'unknown'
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
    ...(snapshot ? {
      weightTrajectory: eventWeightTrajectory(event, {
        currentTurn: snapshot.currentTurn,
        eventDecayLambda: snapshot.eventDecayLambda,
        blocks: snapshot.blocks,
        usageReceipts: snapshot.usageReceipts,
      }),
    } : {}),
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
      return { namespace, revision: 0, snapshot: await (runtime.adminReadModel ? runtime.adminReadModel(namespace) : runtime.adminSnapshot(namespace)) }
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
    const topicEventsList = [...snapshot.events, ...((runtime.adminAgentMemoryRetrievalWeight?.() ?? 1) > 0 ? snapshot.agentEvents : [])]
      .filter((event) => event.status === 'active' || event.status === 'superseded')
    const topicDirectoryStore = new MemoryTopicDirectory(); topicDirectoryStore.restore(snapshot.memoryTopicState)
    const topicState = topicDirectoryStore.snapshot(topicEventsList)
    const topicVersions = new Map(topicEventsList.map((event) => [event.id, memoryTopicEventFingerprint(event)]))
    const activeTopicVersions = new Map(topicEventsList.filter(event => event.status === 'active').map((event) => [event.id, memoryTopicEventFingerprint(event)]))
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
    const topicStatus = { processing: 0, retryable: 0, terminalFailed: 0, completed: summarizeDerivationJobs(topicJobs, (job) => job.status === 'completed').completed, blocked: 0 }
    const summaryJobs = snapshot.summaryJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(`block-summary\0${job.blockId}`))))
    const extractionJobs = snapshot.extractionJobs.filter(job => !(job.status === 'failed' && (job.dismissedAt || stale.has(`event-extraction\0${job.blockId}`))))
    const summaryStatus = summarizeDerivationJobs(summaryJobs, (job) => job.status === 'succeeded' || job.status === 'skipped')
    const extractionStatus = summarizeDerivationJobs(extractionJobs, (job) => job.status === 'succeeded' || job.status === 'skipped')
    const policy = runtime.adminGraphSettings?.()
    const graphWork = liveGraphProjection(snapshot, policy ? policy.enabled && !policy.paused : true)
    const graphStatus = graphWork.status
    const failedJobs = summaryStatus.terminalFailed + extractionStatus.terminalFailed + graphStatus.terminalFailed
    const processingJobs = summaryStatus.processing + extractionStatus.processing + graphStatus.processing
    const failedJobDetails = [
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
    let topicDirectoryRevision: string | null = null
    let topicDirectoryReadError = false
    let directoryLayer: MemoryOverviewStats['layers']['directory'] | null = null
    try {
      const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(namespace, snapshot)
      const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1, { directoryMdSnapshot })
      topicDirectoryRevision = projection.data.revision
      directoryLayer = {
        chapters: projection.directoryMd.chapters.length || projection.chapters.length,
        updatedAt: projection.directoryMd.updatedAt ?? latestIso(projection.chapters.map((chapter) => chapter.updatedAt)),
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
      project: runtime.listWorkspaceProjectMetadata?.().find(project => project.namespace === namespace) ?? null,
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
  const { dailyNotesScope, defaultSearchScope } = adminScopeSettings(runtime)
  return {
    readonly: true,
    settingsWritable: true,
    sessionMemoryEnabled: runtime.sessionMemoryEnabled !== false,
    dailyNotesScope,
    defaultSearchScope,
    agentMemoryEnabled: runtime.adminAgentMemoryEnabled?.() ?? runtime.agentMemoryEnabled !== false,
    graphSettings: runtime.adminGraphSettings?.() ?? { enabled: false, paused: false, legacy: false, noticeSeen: true, everEnabled: false },
    // Semantic-recall settings are read back through the same PATCH endpoint
    // that writes them, so the panel never has to guess the effective values.
    vectorSettings: runtime.adminVectorSettings?.() ?? { embeddingUrl: '', embeddingKey: '', embeddingKeyConfigured: false, embeddingModel: '', vectorWeight: 1, embeddingMinScore: 0.3, embeddingReady: false, rerankUrl: '', rerankKey: '', rerankKeyConfigured: false, rerankModel: '', rerankReady: false },
    dataDirectory: runtime.adminDataDirectory?.() ?? null,
    pluginVersion: STRATAGATE_DSH_VERSION,
    harnessVersion: installedPackageVersion(['@deepseek-ai/dsh', '@deepseek-ai/dsh-session']),
    workspaceProjects: runtime.listWorkspaceProjectMetadata?.() ?? [],
    workspaceNamespaces: Object.fromEntries((runtime.listWorkspaceProjectMetadata?.() ?? []).map(project => [project.projectId, project.namespace])),
    projectMappingAvailable: runtime.hasWorkspaceProjectMapping?.() ?? false,
    namespaces: rows,
  }
}

async function memories(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  let namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace && url.searchParams.get('threadId') && runtime.hasWorkspaceProjectMapping?.()) {
    namespace = await runtime.resolveKnownSessionNamespace(url.searchParams.get('threadId')!) ?? ''
    if (!namespace) throw new AdminHttpError(404, 'Session workspace is not available')
  }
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
  let snapshot = blockPage?.model ?? eventModel ?? await requiredSnapshot(runtime, namespace)
  if (kind === 'blocks' && !blockPage && runtime.adminHydrateReadModel) {
    const view = recoverSnapshotView(snapshot)
    const active = url.searchParams.get('threadId')?.trim() || conversationRows(snapshot, view)[0]?.id
    const scoped = view.blocks.filter(block => block.threadId === active && !snapshot.summaryJobs.some(job => job.blockId === block.source.id && job.status === 'skipped'))
    const blocks = query ? scoped : scoped.slice(offset, offset + limit)
    snapshot = await runtime.adminHydrateReadModel(namespace, snapshot, blocks.flatMap(block => block.messages.map(message => message.id)), blocks.map(block => block.source.id))
  }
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
    const liveSurfaceStates = activeThreadId && runtime.adminThreadBlockSurfaceStates
      ? runtime.adminThreadBlockSurfaceStates(namespace, activeThreadId, pageBlocks.filter((block) => !block.virtual).map((block) => block.source))
      : new Map()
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
      const liveSurface = !block.virtual ? liveSurfaceStates.get(source.id) : undefined
      const hostCompacted = liveSurface?.hostCompacted === true
      const effectiveSurfaceLevel = hostCompacted ? undefined : liveSurface?.surfaceLevel ?? source.surfaceCurrentLevel
      const currentLevel = effectiveSurfaceLevel ?? targetLevel
      const surfaceState = hostCompacted
        ? 'host-compacted' as const
        : effectiveSurfaceLevel === undefined
          ? 'unconfirmed' as const
          : effectiveSurfaceLevel === 5
            ? 'verbatim' as const
            : 'compressed' as const
      const currentMetrics = layerTokens.find(({ level }) => level === currentLevel)
      const l5Tokens = layerTokens.find(({ level }) => level === 5)?.tokens ?? 0
      const pendingSync = runtime.adminBlockSurfaceSync?.(namespace, source.id)
      const surfaceSync = hostCompacted
        ? pendingSync ?? {
            status: 'blocked' as const,
            reason: 'host-compacted' as const,
            message: '这段对话已由 DeepSeek Harness 自动压缩，无法再切换层级。原文仍保存在记忆库中，可以让助手查找这段历史。',
          }
        : source.lastLiftedBy === 'user'
          ? pendingSync ?? (effectiveSurfaceLevel === undefined || currentLevel !== targetLevel && targetLevel === source.pointerAnchorLevel
            ? { status: 'pending' as const, reason: 'session-unloaded' as const, message: '已保存选择，打开这段对话后生效。' }
            : { status: 'applied' as const, message: '已应用，供助手后续回复参考。' })
          : null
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
        surfaceState,
        surfaceLevelKnown: !hostCompacted && effectiveSurfaceLevel !== undefined,
        hostCompacted,
        targetLevel,
        currentTokens: currentMetrics?.tokens ?? 0,
        l5Tokens,
        compressionPercent: currentMetrics?.percentOfL5 ?? (currentLevel === 5 ? 100 : 0),
        layerTokens,
        distanceFromLatest: age,
        expansionSource: source.lastLiftedAt ? source.lastLiftedBy ?? 'legacy' : null,
        surfaceSync,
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
            ? [openDshTurns.reduce((a, b) => Math.min(a, b), Infinity), openDshTurns.reduce((a, b) => Math.max(a, b), -Infinity)]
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
  let snapshot = await requiredSnapshot(runtime, namespace)
  const hydrate = async (messageIds: readonly string[], blockIds: readonly string[] = []) => {
    if (runtime.adminHydrateReadModel) snapshot = await runtime.adminHydrateReadModel(namespace, snapshot, messageIds, blockIds)
  }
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
    await hydrate([...ids])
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
    await hydrate([...ids], [block.id])
    const hydratedDisplayBlock = recoverSnapshotView(snapshot).blocks.find(item => item.id === blockId)
    const hydratedBlock = snapshot.blocks.find(item => item.id === block.id)!
    return {
      namespace,
      events: events.map((event) => eventSummary(event)),
      elements: elements.map(elementSummary),
      messages: sourceMessages(snapshot, ids),
      layers: hydratedDisplayBlock ? virtualBlockLayers(hydratedDisplayBlock) : blockLayers(hydratedBlock),
      virtual: displayBlock?.virtual ?? false,
    }
  } else {
    throw new AdminHttpError(400, 'eventId, nodeId, elementId, or blockId is required')
  }
  await hydrate([...ids])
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
  const page = receipts.slice(offset, offset + limit)
  const eventIds = new Set(page.flatMap(receipt => [...receipt.eventIds, ...snapshot.elements.filter(element => receipt.elementIds.includes(element.id)).flatMap(element => element.sourceEventIds)]))
  const ids = snapshot.events.filter(event => eventIds.has(event.id)).flatMap(event => event.sourceMessageIds)
  const hydrated = runtime.adminHydrateReadModel ? await runtime.adminHydrateReadModel(namespace, snapshot, ids) : snapshot
  return {
    namespace,
    total: receipts.length,
    offset,
    limit,
    items: page.map((receipt) => receiptSources(hydrated, receipt)),
  }
}

interface DashboardResult {
  etag: string
  notModified: boolean
  body?: unknown
}

async function dashboard(runtime: StrataGateRuntime, url: URL, ifNoneMatch: string): Promise<DashboardResult> {
  const requestedNamespace = url.searchParams.get('namespace')?.trim() ?? ''
  const threadId = url.searchParams.get('threadId')?.trim() ?? ''
  const queryKey = JSON.stringify(['offset', 'q', 'time', 'eventType', 'eventStatus', 'participant', 'timeline'].map(key => url.searchParams.get(key) ?? ''))
  const agentMemoryWeight = runtime.adminAgentMemoryRetrievalWeight?.() ?? 1
  const sessionMemoryEnabled = runtime.sessionMemoryEnabled !== false
  const { dailyNotesScope, defaultSearchScope } = adminScopeSettings(runtime)
  const etagFor = async (entries: readonly { namespace: string; revision: number }[]): Promise<string> => {
    const selectedNamespace = requestedNamespace || entries[0]?.namespace || ''
    const revisionKey = entries.map(({ namespace, revision }) => `${namespace}:${revision}`).join('|')
    const mdVersion = selectedNamespace ? (await runtime.adminTopicDirectoryMdVersion?.(selectedNamespace).catch(() => '') ?? '') : ''
    const dreamingSettings = runtime.dreamingSettings?.()
    const duplicateKey = JSON.stringify([
      entries.map(({ namespace }) => runtime.adminDuplicateRepairStatus?.(namespace) ?? null),
      entries.map(({ namespace }) => runtime.adminSurfaceSyncFingerprint?.(namespace, threadId || undefined) ?? ''),
      runtime.adminGraphSettings?.(), sessionMemoryEnabled, dailyNotesScope, defaultSearchScope, runtime.listWorkspaceProjectMetadata?.(),
      mdVersion, dreamingSettings?.autoEnabled ?? null, dreamingSettings?.disabledNamespaces ?? null,
    ])
    return `"${createHash('sha256').update(`${STRATAGATE_DSH_VERSION}\0${TOPIC_DIRECTORY_VIEW_VERSION}\0${revisionKey}\0${selectedNamespace}\0${threadId}\0${agentMemoryWeight}\0${duplicateKey}\0${queryKey}`).digest('base64url').slice(0, 24)}"`
  }
  if (ifNoneMatch && typeof runtime.adminReadNamespaceRevisions === 'function') {
    const etag = await etagFor(await runtime.adminReadNamespaceRevisions())
    if (ifNoneMatch.split(',').map(value => value.trim()).includes(etag)) return { etag, notModified: true }
  }
  const entries = typeof runtime.adminReadDashboardEntries === 'function' && !url.searchParams.get('q')?.trim()
    ? await runtime.adminReadDashboardEntries({ namespace: requestedNamespace, threadId, offset: numeric(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER), limit: 40 }, model => conversationRows(model)[0]?.id ?? null)
    : await (runtime.adminReadModelEntries ? runtime.adminReadModelEntries() : runtime.adminSnapshotEntries())
  const selected = requestedNamespace ? entries.find(({ namespace }) => namespace === requestedNamespace) : entries[0]
  // Include the plugin version so an upgraded server cannot validate an ETag
  // generated by the previous UI/server pair when the memory revision is unchanged.
  const etag = await etagFor(entries)
  if (ifNoneMatch.split(',').map((value) => value.trim()).includes(etag)) return { etag, notModified: true }

  const overviewValue = await overview(runtime, entries)
  if (!selected) {
    return { etag, notModified: false, body: { namespace: requestedNamespace || null, overview: overviewValue, data: null, processing: false } }
  }

  const snapshotRuntime = {
    adminReadModel: async (namespace: string) => namespace === selected.namespace ? selected.snapshot : null,
    adminHydrateReadModel: runtime.adminHydrateReadModel ? (namespace: string, snapshot: AdminReadModel, messageIds: readonly string[], blockIds: readonly string[]) => runtime.adminHydrateReadModel(namespace, snapshot, messageIds, blockIds) : undefined,
    adminSnapshot: async (namespace: string) => namespace === selected.namespace ? selected.snapshot : null,
    adminAgentMemoryRetrievalWeight: () => agentMemoryWeight,
    adminBlockSurfaceSync: runtime.adminBlockSurfaceSync
      ? (namespace: string, blockId: string) => runtime.adminBlockSurfaceSync(namespace, blockId)
      : undefined,
    adminThreadBlockSurfaceStates: runtime.adminThreadBlockSurfaceStates
      ? (namespace: string, activeThread: string, blocks: readonly MemoryBlock[]) => runtime.adminThreadBlockSurfaceStates(namespace, activeThread, blocks)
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
    const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(selected.namespace, selected.snapshot)
    const dreamingSchedule = await runtime.getDreamingSchedule?.(selected.namespace, selected.snapshot) ?? null
    topicDirectoryData = topicDirectoryProjection(selected.snapshot, agentMemoryWeight, {
      directoryMdSnapshot,
      dreamingSchedule,
    }).data
  } catch {
    topicDirectoryData = {
      navigationOnly: true as const,
      dreaming: dreamingStatus(selected.snapshot.memoryTopicState?.dreaming, selected.snapshot.memoryTopicState?.dreamingSnapshots ?? []),
      dreamingSchedule: await runtime.getDreamingSchedule?.(selected.namespace, selected.snapshot) ?? null,
      revision: '',
      context: '',
      directoryMd: {
        exists: false,
        migratedFromLegacy: false,
        charCount: 0,
        chapters: [],
        estimatedTokens: 0,
        targetBudget: 2_000,
        overBudget: false,
        needsReview: false,
        hiddenBlockCount: 0,
        staleRefs: [],
        filePath: null,
        updatedAt: null,
        hasBackup: false,
        backups: [],
        version: null,
      },
      warehouse: { total: 0, preview: [] },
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
        || selectedOverview?.duplicateRepair?.status === 'pending',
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

type AdminRouteHandler = (runtime: StrataGateRuntime, req: WebRequest, url: URL, res: WebResponse, path: string) => Promise<void>
type ReadOnlyRouteHandler = (runtime: StrataGateRuntime, url: URL, req: WebRequest, res: WebResponse) => Promise<void>

const ADMIN_ROUTES = new Map<string, AdminRouteHandler>([
  ['/api/stratagate/duplicates', (runtime, req, url, res) => handleDuplicates(runtime, req, url, res)],
  ['/api/stratagate/feedback', (runtime, req, url, res) => handleFeedback(runtime, req, url, res)],
  ['/api/stratagate/diagnostics', (runtime, req, url, res) => handleDiagnostics(runtime, req, url, res)],
  ['/api/stratagate/profile', (runtime, req, _url, res) => handleProfile(runtime, req, res)],
  ['/api/stratagate/graph/control', (runtime, req, url, res) => handleGraphControl(runtime, req, url, res)],
  ['/api/stratagate/settings', (runtime, req, url, res) => handleSettings(runtime, req, url, res)],
  ['/api/stratagate/models', (runtime, req, url, res) => handleModels(runtime, req, url, res)],
  ['/api/stratagate/daily', (runtime, req, url, res, path) => handleDailyNotes(runtime, path, req, url, res)],
  ['/api/stratagate/daily/note', (runtime, req, url, res, path) => handleDailyNotes(runtime, path, req, url, res)],
  ['/api/stratagate/daily/open-directory', (runtime, req, url, res, path) => handleDailyNotes(runtime, path, req, url, res)],
  ['/api/stratagate/storage/open-directory', (runtime, req, _url, res) => handleStorageOpenDirectory(runtime, req, res)],
  ['/api/stratagate/blocks/expand', async (runtime, req, url, res) => {
    if (req.method !== 'PATCH') throw new AdminHttpError(405, 'StrataGate Block expansion requires PATCH')
    sendJson(res, 200, await expandBlock(runtime, url))
  }],
  ['/api/stratagate/blocks/retry-summary', async (runtime, req, url, res) => {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate Block Summary retry requires POST')
    sendJson(res, 200, await retryBlockSummary(runtime, url))
  }],
  ['/api/stratagate/jobs/retry', async (runtime, req, url, res) => {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'StrataGate job retry requires POST')
    sendJson(res, 200, await retryJob(runtime, url))
  }],
  ['/api/stratagate/jobs/dismiss', (runtime, req, _url, res) => handleJobDismiss(runtime, req, res)],
  ['/api/stratagate/topics/retry', async (runtime, req, url, res) => {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'Topic retry requires POST')
    sendJson(res, 200, await retryTopicProjection(runtime, url))
  }],
  ['/api/stratagate/topics/open-file', async (runtime, req, url, res) => {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'Opening directory.md requires POST')
    sendJson(res, 200, await openTopicDirectoryFile(runtime, url))
  }],
  ['/api/stratagate/topics/revert-md', async (runtime, req, url, res) => {
    if (req.method !== 'POST') throw new AdminHttpError(405, 'Reverting directory.md requires POST')
    sendJson(res, 200, await revertTopicDirectoryMd(runtime, url, req))
  }],
  ['/api/stratagate/letters/note', (runtime, req, url, res) => handleLettersNote(runtime, req, url, res)],
  ['/api/stratagate/dreaming', (runtime, req, url, res) => handleDreaming(runtime, req, url, res)],
  ['/api/stratagate/import', (runtime, req, url, res) => handleImport(runtime, req, url, res)],
])

const READ_ONLY_GET_ROUTES = new Map<string, ReadOnlyRouteHandler>([
  ['/api/stratagate/turn-citations', async (runtime, url, _req, res) => {
    const sessionId = url.searchParams.get('sessionId')?.trim()
    if (!sessionId) throw new AdminHttpError(400, 'sessionId is required')
    sendJson(res, 200, { sessionId, turns: runtime.listTurnCitations(sessionId) })
  }],
  ['/api/stratagate/dashboard', async (runtime, url, req, res) => sendDashboard(res, await dashboard(runtime, url, requestHeader(req, 'if-none-match')))],
  ['/api/stratagate/overview', async (runtime, _url, _req, res) => sendJson(res, 200, await overview(runtime))],
  ['/api/stratagate/memories', async (runtime, url, _req, res) => sendJson(res, 200, await memories(runtime, url))],
  ['/api/stratagate/topics', async (runtime, url, _req, res) => sendJson(res, 200, await topicDirectory(runtime, url))],
  ['/api/stratagate/topic-events', async (runtime, url, _req, res) => sendJson(res, 200, await topicEvents(runtime, url))],
  ['/api/stratagate/sources', async (runtime, url, _req, res) => sendJson(res, 200, await sources(runtime, url))],
  ['/api/stratagate/audit', async (runtime, url, _req, res) => sendJson(res, 200, await audit(runtime, url))],
  ['/api/stratagate/agent-memories', (runtime, url, _req, res) => handleAgentMemories(runtime, url, res)],
])

export async function handleAdminRequest(runtime: StrataGateRuntime, req: WebRequest, res: WebResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/$/, '')
    const route = ADMIN_ROUTES.get(path)
    if (route) {
      await route(runtime, req, url, res, path)
      return
    }
    if (req.method !== 'GET') throw new AdminHttpError(405, 'StrataGate memory data is read-only')
    const readOnlyRoute = READ_ONLY_GET_ROUTES.get(path)
    if (!readOnlyRoute) throw new AdminHttpError(404, 'Unknown StrataGate admin route')
    await readOnlyRoute(runtime, url, req, res)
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
