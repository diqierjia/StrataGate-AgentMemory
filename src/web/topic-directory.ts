import { createHash } from 'node:crypto'
import {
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
import type { StrataGateRuntime } from '../runtime.js'
import { memoryTopicSections, memoryTopicSectionNavigation, renderMemoryDirectory, sortMemoryTopics } from '../topics.js'
import { AdminHttpError, requiredSnapshot } from './http.js'

// Invalidate cached paragraph-based views even for prerelease builds that share
// a package version and unchanged database revision.
export const TOPIC_DIRECTORY_VIEW_VERSION = 7

const TOPIC_EVENT_PAGE_LIMIT = 9

/** Rebuild the display on a clone, without opening a writer or claiming work. */
export function topicDirectoryProjection(snapshot: AdminReadModel, agentMemoryWeight: number) {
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

export async function topicDirectory(runtime: StrataGateRuntime, url: URL): Promise<unknown> {
  const namespace = url.searchParams.get('namespace')?.trim() ?? ''
  if (!namespace) throw new AdminHttpError(400, 'namespace is required')
  const snapshot = await requiredSnapshot(runtime, namespace)
  return { namespace, ...topicDirectoryProjection(snapshot, runtime.adminAgentMemoryRetrievalWeight?.() ?? 1).data }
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
