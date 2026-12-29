import { createHash } from 'node:crypto'
import {
  estimateTokens,
  MEMORY_TOPIC_PROJECTOR_VERSION,
  MemoryTopicDirectory,
  memoryTopicEventFingerprint,
  memoryTopicUnfinishedJobEventIds,
  TOPIC_MAX_ATTEMPTS,
  safeTopicDiagnostics,
  type AdminReadModel,
  type EventCard,
} from '@diqier/stratagate'
import { dreamingStatus } from '../dreaming.js'
import type { DreamingScheduleInfo, StrataGateRuntime } from '../runtime.js'
import {
  TOPIC_DIRECTORY_MD_TOKEN_BUDGET,
  computeWarehouseEvents,
  createEventRefIndex,
  directoryMdVersion,
  exportLegacyTopicsToDirectoryMd,
  filterDirectoryMdForVisibleEvents,
  parseTopicDirectoryMd,
  type TopicDirectoryMdSnapshot,
} from '../topic-directory-md.js'
import {
  memoryTopicSections,
  memoryTopicSectionNavigation,
  renderDirectoryMdContext,
  sortMemoryTopics,
} from '../topics.js'
import { AdminHttpError, readJsonBody, requiredSnapshot, type WebRequest } from './http.js'

// Invalidate cached views even for prerelease builds that share
// a package version and unchanged database revision.
export const TOPIC_DIRECTORY_VIEW_VERSION = 9

const TOPIC_EVENT_PAGE_LIMIT = 9

export interface TopicDirectoryProjectionOptions {
  directoryMdSnapshot?: TopicDirectoryMdSnapshot | null
  dreamingSchedule?: DreamingScheduleInfo | null
}

