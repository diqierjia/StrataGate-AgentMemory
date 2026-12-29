import { createRequire } from 'node:module'
import { DERIVATION_MAX_ATTEMPTS, TOPIC_MAX_ATTEMPTS, buildGraphViewIndex, effectiveGraphNodeView, estimateTokens, dreamingEventVersion, dreamingPhaseActivity, memoryTopicEventFingerprint, memoryTopicMembershipSections, memoryTopicOverviewMatchesSection, renderBlock,
  dreamingEventContent, dreamingEventContentVersion, dreamingTopicVersion, DREAMING_SOURCE_PAGE_CHARACTERS,
  normalizeMemoryTopicLabel,
  type BlockLevel, type DreamingEventRollbackRecord, type DreamingRun, type EventCard, type MemoryTopic, type StrataGate } from '@diqier/stratagate'
import { memoryTopicSections, sortMemoryTopics, topicPage } from './topics.js'
import {
  computeWarehouseEvents,
  filterDirectoryMdForVisibleEvents,
  resolveVisibleDirectoryTopic,
  type TopicDirectoryMdStore,
} from './topic-directory-md.js'
import type { DailyNotes } from './daily-notes.js'
import { dailyDate } from './daily-notes.js'

export interface DreamingAction { tool: string; args: Record<string, unknown> }
/** Shared by native and detached hosts so operation semantics cannot diverge. */
export const DREAMING_DIRECTORY_GUIDANCE = `set-overview {title,entries} replaces ONLY the named section's entire overview, not the chapter. append-overview {title,entries} adds genuinely new facts only. move-events changes Event membership. After all operations, sections with no Events and their remaining overview prose are removed. Use rewrite-overview in the same operations array to retain supported facts when emptying a section.
To relocate or consolidate overview facts across sections, use rewrite-overview {titles:[all affected source and destination section names],entries:[{title,kind,text,sourceEventIds}]}. It atomically replaces ALL overview entries in the named sections; include every unique supported fact to retain, including existing destination content. Entries must name one of those sections; other sections remain untouched. Sections must already exist (move-events can create a destination first in the same operations array). For a pure move, keep the original text and citations and change its title; do not leave a duplicate or a cross-reference solely to satisfy source preservation.
Before any replacement, retrieve all existing cited Events not already supplied in full. Preserve the union of their sourceEventIds across the replacement, even when a fact moves to another selected section. When newer evidence corrects old prose, update or consolidate that prose with both old and new citations, retaining its timeline, scope, uncertainty and any still-valid details; do not keep an obsolete claim as a current fact and append another correction. Conflicting evidence is not settled merely because it is newer. Use set-overview for corrections within one section and rewrite-overview across sections. Each overview text is at most 1000 Unicode characters. On rejection, use the named Event and reason: retrieve an unread source; a foreign-chapter source cannot be authorized by reading it. Failed operations save nothing.`
const LIMIT = DREAMING_SOURCE_PAGE_CHARACTERS
function integer(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > maximum) throw new Error(`Invalid page parameter: expected an integer from 0 to ${maximum}`)
  return Number(value)
}
function page<T>(items: T[], args: Record<string, unknown>): unknown {
  const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER)
  const limit = Math.max(1, integer(args.limit, 12, 20))
  return { items: items.slice(offset, offset + limit), total: items.length, offset, remaining: Math.max(0, items.length - offset - limit), nextOffset: offset + limit < items.length ? offset + limit : null,
    contentVersion: dreamingTopicVersion(items) }
}

const DREAMING_DIRECTORY_OVERVIEW_MAX_CHAPTERS = 25
const DREAMING_DIRECTORY_OVERVIEW_MAX_CHARS = 4500
const DREAMING_SECTION_EVENTS_PREVIEW_LIMIT = 40
const DREAMING_CHANGE_PREVIEW_LIMIT = 25
const DREAMING_BLOATED_OVERVIEW_COUNT = 5
const DREAMING_BLOATED_OVERVIEW_CHARS = 1500

function isBloatedSectionOverview(overviewCount: number, overviewChars: number): boolean {
  return overviewCount >= DREAMING_BLOATED_OVERVIEW_COUNT || overviewChars >= DREAMING_BLOATED_OVERVIEW_CHARS
}

export function safeSlice(value: string, maxUnits: number): string {
  const maybeWellFormed = (value as string & { toWellFormed?: () => string }).toWellFormed
  const wellFormed = typeof maybeWellFormed === 'function' ? maybeWellFormed.call(value) : value
  if (wellFormed.length <= maxUnits) return wellFormed
  let end = maxUnits
  const last = wellFormed.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return wellFormed.slice(0, end)
}

function resolveEventByIdOrPrefix(events: readonly EventCard[], rawId: string): EventCard | undefined {
  const trimmed = rawId.trim()
  if (!trimmed) return undefined
  const exact = events.find(event => event.id === trimmed)
  if (exact) return exact
  if (trimmed.length < 8) return undefined
  const matches = events.filter(event => event.id.startsWith(trimmed))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error(`Ambiguous event id prefix ${JSON.stringify(trimmed)} (${matches.length} matches); use the full event id`)
  return undefined
}

function topicSectionHealth(topic: MemoryTopic) {
  const sections = memoryTopicSections(topic)
  const assigned = new Set(sections.flatMap(section => section.sourceEventIds))
  const unassignedCount = topic.sourceEventIds.filter(id => !assigned.has(id)).length
  return {
    unassignedCount,
    sections: sections.map(section => {
      const overviewCount = section.paragraphs.length
      const overviewChars = section.paragraphs.reduce((sum, part) => sum + Array.from(part.text).length, 0)
      return {
        title: section.title,
        eventCount: section.sourceEventIds.length,
        overviewCount,
        overviewChars,
        ...(isBloatedSectionOverview(overviewCount, overviewChars) ? { needsOverviewCondense: true } : {}),
      }
    }),
  }
}

export function buildDreamingDirectoryOverview(topics: readonly MemoryTopic[]) {
  const ordered = sortMemoryTopics(topics).map(topic => {
    const health = topicSectionHealth(topic)
    return {
      id: topic.id,
      title: topic.title,
      eventCount: topic.sourceEventIds.length,
      ...(health.unassignedCount > 0 ? { unassignedCount: health.unassignedCount } : {}),
      sections: health.sections,
    }
  })
  const version = dreamingTopicVersion(ordered)
  if (ordered.length <= DREAMING_DIRECTORY_OVERVIEW_MAX_CHAPTERS
    && JSON.stringify(ordered).length <= DREAMING_DIRECTORY_OVERVIEW_MAX_CHARS) {
    return { version, totalChapters: ordered.length, chapters: ordered }
  }
  const needsAttention = (entry: typeof ordered[number]) =>
    (entry.unassignedCount ?? 0) > 0
    || entry.sections.some(sec => sec.needsOverviewCondense === true)
  const prioritized = [
    ...ordered.filter(needsAttention),
    ...ordered.filter(entry => !needsAttention(entry)),
  ]
  const selected: typeof ordered = []
  let usedChars = 2
  for (const entry of prioritized) {
    if (selected.length >= DREAMING_DIRECTORY_OVERVIEW_MAX_CHAPTERS) break
    const size = JSON.stringify(entry).length + (selected.length ? 1 : 0)
    if (selected.length > 0 && usedChars + size > DREAMING_DIRECTORY_OVERVIEW_MAX_CHARS) break
    selected.push(entry)
    usedChars += size
  }
  const omittedChapters = ordered.length - selected.length
  return {
    version,
    totalChapters: ordered.length,
    chapters: selected,
    ...(omittedChapters > 0 ? { omittedChapters, hint: '部分章节未展示，可用 memory_list_topics(offset) 翻看其余章节。' } : {}),
  }
}

function textPage(value: unknown, args: Record<string, unknown>): { content: string; contentVersion: string; offset: number; totalCharacters: number; remainingCharacters: number; nextOffset: number | null } {
  const content = typeof value === 'string' ? value : JSON.stringify(value)
  const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER)
  const limit = Math.max(1, integer(args.limit, LIMIT, LIMIT))
  return { content: content.slice(offset, offset + limit), contentVersion: dreamingTopicVersion(content), offset, totalCharacters: content.length, remainingCharacters: Math.max(0, content.length - offset - limit), nextOffset: offset + limit < content.length ? offset + limit : null }
}
export function dreamingEvents(memory: StrataGate, run: DreamingRun): EventCard[] {
  if (run.scope === 'memory') return (run.includeAgentEvents === false ? memory.listEvents() : memory.listAllEvents())
    .filter(event => event.status !== 'forgotten' && event.status !== 'archived' && (!run.pendingAllowedEventIds || run.pendingAllowedEventIds.includes(event.id)))
  return memory.listAllEvents().filter(event => event.status !== 'forgotten' && event.status !== 'archived'
    && run.sourceVersions[event.id] === memoryTopicEventFingerprint(event))
}
export interface DreamingFailedJobItem {
  kind: 'block-summary' | 'event-extraction' | 'graph-projection' | 'topic-projection'
  id: string
  blockId?: string
  sourceEventIds?: string[]
  attempts: number
  lastError: string
  updatedAt: string
  category: 'terminal' | 'waiting' | 'deferred'
  deferral?: { version: string; reason: string }
}

export const STRATAGATE_VERSION = (() => {
  try {
    return String((createRequire(import.meta.url)('../package.json') as { version?: string }).version ?? 'unknown')
  } catch {
    return 'unknown'
  }
})()

/** Lightweight read-only list of actionable failed jobs for Dreaming inspection (zero hydration). */
export function listDreamingFailedJobs(memory: StrataGate, version = STRATAGATE_VERSION): DreamingFailedJobItem[] {
  const items: DreamingFailedJobItem[] = []
  const deferrals = memory.listFailedJobDeferrals()
  const classify = (kind: DreamingFailedJobItem['kind'], id: string, job: { attempts: number; nextRetryAt: string | null; updatedAt: string }) => {
    const deferral = deferrals[`${kind}\0${id}`]
    if (deferral && deferral.version === version && deferral.updatedAt === job.updatedAt) return { category: 'deferred' as const, deferral: { version: deferral.version, reason: deferral.reason } }
    const max = kind === 'topic-projection' ? TOPIC_MAX_ATTEMPTS : DERIVATION_MAX_ATTEMPTS
    return { category: job.attempts < max && job.nextRetryAt && Number.isFinite(Date.parse(job.nextRetryAt)) ? 'waiting' as const : 'terminal' as const }
  }
  for (const job of memory.listSummaryJobs()) {
    if (job.status !== 'failed' || job.dismissedAt) continue
    items.push({ kind: 'block-summary', id: job.blockId, blockId: job.blockId, attempts: job.attempts,
      lastError: safeSlice(job.lastError ?? '', 240), updatedAt: job.updatedAt, ...classify('block-summary', job.blockId, job) })
  }
  for (const job of memory.listExtractionJobs()) {
    if (job.status !== 'failed' || job.dismissedAt) continue
    items.push({ kind: 'event-extraction', id: job.blockId, blockId: job.blockId, attempts: job.attempts,
      lastError: safeSlice(job.lastError ?? '', 240), updatedAt: job.updatedAt, ...classify('event-extraction', job.blockId, job) })
  }
  for (const job of memory.listGraphProjectionJobs()) {
    if (job.status !== 'failed' || job.dismissedAt) continue
    items.push({ kind: 'graph-projection', id: job.id, sourceEventIds: job.sourceEventIds.slice(0, 8), attempts: job.attempts,
      lastError: safeSlice(job.lastError ?? '', 240), updatedAt: job.updatedAt, ...classify('graph-projection', job.id, job) })
  }
  return items
}

export interface DreamingDirectoryMdOrientInfo {
  exists: boolean
  version: string
  content?: string
  truncated?: boolean
  totalCharacters?: number
  remainingCharacters?: number
  nextOffset?: number
  hint?: string
  estimatedTokens: number
  targetBudget: number
  overBudget: boolean
  needsReview: boolean
  staleRefs: string[]
  chapterCount: number
  updatedAt: string | null
  warehouseTotal: number
  warehousePreview: Array<{ id: string; title: string; createdAt: string; status: EventCard['status']; summaryPreview: string; truncated?: boolean }>
}