/** Rebuild the display on a clone, without opening a writer or claiming work. */
export function topicDirectoryProjection(
  snapshot: AdminReadModel,
  agentMemoryWeight: number,
  options: TopicDirectoryProjectionOptions = {},
) {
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
    for (const topic of new MemoryTopicDirectory().list(visibleEvents.filter(({ id }) => !assigned.has(id)))) topics.push(topic)
  }
  topics = sortMemoryTopics(topics)
  const chapters = topics.filter((topic) => !topic.isFallback)
  const warehouse = computeWarehouseEvents(visibleEvents, state)
  const pending = warehouse
  const versions = new Map(visibleEvents.map((event) => [event.id, memoryTopicEventFingerprint(event)]))

  const mdSnap = options.directoryMdSnapshot ?? null
  const rawMdContent = mdSnap
    ? mdSnap.content
    : exportLegacyTopicsToDirectoryMd(chapters, visibleEvents)
  const refIndex = createEventRefIndex(visibleEvents)
  const filteredMd = filterDirectoryMdForVisibleEvents(rawMdContent, visibleEvents, refIndex)
  const parsedMd = parseTopicDirectoryMd(filteredMd.markdown, visibleEvents, refIndex)
  const mdEstimatedTokens = estimateTokens(filteredMd.markdown)
  const mdTargetBudget = mdSnap?.targetBudget ?? TOPIC_DIRECTORY_MD_TOKEN_BUDGET
  const mdVersion = mdSnap?.version ?? (filteredMd.markdown ? directoryMdVersion(filteredMd.markdown) : null)

  const publicDirectoryMd = {
    exists: Boolean(mdSnap?.exists || parsedMd.chapters.length > 0),
    migratedFromLegacy: Boolean(mdSnap?.migratedFromLegacy || (!mdSnap && parsedMd.chapters.length > 0)),
    charCount: filteredMd.markdown.length,
    chapters: parsedMd.chapters.map((chapter) => ({
      id: chapter.id,
      title: chapter.title,
      description: chapter.description,
      citationCount: chapter.sourceEventIds.length,
      sections: chapter.sections.map((section) => ({
        key: section.key,
        title: section.title,
        citationCount: section.citations.length,
        blocks: section.blocks.map(({ rawText: _rawText, citations: _citations, ...block }) => block),
        citations: section.citations,
      })),
    })),
    estimatedTokens: mdEstimatedTokens,
    targetBudget: mdTargetBudget,
    overBudget: mdEstimatedTokens > mdTargetBudget,
    needsReview: filteredMd.needsReview,
    hiddenBlockCount: filteredMd.hiddenBlockCount,
    staleRefs: filteredMd.staleRefs,
    filePath: mdSnap?.filePath ?? null,
    updatedAt: mdSnap?.updatedAt ?? null,
    hasBackup: Boolean(mdSnap?.hasBackup),
    backups: mdSnap?.backups ?? [],
    version: mdVersion,
  }
  const directoryMd = {
    ...publicDirectoryMd,
    chapters: parsedMd.chapters,
  }

  // Retain failure list only for backward-compatible retry lookup if an explicit
  // jobId is queried; legacy topicProjector bootstrap banner is retired (null).
  const frozen = state.bootstrap?.projectorVersion === MEMORY_TOPIC_PROJECTOR_VERSION ? state.bootstrap : null
  const relationKey = (topicId: string | undefined, id: string, version: string) => JSON.stringify([topicId ?? null, id, version])
  const backfillRelations = Object.entries(state.sectionBackfill ?? {}).flatMap(([topicId, pendingItems]) =>
    Object.entries(pendingItems).filter(([id, version]) => versions.get(id) === version)
      .map(([id, version]) => ({ topicId, id, version })))
  const budgetedVersions = { ...(frozen?.sourceVersions ?? {}), ...state.rebuildVersions }
  const history = frozen ? Object.entries(budgetedVersions)
    .filter(([id, version]) => versions.get(id) === version) : []
  const ordinaryOutstanding = history.filter(([id, version]) => state.projectedVersions[id] !== version)
  const outstandingWork = new Set([...ordinaryOutstanding.map(([id, version]) => relationKey(undefined, id, version)),
    ...backfillRelations.map(({ topicId, id, version }) => relationKey(topicId, id, version))])
  const failures = state.jobs.flatMap((job) => {
    if (job.superseded || job.projectorVersion !== MEMORY_TOPIC_PROJECTOR_VERSION
      || job.status !== 'failed' || (job.attempts < TOPIC_MAX_ATTEMPTS && job.nextRetryAt !== null)
      || !Object.entries({ ...job.sourceVersions, ...job.dependencyVersions })
        .every(([id, version]) => versions.get(id) === version)) return []
    const diagnostics = safeTopicDiagnostics(job.diagnostics)
    const ids = memoryTopicUnfinishedJobEventIds(job, state, versions).filter((id) =>
      outstandingWork.has(relationKey(job.sectionBackfillTopicId, id, job.sourceVersions[id]!)))
    return ids.length > 0 ? [{
      jobId: job.id, eventIds: ids, attempts: job.attempts,
      diagnostics,
      lastError: diagnostics
        ? `${diagnostics.category}: ${diagnostics.reason}`
        : ['timeout', 'source-changed', 'invalid-output', 'worker-failed'].includes(job.lastError ?? '')
        ? job.lastError : 'worker-failed',
      updatedAt: job.updatedAt,
    }] : []
  })

  const revision = createHash('sha256').update(JSON.stringify({
    viewVersion: TOPIC_DIRECTORY_VIEW_VERSION,
    mdVersion,
    topics: chapters,
    warehouse: warehouse.map(({ id }) => id),
    versions: [...versions].sort(([left], [right]) => left.localeCompare(right)),
    agentMemoryWeight,
  })).digest('hex')

  return {
    visibleEvents,
    pending,
    warehouse,
    chapters,
    directoryMd,
    failures,
    data: {
      navigationOnly: true as const,
      dreaming: dreamingStatus(snapshot.memoryTopicState?.dreaming, snapshot.memoryTopicState?.dreamingSnapshots ?? []),
      dreamingSchedule: options.dreamingSchedule ?? null,
      revision,
      context: renderDirectoryMdContext(filteredMd.markdown, warehouse),
      directoryMd: publicDirectoryMd,
      warehouse: {
        total: warehouse.length,
        preview: warehouse.slice(0, 5).map((event) => ({
          id: event.id,
          title: event.title,
          createdAt: event.createdAt,
          updatedAt: event.updatedAt,
          status: event.status,
        })),
      },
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
      pending: { total: warehouse.length },
      bootstrap: null,
    },
  }
}