/** Deliberately bypasses Runtime's chat evidence batches and record-use hooks. */
export async function dreamingTool(memory: StrataGate, run: DreamingRun, action: DreamingAction,
  notes?: { store: DailyNotes; namespace: string },
  directoryMd?: { store: TopicDirectoryMdStore; namespace: string }): Promise<{ result: unknown; evidenceIds: string[] }> {
  const { tool, args } = action
  const events = dreamingEvents(memory, run)
  if (tool === 'dreaming_search' && run.scope === 'memory' && args.kind === 'warehouse') {
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const warehouse = computeWarehouseEvents(events, memory.getMemoryTopicState())
      .filter((event) => !query || `${event.title} ${event.summary}`.toLowerCase().includes(query))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((event) => ({
        id: event.id,
        title: event.title,
        summary: safeSlice(event.summary, 420),
        createdAt: event.createdAt,
        status: event.status,
        scope: event.scope,
      }))
    return { result: page(warehouse, args), evidenceIds: [] }
  }
  if (tool === 'dreaming_search' && run.scope === 'memory' && args.kind === 'failed_jobs') {
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const items = listDreamingFailedJobs(memory).filter(item => (!args.status || item.category === args.status) && (!args.jobKind || item.kind === args.jobKind) && (!query
      || `${item.kind} ${item.id} ${item.lastError}`.toLowerCase().includes(query)))
    return { result: page(items, args), evidenceIds: [] }
  }
  if (tool === 'dreaming_search' && run.scope === 'memory' && args.kind === 'changes') {
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const matches = (text: string) => !query || text.toLowerCase().includes(query)
    // Use the saved discovery list, so resumed runs still expose their entire
    // change set. Full text remains available through the normal read tools.
    const changed = run.units
    if (args.changeKind === 'blocks' || args.changeKind === 'openMessages') {
      const visible = new Set(memory.dreamingMessages().map(message => message.id))
      if (args.changeKind === 'blocks') {
        const ids = new Set(changed.flatMap(unit => unit.blockIds ?? []))
        const items = memory.listBlocks().filter(block => ids.has(block.id) && block.l5Raw.some(message => visible.has(message.id)))
          .map(block => ({ id: block.id, threadId: block.threadId, createdAt: block.createdAt, turns: [block.startTurn, block.endTurn],
            ...(block.l5Raw.every(message => visible.has(message.id)) ? { title: block.l0Title, summary: block.l1Summary?.slice(0, 400) } : {}) }))
          .filter(block => matches(`${block.title ?? ''} ${block.summary ?? ''}`))
        return { result: page(items, args), evidenceIds: [] }
      }
      const ids = new Set(changed.flatMap(unit => unit.messageIds ?? []))
      const items = memory.listOpenTail().filter(message => ids.has(message.id) && visible.has(message.id) && matches(message.content))
        .map(({ id, threadId, createdAt, role }) => ({ id, threadId, createdAt, role }))
      return { result: page(items, args), evidenceIds: [] }
    }
    if (args.changeKind === 'daily') {
      const dates = [...new Set(changed.flatMap(unit => unit.noteDates ?? []))]
      return { result: page(dates.filter(matches).sort().reverse().map(date => ({ date })), args), evidenceIds: [] }
    }
    if (args.changeKind === 'experiences') {
      const ids = new Set(changed.flatMap(unit => unit.experienceIds ?? []))
      const items = memory.listExperiences(true).filter(item => ids.has(item.id) && item.status === 'needs-review'
        && matches(`${item.title} ${item.content}`))
      return { result: page(items.map(({ id, title }) => ({ id, title })), args), evidenceIds: [] }
    }
    if (args.changeKind !== undefined && args.changeKind !== 'events') throw new Error('Unknown change kind')
    const ids = new Set(changed.flatMap(unit => unit.eventIds))
    const items = events.filter(event => ids.has(event.id) && matches(`${event.title} ${event.summary}`))
    return { result: page(items.map(event => ({ id: event.id, title: event.title, summary: safeSlice(event.summary, 500) })), args), evidenceIds: [] }
  }
  const allowed = new Set(events.map(event => event.id))
  const topics = memory.listMemoryTopics([...allowed]).filter(topic => !topic.isFallback)
  const resolveTopic = async (id: unknown) => typeof id !== 'string' ? null
    : directoryMd ? resolveVisibleDirectoryTopic(directoryMd.store, directoryMd.namespace, events, topics, id)
    : topics.find(topic => topic.id === id) ?? null
  const evidenceIds: string[] = []
  if (tool === 'memory_list_topics' || (tool === 'dreaming_search' && args.kind === 'topics')) {
    const listed = topicPage(topics, events, {
      ...(typeof args.query === 'string' ? { query: args.query } : {}),
      offset: integer(args.offset, 0, Number.MAX_SAFE_INTEGER), limit: Math.max(1, integer(args.limit, 12, 20)),
    })
    if (run.scope === 'memory') {
      const byId = new Map(topics.map(t => [t.id, t]))
      return {
        result: {
          ...listed,
          topics: listed.topics.map(entry => {
            const full = byId.get(entry.id)
            if (!full) return entry
            const health = topicSectionHealth(full)
            return {
              ...entry,
              ...(health.unassignedCount > 0 ? { unassignedEventCount: health.unassignedCount } : {}),
              sections: health.sections,
            }
          }),
        },
        evidenceIds,
      }
    }
    return { result: listed, evidenceIds }
  }
  if (tool === 'memory_expand_topic' || (tool === 'dreaming_read' && args.kind === 'topic')) {
    if (typeof args.id === 'string' && args.id.startsWith('md-ch:')) {
      const chapter = await resolveTopic(args.id)
      if (!chapter || !('sections' in chapter)) throw new Error('Unknown topic')
      return { result: { ...chapter, anchorOnly: true }, evidenceIds }
    }
    const topic = topics.find(t => t.id === args.id)
    if (!topic) throw new Error('Unknown topic')
    const membershipSections = memoryTopicMembershipSections(topic)
    if (run.scope === 'memory') {
      const eventMap = new Map(events.map(e => [e.id, e]))
      const groupedSections = memoryTopicSections(topic)
      const assigned = new Set(groupedSections.flatMap(sec => sec.sourceEventIds))
      const unassignedEvents = topic.sourceEventIds
        .filter(id => !assigned.has(id))
        .map(id => {
          const card = eventMap.get(id)
          return card
            ? { id: card.id, title: card.title, status: card.status, ...(card.supersededBy ? { supersededBy: card.supersededBy } : {}), summary: safeSlice(card.summary, 260) }
            : { id }
        })
      const requestedSection = typeof args.section === 'string' && args.section.trim() ? args.section.trim() : null
      const filteredSections = requestedSection
        ? groupedSections.filter(sec => normalizeMemoryTopicLabel(sec.title) === normalizeMemoryTopicLabel(requestedSection))
        : groupedSections
      if (requestedSection && !filteredSections.length) {
        throw new Error(`Unknown section ${JSON.stringify(requestedSection)}; available sections: ${groupedSections.map(s => s.title).join(', ') || '(none)'}`)
      }
      const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER)
      const limit = Math.max(1, integer(args.limit, 8, 20))
      const pageSlice = filteredSections.slice(offset, offset + limit).map(sec => {
        const overviewCount = sec.paragraphs.length
        const overviewChars = sec.paragraphs.reduce((sum, part) => sum + Array.from(part.text).length, 0)
        return {
          title: sec.title,
          eventCount: sec.sourceEventIds.length,
          overviewCount,
          overviewChars,
          ...(isBloatedSectionOverview(overviewCount, overviewChars) ? { needsOverviewCondense: true } : {}),
          overview: sec.paragraphs.map(part => ({ kind: part.kind, text: part.text, sourceEventIds: part.sourceEventIds.slice(0, 40) })),
          events: sec.sourceEventIds.slice(0, DREAMING_SECTION_EVENTS_PREVIEW_LIMIT).map(id => {
            const card = eventMap.get(id)
            return card
              ? { id: card.id, title: card.title, status: card.status, ...(card.supersededBy ? { supersededBy: card.supersededBy } : {}), summary: safeSlice(card.summary, 220) }
              : { id }
          }),
          ...(sec.sourceEventIds.length > DREAMING_SECTION_EVENTS_PREVIEW_LIMIT
            ? { omittedEvents: sec.sourceEventIds.length - DREAMING_SECTION_EVENTS_PREVIEW_LIMIT }
            : {}),
        }
      })
      return {
        result: {
          id: topic.id,
          title: topic.title,
          description: topic.description,
          version: memory.getDreamingTopicVersion(topic.id),
          totalEvents: topic.sourceEventIds.length,
          totalSections: groupedSections.length,
          sections: {
            items: pageSlice,
            total: filteredSections.length,
            offset,
            nextOffset: offset + pageSlice.length < filteredSections.length ? offset + pageSlice.length : null,
            contentVersion: dreamingTopicVersion(groupedSections),
          },
          ...(unassignedEvents.length ? { unassignedEvents: unassignedEvents.slice(0, 40), unassignedEventsTotal: unassignedEvents.length, omittedUnassignedEvents: Math.max(0, unassignedEvents.length - 40) } : {}),
        },
        evidenceIds,
      }
    }
    return { result: { id: topic.id, title: topic.title, description: topic.description,
      sections: page(membershipSections, args), overview: page(topic.overview, args), totalEvents: topic.sourceEventIds.length }, evidenceIds }
  }
  if (tool === 'dreaming_search') {
    if (typeof args.query !== 'string') throw new Error('query is required')
    const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER)
    const limit = Math.max(1, integer(args.limit, 12, 20))
    if (args.kind === 'events') {
      const topic = args.topicId === undefined ? null : await resolveTopic(args.topicId)
      if (args.topicId !== undefined && !topic) throw new Error('Unknown topic')
      const ids = topic ? topic.sourceEventIds : [...allowed]
      const results = await memory.searchEvents(args.query, { eventIds: ids, offset, limit, trackRetrieval: false })
      const items = results.map(({ event }) => ({
        id: event.id, title: event.title, status: event.status,
        ...(event.supersededBy ? { supersededBy: event.supersededBy } : {}),
        summary: safeSlice(event.summary, 1500), scope: event.scope, temporal: event.temporal, needsFullRead: event.summary.length > 1500,
      }))
      // Search hits are navigation; source details are either in the initial batch or read explicitly.
      return { result: { items, offset, nextOffset: items.length === limit ? offset + items.length : null,
        ...(typeof args.topicId === 'string' && args.topicId.startsWith('md-ch:') ? { anchorOnly: true } : {}) }, evidenceIds }
    }
    if (args.kind === 'raw') {
      // Only expose messages actually cited by surviving frozen Event evidence.
      const hits = run.scope === 'memory'
        ? memory.searchDreamingMessages(args.query, limit + 1, offset, typeof args.threadId === 'string' ? args.threadId : undefined)
        : memory.searchRawMemory(args.query, limit + 1, { messageIds: [...new Set(events.flatMap(event => event.sourceMessageIds))], offset })
      return { result: { items: hits.slice(0, limit).map(hit => ({ blockId: hit.blockId ?? null, messageId: hit.message.id,
        threadId: hit.message.threadId ?? null, createdAt: hit.message.createdAt,
        text: safeSlice(hit.message.content, 1500), needsFullRead: hit.message.content.length > 1500 })), offset,
        nextOffset: hits.length > limit ? offset + limit : null }, evidenceIds }
    }
    if (args.kind === 'graph') {
      if (run.scope === 'memory' && !memory.graphEnabled) return { result: { items: [], note: 'Graph is disabled' }, evidenceIds }
      const hits = await memory.searchGraphNodes(args.query, Math.max(1, memory.listGraphNodes().length))
      const edges = memory.listGraphEdges()
      const graphIndex = buildGraphViewIndex(edges, events)
      return { result: page(hits.map(hit => {
        const view = effectiveGraphNodeView(hit.node, edges, events, graphIndex)
        return view ? { id: hit.node.id, name: view.node.name, sourceEventIds: view.currentFacts.flatMap(fact => fact.sourceEventIds).slice(0, 40) } : null
      }).filter(Boolean), args), evidenceIds }
    }
    if (run.scope === 'memory' && args.kind === 'experiences') {
      const items = memory.searchExperiences(args.query, limit + 1, offset, true, undefined, { includeAllSessions: true })
      return { result: { items: items.slice(0, limit).map(item => ({ id: item.id, title: item.title, scope: item.scope, status: item.status, preview: safeSlice(item.content, 500) })),
        nextOffset: items.length > limit ? offset + limit : null }, evidenceIds }
    }
    if (run.scope === 'memory' && args.kind === 'daily') {
      if (!notes) throw new Error('Daily notes are disabled')
      return { result: await notes.store.read(notes.namespace, { ...(args.query ? { query: args.query } : {}), offset }), evidenceIds }
    }
    throw new Error('Unknown search kind')
  }
  if (tool === 'dreaming_read') {
    if (run.scope === 'memory' && args.kind === 'directory') {
      if (!directoryMd) throw new Error('Markdown topic directory is unavailable')
      const snap = await directoryMd.store.ensureMigrated(directoryMd.namespace, topics, events, () => memory.seedDreamingWatermarkFromProjectedVersions())
      const filtered = filterDirectoryMdForVisibleEvents(snap.content, events)
      const warehouseTotal = computeWarehouseEvents(events, memory.getMemoryTopicState()).length
      const offset = integer(args.offset, 0, Number.MAX_SAFE_INTEGER)
      const limit = Math.max(1, integer(args.limit, 10_000, 24_000))
      const nextOffset = offset + limit < filtered.markdown.length ? offset + limit : null
      return {
        result: {
          exists: snap.exists,
          content: filtered.markdown.slice(offset, offset + limit), offset, totalCharacters: filtered.markdown.length,
          remainingCharacters: Math.max(0, filtered.markdown.length - offset - limit), nextOffset, truncated: nextOffset !== null,
          version: snap.version,
          estimatedTokens: estimateTokens(filtered.markdown),
          targetBudget: snap.targetBudget,
          overBudget: estimateTokens(filtered.markdown) > snap.targetBudget,
          needsReview: filtered.needsReview,
          staleRefs: filtered.staleRefs.slice(0, 50), staleRefsTotal: filtered.staleRefs.length, omittedStaleRefs: Math.max(0, filtered.staleRefs.length - 50),
          hiddenBlockCount: filtered.hiddenBlockCount,
          warehouseTotal,
          filePath: snap.filePath,
          updatedAt: snap.updatedAt,
          ...(filtered.needsReview
            ? { note: `有 ${filtered.hiddenBlockCount} 处引用指向已遗忘或隐藏的事件，已在视图中自动过滤；如需从文件落盘彻底清理，可直接用 dreaming_write(target:"directory", kind:"write") 写回精简后的全文。` }
            : {}),
        },
        evidenceIds,
      }
    }
    if (typeof args.id !== 'string') throw new Error('id is required')
    if (args.kind === 'event') {
      const event = resolveEventByIdOrPrefix(events, args.id)
      if (!event) throw new Error('Event unavailable or changed')
      if (run.scope === 'memory') return { result: { id: event.id, ...textPage(dreamingEventContent(event), args),
        sourceRefs: { [`event:${event.id}`]: dreamingEventVersion(event) } }, evidenceIds }
      const contentVersion = dreamingEventContentVersion(event)
      if (Number(args.offset) > 0 && run.readContentVersions?.[event.id] !== contentVersion) throw new Error('Event page version changed or not started; read from offset 0')
      const result = textPage(dreamingEventContent(event), args)
      if (result.offset === 0 && result.nextOffset === null) evidenceIds.push(event.id)
      // Multi-page reads remain navigable; explicitly acknowledge full coverage in the runner.
      return { result: { id: event.id, ...result, contentVersion }, evidenceIds }
    }
    if (args.kind === 'block') {
      const block = memory.hydrateBlock(args.id)
      if (run.scope === 'memory') {
        if (!block) throw new Error('Unknown Block')
        const visible = new Set(memory.dreamingMessages().map(message => message.id))
        const messages = block.l5Raw.filter(message => visible.has(message.id))
        if (!messages.length) throw new Error('Block has no visible messages')
        const requested = integer(args.level, 5, 5) as BlockLevel
        const level = messages.length === block.l5Raw.length ? requested : 5
        return { result: { id: block.id, level, ...textPage(level === 5 ? messages : renderBlock(block, level), args),
          ...(level === 5 ? { sourceRefs: Object.fromEntries(messages.map(message => [`message:${message.id}`, dreamingTopicVersion(message)])) } : {}) }, evidenceIds }
      }
      const sources = events.filter(event => event.sourceBlockId === args.id || event.sourceMessageIds.some(id => block?.l5Raw.some(message => message.id === id)))
      if (!block || !sources.length) throw new Error('Block has no visible source evidence')
      const level = integer(args.level, 5, 5) as BlockLevel
      // A partial/redacted source block cannot leak forgotten or out-of-run messages.
      const ids = new Set(sources.flatMap(event => event.sourceMessageIds))
      const visibleMessages = block.l5Raw.filter(message => ids.has(message.id))
      const complete = visibleMessages.length === block.l5Raw.length
      const result = textPage(complete ? renderBlock(block, level) : visibleMessages, args)
      return { result: { id: block.id, level: complete ? level : 5, redacted: !complete, ...result }, evidenceIds }
    }
    if (args.kind === 'graph_node') {
      if (run.scope === 'memory' && !memory.graphEnabled) throw new Error('Graph is disabled')
      const node = memory.listGraphNodes().find(node => node.id === args.id)
      const view = node && effectiveGraphNodeView(node, memory.listGraphEdges(), events)
      if (!view) throw new Error('Graph node unavailable')
      return { result: { id: view.node.id, ...textPage(view, args) }, evidenceIds }
    }
    if (run.scope === 'memory' && args.kind === 'message') {
      memory.hydrateMessages([args.id])
      const message = memory.dreamingMessages().find(item => item.id === args.id)
      if (!message) throw new Error('Message unavailable')
      return { result: { id: message.id, ...textPage(message, args),
        sourceRefs: { [`message:${message.id}`]: dreamingTopicVersion(message) } }, evidenceIds }
    }
    if (run.scope === 'memory' && args.kind === 'experience') {
      const item = memory.listExperiences(true).find(item => item.id === args.id)
      if (!item) throw new Error('Experience unavailable')
      return { result: { id: item.id, ...textPage(item, args),
        sourceRefs: { [`experience:${item.id}`]: dreamingTopicVersion(item) } }, evidenceIds }
    }
    if (run.scope === 'memory' && args.kind === 'daily') {
      if (!notes) throw new Error('Daily notes are disabled')
      const note = await notes.store.read(notes.namespace, { date: args.id })
      return { result: { id: args.id, ...textPage(note.content ?? '', args) }, evidenceIds }
    }
    throw new Error('Unknown read kind')
  }
  throw new Error('Unknown Dreaming tool')
}