export async function topicDirectory(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(namespace, snapshot)
  const dreamingSchedule = await runtime.getDreamingSchedule?.(namespace, snapshot) ?? null
  return {
    namespace,
    ...topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1, {
      directoryMdSnapshot,
      dreamingSchedule,
    }).data,
  }
}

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
export async function topicEvents(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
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
  const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(namespace, snapshot)
  const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1, { directoryMdSnapshot })
  const { data } = projection
  if (expectedRevision !== null && expectedRevision !== data.revision) {
    throw new AdminHttpError(409, 'Memory directory changed; reload the directory before reading more Events', {
      code: 'directory-changed', revision: data.revision,
    })
  }
  let ids: string[]
  if (topicId === 'pending') {
    if (sectionKey === null) ids = projection.warehouse.map(({ id }) => id)
    else if (sectionKey.startsWith('failure:')) {
      const failure = projection.failures.find(({ jobId }) => jobId === sectionKey.slice('failure:'.length))
      if (!failure) throw new AdminHttpError(404, 'Unknown or unavailable Topic failure')
      ids = failure.eventIds
    } else throw new AdminHttpError(404, 'Unknown or unavailable pending Topic section')
  } else if (topicId.startsWith('md-ch:')) {
    const chapter = projection.directoryMd.chapters.find(({ id }) => id === topicId)
    if (!chapter) throw new AdminHttpError(404, 'Unknown or unavailable memory topic')
    if (sectionKey === null) ids = chapter.sourceEventIds
    else {
      const section = chapter.sections.find((candidate) => candidate.key === sectionKey)
      if (!section) throw new AdminHttpError(404, 'Unknown or unavailable memory topic section')
      ids = section.sourceEventIds
    }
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

export function eventTopicContext(snapshot: AdminReadModel, eventId: string, agentMemoryWeight: number) {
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

export async function retryTopicProjection(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  const jobId = url.searchParams.get('jobId')?.trim() ?? ''
  const expectedRevision = url.searchParams.get('expectedRevision')?.trim() ?? ''
  if (!namespace || !jobId || !expectedRevision) throw new AdminHttpError(400, 'namespace, jobId and expectedRevision are required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(namespace, snapshot)
  const projection = topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight(), { directoryMdSnapshot })
  if (projection.data.revision !== expectedRevision) throw new AdminHttpError(409, '目录已更新，请重新读取后重试', { code: 'directory-changed' })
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

export async function openTopicDirectoryFile(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  await requiredSnapshot(runtime, namespace)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  timer.unref?.()
  try {
    return await runtime.adminOpenTopicDirectoryFile(namespace, controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

export async function revertTopicDirectoryMd(runtime: StrataGateRuntime, url: URL, req: WebRequest): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  await requiredSnapshot(runtime, namespace)
  let snapshotId = url.searchParams.get('snapshotId')?.trim() || undefined
  if (!snapshotId) {
    try {
      const body = await readJsonBody(req, {
        limit: 4096,
        tooLargeMessage: 'Request body too large',
        invalidJsonMessage: 'Invalid JSON',
        invalidObjectMessage: 'Invalid request body',
      })
      if (typeof body.snapshotId === 'string' && body.snapshotId.trim()) snapshotId = body.snapshotId.trim()
    } catch { /* Empty body reverts latest snapshot. */ }
  }
  const reverted = await runtime.adminRevertTopicDirectoryMd(namespace, snapshotId)
  const snapshot = await requiredSnapshot(runtime, namespace)
  const directoryMdSnapshot = await runtime.adminReadTopicDirectoryMd?.(namespace, snapshot)
  const dreamingSchedule = await runtime.getDreamingSchedule?.(namespace, snapshot) ?? null
  return {
    namespace,
    reverted,
    topicDirectory: topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1, {
      directoryMdSnapshot,
      dreamingSchedule,
    }).data,
  }
}