export function dreamingPayload(
  memory: StrataGate,
  run: DreamingRun,
  timeZone = 'Asia/Shanghai',
  directoryMdInfo?: DreamingDirectoryMdOrientInfo | null,
): unknown {
  const unit = run.units[run.cursor]!
  if (run.scope === 'memory') {
    const visible = new Set(memory.dreamingMessages().map(message => message.id))
    const today = dailyDate(new Date(memory.currentTime()), timeZone)
    const batchBlockIds = new Set(unit.blockIds ?? [])
    const batchMessageIds = new Set(unit.messageIds ?? [])
    const batchEventIds = new Set(unit.eventIds)
    const batchNoteDates = new Set(unit.noteDates ?? [])
    const runBlockIds = new Set(run.units.flatMap(item => item.blockIds ?? []))
    const runMessageIds = new Set(run.units.flatMap(item => item.messageIds ?? []))
    const runEventIds = new Set(run.units.flatMap(item => item.eventIds))
    const runNoteDates = new Set(run.units.flatMap(item => item.noteDates ?? []))
    const eventPath = (event: EventCard) => ({
      id: event.id,
      title: event.title,
      status: event.status,
      createdAt: event.createdAt,
      updatedAt: event.updatedAt,
      ...(event.tags.includes('agent-recorded') ? { source: 'agent-recorded' as const } : {}),
      ...(event.sourceBlockId ? { sourceBlockId: event.sourceBlockId } : {}),
    })
    const eventOrientItem = (event: EventCard) => ({
      ...eventPath(event),
      scope: event.scope,
      summaryPreview: event.summary.slice(0, 240),
      ...(event.summary.length > 240 ? { truncated: true } : {}),
      ...(event.weight.pinned ? { pinned: true } : {}),
      ...(event.supersededBy ? { supersededBy: event.supersededBy } : {}),
      ...(event.temporal.happenedStart || event.temporal.happenedEnd || event.temporal.mentionedAt || event.temporal.status || event.temporal.originalText
        ? {
            temporal: {
              ...(event.temporal.happenedStart ? { happenedStart: event.temporal.happenedStart } : {}),
              ...(event.temporal.happenedEnd ? { happenedEnd: event.temporal.happenedEnd } : {}),
              ...(event.temporal.mentionedAt ? { mentionedAt: event.temporal.mentionedAt } : {}),
              ...(event.temporal.status ? { status: event.temporal.status } : {}),
              ...(event.temporal.originalText ? { originalText: event.temporal.originalText } : {}),
            },
          }
        : {}),
    })
    const blockPath = (block: ReturnType<StrataGate['listBlocks']>[number]) => ({
      id: block.id,
      threadId: block.threadId,
      createdAt: block.createdAt,
      turns: [block.startTurn, block.endTurn] as const,
      ...(block.l5Raw.every(message => visible.has(message.id)) ? { title: block.l0Title } : {}),
    })
    const visibleEvents = dreamingEvents(memory, run)
    const recentSessionMap = new Map<string, { threadId: string; blockCount: number; openMessageCount: number; latestAt: string; sampleTitle?: string }>()
    for (const block of memory.listBlocks()) {
      if (!block.l5Raw.some(message => visible.has(message.id))) continue;
      const key = block.threadId ?? '(default)'
      const prev = recentSessionMap.get(key)
      const fullVisible = block.l5Raw.every(message => visible.has(message.id))
      if (!prev) {
        recentSessionMap.set(key, {
          threadId: key,
          blockCount: 1,
          openMessageCount: 0,
          latestAt: block.createdAt,
          ...(fullVisible && block.l0Title ? { sampleTitle: block.l0Title } : {}),
        })
      } else {
        prev.blockCount++
        if (block.createdAt > prev.latestAt) {
          prev.latestAt = block.createdAt
          if (fullVisible && block.l0Title) prev.sampleTitle = block.l0Title
        }
      }
    }
    for (const message of memory.listOpenTail()) {
      if (!visible.has(message.id)) continue
      const key = message.threadId ?? '(default)'
      const prev = recentSessionMap.get(key)
      if (!prev) {
        recentSessionMap.set(key, { threadId: key, blockCount: 0, openMessageCount: 1, latestAt: message.createdAt })
      } else {
        prev.openMessageCount++
        if (message.createdAt > prev.latestAt) prev.latestAt = message.createdAt
      }
    }
    const recentSessions = [...recentSessionMap.values()]
      .sort((left, right) => right.latestAt.localeCompare(left.latestAt))
      .slice(0, 15)
    const sameDay = (iso: string) => {
      const time = Date.parse(iso)
      return Number.isFinite(time) && dailyDate(new Date(time), timeZone) === today
    }
    const otherEvents = visibleEvents
      .filter(event => !batchEventIds.has(event.id) && (
        runEventIds.has(event.id)
        || sameDay(event.createdAt)
        || sameDay(event.updatedAt)
        || (event.sourceBlockId !== undefined && batchBlockIds.has(event.sourceBlockId))
        || event.sourceMessageIds.some(id => batchMessageIds.has(id))
      ))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))
      .slice(0, 30)
      .map(eventPath)
    const otherBlocks = memory.listBlocks()
      .filter(block => !batchBlockIds.has(block.id)
        && block.l5Raw.some(message => visible.has(message.id))
        && (runBlockIds.has(block.id) || sameDay(block.createdAt)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(0, 20)
      .map(blockPath)
    const otherOpenMessages = memory.listOpenTail()
      .filter(message => !batchMessageIds.has(message.id)
        && visible.has(message.id)
        && (runMessageIds.has(message.id) || sameDay(message.createdAt)))
      .slice(0, 20)
      .map(({ id, threadId, createdAt, role }) => ({ id, threadId, createdAt, role }))
    const otherNoteDates = [...runNoteDates].filter(date => !batchNoteDates.has(date))
    const todayAndChanged = {
      ...(otherEvents.length ? { events: otherEvents } : {}),
      ...(otherBlocks.length ? { blocks: otherBlocks } : {}),
      ...(otherOpenMessages.length ? { openMessages: otherOpenMessages } : {}),
      ...(otherNoteDates.length ? { noteDates: otherNoteDates } : {}),
    }
    const visibleTopics = memory.listMemoryTopics(visibleEvents.map(event => event.id)).filter(topic => !topic.isFallback)
    const directoryOverview = !directoryMdInfo?.exists && visibleTopics.length ? buildDreamingDirectoryOverview(visibleTopics) : null
    const externalImportBlockIds = new Set(
      memory.listBlocks()
        .filter(block => block.threadId?.startsWith('external-import:') || block.l0Tags?.includes('external-memory-import'))
        .map(block => block.id),
    )
    const batchEvents = visibleEvents.filter(event => batchEventIds.has(event.id)).sort((a, b) => Number(sameDay(b.createdAt)) - Number(sameDay(a.createdAt)) || b.createdAt.localeCompare(a.createdAt))
    const externalImportCount = externalImportBlockIds.size
      ? batchEvents.filter(event => (event.sourceBlockId !== undefined && externalImportBlockIds.has(event.sourceBlockId))
        || (event.sourceBlockIds?.some(id => externalImportBlockIds.has(id)) ?? false)).length
      : 0
    const existingExperiences = memory.listExperiences(true).filter(item => item.status === 'active' || item.status === 'needs-review')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return {
      existingExperiences: existingExperiences.slice(0, 40).map(item => ({ id: item.id, title: item.title, scope: item.scope, status: item.status, contentPreview: safeSlice(item.content, 120) })),
      ...(existingExperiences.length > 40 ? { existingExperiencesTotal: existingExperiences.length } : {}),
      scope: 'memory', phase: run.phase ?? 'orient', trigger: run.trigger,
      currentDate: today, timeZone,
      recentSessions,
      blocks: memory.listBlocks().filter(block => unit.blockIds?.includes(block.id) && block.l5Raw.some(message => visible.has(message.id))).slice(0, DREAMING_CHANGE_PREVIEW_LIMIT).map(block => ({
        id: block.id, threadId: block.threadId, createdAt: block.createdAt, turns: [block.startTurn, block.endTurn],
        ...(block.l5Raw.every(message => visible.has(message.id)) ? { title: block.l0Title, summary: block.l1Summary?.slice(0, 400) } : {}),
      })),
      openMessages: memory.listOpenTail().filter(message => visible.has(message.id) && unit.messageIds?.includes(message.id)).slice(0, DREAMING_CHANGE_PREVIEW_LIMIT)
        .map(({ id, threadId, createdAt, role }) => ({ id, threadId, createdAt, role })),
      changeCounts: { blocks: batchBlockIds.size, openMessages: batchMessageIds.size, events: batchEventIds.size, daily: batchNoteDates.size, experiences: unit.experienceIds?.length ?? 0 },
      events: batchEvents.slice(0, DREAMING_CHANGE_PREVIEW_LIMIT).map(eventOrientItem),
      eventsRemaining: Math.max(0, batchEvents.length - DREAMING_CHANGE_PREVIEW_LIMIT),
      ...(externalImportCount > 0 ? { externalImportSummary: { count: externalImportCount, previewed: Math.min(externalImportCount, DREAMING_CHANGE_PREVIEW_LIMIT) } } : {}),
      experiencesToReview: unit.experienceIds?.length ? memory.listExperiences(true)
        .filter(item => item.status === 'needs-review' && unit.experienceIds?.includes(item.id))
        .slice(0, DREAMING_CHANGE_PREVIEW_LIMIT).map(({ id, title }) => ({ id, title })) : [],
      noteDates: (unit.noteDates ?? []).slice(0, DREAMING_CHANGE_PREVIEW_LIMIT), graphEnabled: memory.graphEnabled,
      ...(directoryMdInfo
        ? {
            directoryMd: {
              exists: directoryMdInfo.exists,
              version: directoryMdInfo.version,
              ...(directoryMdInfo.content !== undefined ? { content: directoryMdInfo.content } : {}),
              ...(directoryMdInfo.truncated ? { truncated: true, totalCharacters: directoryMdInfo.totalCharacters, remainingCharacters: directoryMdInfo.remainingCharacters, nextOffset: directoryMdInfo.nextOffset, hint: directoryMdInfo.hint } : {}),
              estimatedTokens: directoryMdInfo.estimatedTokens,
              targetBudget: directoryMdInfo.targetBudget,
              overBudget: directoryMdInfo.overBudget,
              needsReview: directoryMdInfo.needsReview,
              staleRefs: directoryMdInfo.staleRefs.slice(0, 50), staleRefsTotal: directoryMdInfo.staleRefs.length, omittedStaleRefs: Math.max(0, directoryMdInfo.staleRefs.length - 50),
              chapterCount: directoryMdInfo.chapterCount,
              updatedAt: directoryMdInfo.updatedAt,
            },
            warehouse: {
              total: directoryMdInfo.warehouseTotal,
              preview: directoryMdInfo.warehousePreview,
              remaining: Math.max(0, directoryMdInfo.warehouseTotal - directoryMdInfo.warehousePreview.length),
            },
          }
        : {}),
      ...(directoryOverview ? { directoryOverview } : {}),
      ...(Object.keys(todayAndChanged).length ? { todayAndChanged } : {}),
      ...(() => {
        const all = listDreamingFailedJobs(memory)
        const terminal = all.filter(job => job.category === 'terminal').sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        const groups = [...new Set(terminal.map(job => job.kind))].map(kind => terminal.filter(job => job.kind === kind))
        const preview: DreamingFailedJobItem[] = []
        while (preview.length < DREAMING_CHANGE_PREVIEW_LIMIT && groups.some(group => group.length)) {
          for (const group of groups) { const job = group.shift(); if (job && preview.length < DREAMING_CHANGE_PREVIEW_LIMIT) preview.push(job) }
        }
        const waiting = all.filter(job => job.category === 'waiting').length
        const deferred = all.filter(job => job.category === 'deferred').length
        return { ...(terminal.length ? { failedJobs: preview, failedJobsCount: terminal.length } : {}),
          ...(waiting ? { waitingFailedJobs: `${waiting} 条等待后台自动重试；可用 dreaming_search(kind:"failed_jobs", status:"waiting") 查看。` } : {}),
          ...(deferred ? { deferredFailedJobs: `${deferred} 条疑似程序问题已在当前版本记录，无需重复排查；可用 dreaming_search(kind:"failed_jobs", status:"deferred") 查看。` } : {}) }
      })(),
      lastWriteFailure: run.lastWriteFailure ? { error: run.lastWriteFailure.error } : null,
      savedChanges: run.changedBatches,
    }
  }
  const topic = memory.getMemoryTopic(unit.topicId)
  const events = dreamingEvents(memory, run).filter(event => unit.eventIds.includes(event.id)).map(event =>
    dreamingEventContent(event).length <= LIMIT ? event : { id: event.id, title: event.title, needsFullRead: true,
      nextReadOffset: Math.max(0, run.readOffsets[event.id] ?? 0), readComplete: run.readOffsets[event.id] === -1 })
  const sections = topic ? memoryTopicMembershipSections(topic) : []
  const relevantTitles = sections.filter(section => section.sourceEventIds.some(id => unit.eventIds.includes(id))).map(section => section.title)
  const relevantOverview = (topic?.overview ?? []).map((entry, offset) => ({ ...entry, offset }))
    .filter(entry => memoryTopicOverviewMatchesSection(entry, relevantTitles))
  const directoryReadProgress = topic ? Object.fromEntries(([['sections', sections], ['overview', topic.overview]] as const).map(([field, items]) => {
    const saved = run.directoryReads?.[JSON.stringify([topic.id, field])]
    const indices = saved?.contentVersion === dreamingTopicVersion(items) ? saved.indices : []
    const seen = new Set(indices)
    return [field, { total: items.length, readCount: indices.length, complete: indices.length === items.length,
      readRanges: indices.reduce<Array<[number, number]>>((ranges, index) => {
        const last = ranges.at(-1)
        if (last && last[1] === index) last[1]++
        else ranges.push([index, index + 1])
        return ranges
      }, []), nextUnreadOffset: items.findIndex((_, index) => !seen.has(index)) < 0 ? null : items.findIndex((_, index) => !seen.has(index)) }]
  })) : {}
  return { scope: run.scope, policyVersion: run.policyVersion, completedBatches: run.cursor, totalBatches: run.units.length,
    currentTopic: topic ? { id: topic.id, title: topic.title, description: topic.description,
      sections: sections.slice(0, 20).map(section => ({ title: section.title, totalEvents: section.sourceEventIds.length,
        batchEventIds: section.sourceEventIds.filter(id => unit.eventIds.includes(id)) })), totalSections: sections.length,
      existingOverview: { items: relevantOverview, totalRelevant: relevantOverview.length, omittedOffsets: [] } } : null,
    events, directoryReadProgress, lastWriteFailure: run.lastWriteFailure ?? null,
    retrievedEvidenceIds: Object.keys(run.evidenceVersions).slice(-100), totalRetrievedEvidence: Object.keys(run.evidenceVersions).length,
    recentTools: run.trace }
}
export function dreamingEstimatedTokens(payload: unknown, action: DreamingAction): number {
  // Explicitly an estimate, not provider billing or a monetary price.
  return estimateTokens(JSON.stringify(payload)) + estimateTokens(JSON.stringify(action))
}

export function enrichDreamingChanges(
  changes: DreamingRun['changes'],
  runId: string,
  snapshots: readonly DreamingEventRollbackRecord[] = [],
) {
  const base = changes ?? { editedEvents: 0, deletedEvents: 0, experiences: 0, items: [] }
  const byChange = new Map(snapshots.filter(item => item.runId === runId).map(item => [item.changeId, item]))
  const items = (base.items ?? []).map(item => {
    if (!item.changeId) return { ...item, runId: item.runId ?? runId }
    const snap = byChange.get(item.changeId)
    if (!snap) return { ...item, runId: item.runId ?? runId, canRevert: false }
    return {
      ...item,
      runId,
      action: item.action ?? snap.action,
      canRevert: !snap.revertedAt,
      revertedAt: snap.revertedAt ?? null,
    }
  })
  return { ...base, items }
}

export function dreamingStatus(run?: DreamingRun, snapshots: readonly DreamingEventRollbackRecord[] = []): unknown {
  if (!run) return null
  const interrupted = ['running', 'pausing'].includes(run.status) && !!run.leaseUntil && Date.parse(run.leaseUntil) <= Date.now()
  const legacyBoundary = run.status === 'paused' && run.tokenLimit != null && /消耗边界/.test(run.reason ?? '')
  const phase = run.scope === 'memory' ? (run.phase ?? (run.status === 'completed' ? 'prune' : 'orient')) : null
  return { id: run.id, sessionId: run.sessionId ?? null, status: interrupted ? 'paused' : run.status, scope: run.scope,
    phase, pauseReason: run.pauseReason,
    activity: interrupted || run.status === 'paused'
      ? run.scope === 'memory' ? '已暂停，进度已保存'
        : run.replanRequired ? '需要重新开始；后台目录整理等待本轮终止' : '已暂停；后台目录整理等待本轮继续或终止'
      : (run.activity || (phase ? dreamingPhaseActivity(phase) : '')),
    reason: interrupted ? '上次运行已中断，可以继续' : legacyBoundary ? '上次整理已暂停，可以继续；已完成的修改已保存。' : run.reason,
    waitingForProjection: !!run.waitingForProjection, replanRequired: !!run.replanRequired,
    completed: run.cursor, total: run.units.length, changedBatches: run.changedBatches, calls: run.calls,
    estimatedTokens: run.estimatedTokens,
    failedJobRecovery: run.failedJobRecovery ?? null,
    changes: enrichDreamingChanges(run.changes, run.id, snapshots),
    letter: run.letter ?? null,
    updatedAt: run.updatedAt }
}
