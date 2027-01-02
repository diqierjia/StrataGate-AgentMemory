import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  estimateTokens,
  isEventWatermarkSatisfied,
  normalizeMemoryTopicLabel,
  type EventCard,
  type MemoryTopic,
  type MemoryTopicState,
} from '@diqier/stratagate'
import { containsCredentials } from './diagnostics.js'
import { memoryTopicSections, sortMemoryTopics } from './topics.js'

export const TOPIC_DIRECTORY_MD_TOKEN_BUDGET = 2_000
const TOPIC_DIRECTORY_MD_HARD_MAX_CHARS = 200_000
const TOPIC_DIRECTORY_MD_MAX_BACKUPS = 20
const EVENT_REF_PATTERN = /\[?(evt_[A-Za-z0-9_-]{8,})\]?/g

const queues = new Map<string, Promise<unknown>>()
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

export interface TopicDirectoryMdBackup {
  id: string
  createdAt: string
  reason: string
  size: number
  version: string
}

export interface TopicDirectoryMdSnapshot {
  content: string
  exists: boolean
  version: string | null
  estimatedTokens: number
  targetBudget: number
  overBudget: boolean
  filePath: string | null
  updatedAt: string | null
  hasBackup: boolean
  backups: TopicDirectoryMdBackup[]
  migratedFromLegacy?: boolean
}

export interface TopicDirectoryMdWriteArgs {
  kind: 'edit' | 'write'
  content: string
  old_text?: string
  expectedVersion?: string | null
  reason?: string
}

export interface TopicDirectoryMdWriteResult {
  saved: true
  operation: 'edit' | 'write'
  version: string
  snapshotId: string | null
  estimatedTokens: number
  targetBudget: number
  overBudget: boolean
  filePath: string | null
  note: string
}

export class TopicDirectoryMdConflictError extends Error {
  constructor(public readonly code: 'VERSION_CONFLICT' | 'OLD_TEXT_NOT_FOUND' | 'OLD_TEXT_AMBIGUOUS',
    public readonly currentVersion: string | null, public readonly matchCount?: number) {
    super(code === 'VERSION_CONFLICT' ? `directory.md 已被外部更新（当前版本 ${currentVersion ?? '空'}），请合并后重试。`
      : code === 'OLD_TEXT_NOT_FOUND' ? '未保存：old_text 未匹配，请核对后重试。'
      : `未保存：old_text 匹配到 ${matchCount} 处，请补充上下文。`)
    this.name = 'TopicDirectoryMdConflictError'
  }
}

export interface EventRefResolution {
  status: 'matched' | 'missing' | 'ambiguous'
  event?: EventCard
  matches?: EventCard[]
}

export interface DirectoryMdFilterResult {
  markdown: string
  needsReview: boolean
  hiddenBlockCount: number
  staleRefs: string[]
  visibleEventIds: string[]
}

export interface DirectoryMdCitation {
  index: number
  rawRef: string
  eventId: string
  title: string
  summary: string
  createdAt: string
  updatedAt: string
  status: EventCard['status']
}

export interface DirectoryMdBlock {
  kind: 'heading' | 'paragraph' | 'list-item' | 'quote'
  level?: number
  rawText: string
  displayText: string
  citations: DirectoryMdCitation[]
}

export interface DirectoryMdSection {
  key: string
  title: string
  blocks: DirectoryMdBlock[]
  citations: DirectoryMdCitation[]
  sourceEventIds: string[]
}

export interface DirectoryMdChapter {
  id: string
  title: string
  description: string
  sections: DirectoryMdSection[]
  sourceEventIds: string[]
}

export interface ParsedTopicDirectoryMd {
  chapters: DirectoryMdChapter[]
  allCitedEventIds: string[]
}

/** Resolve only chapters visible to the caller; legacy IDs retain their old meaning. */
export async function resolveVisibleDirectoryTopic(store: TopicDirectoryMdStore, namespace: string,
  events: readonly EventCard[], legacy: readonly MemoryTopic[], id: string): Promise<DirectoryMdChapter | MemoryTopic | null> {
  if (!id.startsWith('md-ch:')) return legacy.find(topic => topic.id === id) ?? null
  const snapshot = await store.readOrPreview(namespace, legacy.filter(topic => !topic.isFallback), events)
  const filtered = filterDirectoryMdForVisibleEvents(snapshot.content, events)
  return parseTopicDirectoryMd(filtered.markdown, events).chapters.find(chapter => chapter.id === id) ?? null
}

export function directoryMdVersion(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface EventRefIndex {
  exact: Map<string, EventCard>
  byPrefix8: Map<string, EventCard[]>
}

export function createEventRefIndex(events: readonly EventCard[]): EventRefIndex {
  const exact = new Map<string, EventCard>()
  const byPrefix8 = new Map<string, EventCard[]>()
  for (const event of events) {
    if (!exact.has(event.id)) exact.set(event.id, event)
    const prefix = event.id.slice(0, 8)
    const bucket = byPrefix8.get(prefix)
    if (bucket) bucket.push(event)
    else byPrefix8.set(prefix, [event])
  }
  return { exact, byPrefix8 }
}

export function resolveEventByIdOrShortPrefix(
  events: readonly EventCard[] | EventRefIndex,
  rawRef: string,
): EventRefResolution {
  const trimmed = rawRef.trim().replace(/^\[|\]$/g, '')
  if (!trimmed) return { status: 'missing' }
  const index = Array.isArray(events) ? null : events as EventRefIndex
  const exact = index ? index.exact.get(trimmed) : (events as readonly EventCard[]).find((event) => event.id === trimmed)
  if (exact) return { status: 'matched', event: exact }
  if (trimmed.length < 8) return { status: 'missing' }
  const matches = (index ? index.byPrefix8.get(trimmed.slice(0, 8)) ?? [] : events as readonly EventCard[]).filter((event) => event.id.startsWith(trimmed))
  if (matches.length === 1) return { status: 'matched', event: matches[0]! }
  if (matches.length > 1) return { status: 'ambiguous', matches }
  return { status: 'missing' }
}

/** Format a compact, unambiguous short event ref like `evt_a1b2c3d4` for readable Markdown. */
export function formatShortEventRef(eventId: string, allEventIds: readonly string[] | EventRefIndex): string {
  if (!eventId.startsWith('evt_') || eventId.length <= 12) return eventId
  const candidates = Array.isArray(allEventIds)
    ? allEventIds
    : ((allEventIds as EventRefIndex).byPrefix8.get(eventId.slice(0, 8)) ?? []).map((event) => event.id)
  for (const len of [12, 16, 20, eventId.length]) {
    const prefix = eventId.slice(0, len)
    if (!candidates.some((candidate) => candidate !== eventId && candidate.startsWith(prefix))) return prefix
  }
  return eventId
}

/**
 * Pure DB watermark calculation for the unsorted warehouse ("未整理仓库").
 * Never creates a duplicate `.md` file; stays strictly derived from SQLite state.
 */
export function computeWarehouseEvents(
  visibleEvents: readonly EventCard[],
  memoryTopicState?: MemoryTopicState,
): EventCard[] {
  const warehouse: EventCard[] = []
  for (const event of visibleEvents) {
    if (event.status !== 'active' && event.status !== 'superseded') continue
    if (isEventWatermarkSatisfied(event, memoryTopicState?.dreamingWatermark, memoryTopicState?.projectedVersions)) continue
    warehouse.push(event)
  }
  return warehouse.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
}

/**
 * Zero-token deterministic migration: export legacy structured topics once into
 * a clean single `directory.md` while keeping only concise prose + short refs.
 */
export function exportLegacyTopicsToDirectoryMd(
  legacyTopics: readonly MemoryTopic[],
  visibleEvents: readonly EventCard[],
  lossless = false,
): string {
  const formal = sortMemoryTopics(legacyTopics.filter((topic) => !topic.isFallback))
  if (!formal.length) return ''
  const index = createEventRefIndex(visibleEvents)
  const eventById = index.exact
  const lines: string[] = []

  for (const chapter of formal) {
    const title = chapter.title.trim() || '未命名主题'
    lines.push(`# ${title}`)
    const desc = chapter.description.replace(/\s+/g, ' ').trim()
    if (desc && desc !== '查看事件获得详情。') {
      lines.push(`> ${desc}`)
    }
    lines.push('')

    const sections = memoryTopicSections(chapter)
    if (!sections.length) {
      const eligible = chapter.sourceEventIds.filter((id) => eventById.has(id))
      const sampleRefs = (lossless ? eligible : eligible.slice(0, 2))
        .map((id) => `[${lossless ? id : formatShortEventRef(id, index)}]`)
      if (sampleRefs.length) {
        lines.push(`## 概览`)
        lines.push(`- 已归档 ${chapter.sourceEventIds.length} 条相关事件 ${sampleRefs.join(' ')}`)
        lines.push('')
      }
      continue
    }

    for (const section of sections) {
      lines.push(`## ${section.title.trim() || '相关记录'}`)
      const paragraphs = section.paragraphs.filter((part) => typeof part.text === 'string' && part.text.trim())
      const emitted = new Set<string>()
      if (paragraphs.length > 0) {
        for (const part of paragraphs) {
          const body = part.text.trim().replace(/\r\n/g, '\n')
          const inlineResolvedIds = new Set(
            extractEventRefs(body)
              .map((ref) => resolveEventByIdOrShortPrefix(index, ref).event?.id)
              .filter((id): id is string => Boolean(id)),
          )
          const ids = [...new Set(part.sourceEventIds.filter((id) => eventById.has(id) && !inlineResolvedIds.has(id)))]
          const validIds = lossless ? ids : ids.slice(0, 3)
          for (const id of [...inlineResolvedIds, ...validIds]) emitted.add(id)
          const refs = validIds.map((id) => `[${lossless ? id : formatShortEventRef(id, index)}]`).join(' ')
          lines.push(refs ? `${body} ${refs}` : body)
          lines.push('')
        }
      } else {
        const validMemberIds = section.sourceEventIds.filter((id) => eventById.has(id))
        const sampleEvents = lossless ? validMemberIds : validMemberIds.slice(-2)
        if (sampleEvents.length > 0) {
          const refs = sampleEvents.map((id) => `[${lossless ? id : formatShortEventRef(id, index)}]`).join(' ')
          lines.push(`- 已归档 ${validMemberIds.length} 条相关记录 ${refs}`)
          lines.push('')
        }
      }
      if (lossless && paragraphs.length > 0) {
        const unreferenced = section.sourceEventIds.filter((id) => eventById.has(id) && !emitted.has(id))
        if (unreferenced.length) lines.push(`- 章节关联事件 ${[...new Set(unreferenced)].map(id => `[${id}]`).join(' ')}`, '')
      }
    }
    if (lossless) {
      const assigned = new Set(sections.flatMap(section => section.sourceEventIds))
      const unassigned = [...new Set(chapter.sourceEventIds.filter(id => eventById.has(id) && !assigned.has(id)))]
      if (unassigned.length) lines.push('## 其他关联事件', `- ${unassigned.map(id => `[${id}]`).join(' ')}`, '')
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

function extractEventRefs(text: string): string[] {
  const refs: string[] = []
  EVENT_REF_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = EVENT_REF_PATTERN.exec(text)) !== null) {
    refs.push(match[1]!)
  }
  return refs
}

/**
 * Deterministic zero-delay leak prevention on read/render/prompt injection:
 * any paragraph or list item citing an event that is no longer visible (forgotten,
 * archived, or hidden by lane controls) is hidden immediately, and `needsReview`
 * is flagged so Dreaming can clean up any un-cited residual prose next run.
 */
export function filterDirectoryMdForVisibleEvents(
  markdown: string,
  visibleEvents: readonly EventCard[],
  index: EventRefIndex = createEventRefIndex(visibleEvents),
): DirectoryMdFilterResult {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized.trim()) {
    return { markdown: '', needsReview: false, hiddenBlockCount: 0, staleRefs: [], visibleEventIds: [] }
  }

  const lines = normalized.split('\n')
  const staleRefs = new Set<string>()
  const visibleEventIds = new Set<string>()
  let hiddenBlockCount = 0

  type RawSegment = { kind: 'blank' | 'heading' | 'list' | 'quote' | 'paragraph'; lines: string[] }
  const segments: RawSegment[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      segments.push({ kind: 'blank', lines: [line] })
      i++
      continue
    }
    if (/^#{1,6}\s+/.test(line)) {
      segments.push({ kind: 'heading', lines: [line] })
      i++
      continue
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const itemLines = [line]
      i++
      while (i < lines.length && lines[i]!.trim() && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!) && !/^\s*>/.test(lines[i]!)) {
        itemLines.push(lines[i]!)
        i++
      }
      segments.push({ kind: 'list', lines: itemLines })
      continue
    }
    if (/^\s*>/.test(line)) {
      const quoteLines = [line]
      i++
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        quoteLines.push(lines[i]!)
        i++
      }
      segments.push({ kind: 'quote', lines: quoteLines })
      continue
    }
    const paraLines = [line]
    i++
    while (i < lines.length && lines[i]!.trim() && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!) && !/^\s*>/.test(lines[i]!)) {
      paraLines.push(lines[i]!)
      i++
    }
    segments.push({ kind: 'paragraph', lines: paraLines })
  }

  type FilteredEntry = { segment: RawSegment; hidden: boolean }
  const entries: FilteredEntry[] = []
  for (const segment of segments) {
    if (segment.kind === 'blank') {
      entries.push({ segment, hidden: false })
      continue
    }
    const text = segment.lines.join('\n')
    const refs = extractEventRefs(text)
    if (refs.length === 0) {
      entries.push({ segment, hidden: false })
      continue
    }
    let hasInvalidRef = false
    const matchedIds: string[] = []
    for (const ref of refs) {
      const resolved = resolveEventByIdOrShortPrefix(index, ref)
      if (resolved.status === 'matched' && resolved.event) {
        matchedIds.push(resolved.event.id)
      } else {
        hasInvalidRef = true
        staleRefs.add(ref)
      }
    }
    if (hasInvalidRef) {
      hiddenBlockCount++
      entries.push({ segment, hidden: true })
      continue
    }
    for (const id of matchedIds) visibleEventIds.add(id)
    entries.push({ segment, hidden: false })
  }

  // Drop empty `#` chapters or `##` sections whose cited body blocks were all
  // stripped due to forgotten/hidden events, while preserving hand-written
  // headings that never referenced hidden events.
  type SectionBucket = { entries: FilteredEntry[]; hadHidden: boolean; hasVisibleBody: boolean }
  type ChapterBucket = {
    isChapter: boolean
    preamble: FilteredEntry[]
    preambleHadHidden: boolean
    preambleHasVisibleBody: boolean
    sections: SectionBucket[]
  }
  const chapters: ChapterBucket[] = []
  let currentChapter: ChapterBucket = { isChapter: false, preamble: [], preambleHadHidden: false, preambleHasVisibleBody: false, sections: [] }
  let currentSection: SectionBucket | null = null
  const isBody = (seg: RawSegment): boolean => seg.kind === 'list' || seg.kind === 'paragraph'

  for (const entry of entries) {
    const firstLine = entry.segment.lines[0] ?? ''
    if (entry.segment.kind === 'heading' && /^#\s+/.test(firstLine)) {
      if (currentChapter.isChapter || currentChapter.preamble.length || currentChapter.sections.length) {
        chapters.push(currentChapter)
      }
      currentChapter = { isChapter: true, preamble: [entry], preambleHadHidden: entry.hidden, preambleHasVisibleBody: false, sections: [] }
      currentSection = null
      continue
    }
    if (entry.segment.kind === 'heading' && /^##\s+/.test(firstLine)) {
      currentSection = { entries: [entry], hadHidden: entry.hidden, hasVisibleBody: false }
      currentChapter.sections.push(currentSection)
      continue
    }
    if (currentSection) {
      currentSection.entries.push(entry)
      if (entry.hidden) currentSection.hadHidden = true
      else if (isBody(entry.segment)) currentSection.hasVisibleBody = true
    } else {
      currentChapter.preamble.push(entry)
      if (entry.hidden) currentChapter.preambleHadHidden = true
      else if (isBody(entry.segment)) currentChapter.preambleHasVisibleBody = true
    }
  }
  if (currentChapter.isChapter || currentChapter.preamble.length || currentChapter.sections.length) {
    chapters.push(currentChapter)
  }

  const kept: RawSegment[] = []
  for (const chapter of chapters) {
    const survivingSections = chapter.sections.filter((sec) => !(sec.hadHidden && !sec.hasVisibleBody))
    const chapterHadHidden = chapter.preambleHadHidden || chapter.sections.some((sec) => sec.hadHidden)
    const chapterHasVisibleContent = chapter.preambleHasVisibleBody || survivingSections.length > 0
    if (chapter.isChapter && chapterHadHidden && !chapterHasVisibleContent) continue
    for (const entry of chapter.preamble) if (!entry.hidden) kept.push(entry.segment)
    for (const sec of survivingSections) {
      for (const entry of sec.entries) if (!entry.hidden) kept.push(entry.segment)
    }
  }

  const output = kept
    .flatMap((segment) => segment.lines)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return {
    markdown: output ? `${output}\n` : '',
    needsReview: staleRefs.size > 0,
    hiddenBlockCount,
    staleRefs: [...staleRefs],
    visibleEventIds: [...visibleEventIds],
  }
}

function stableMdKey(prefix: string, title: string, counts: Map<string, number>): string {
  const norm = normalizeMemoryTopicLabel(title) || 'untitled'
  const seen = (counts.get(norm) ?? 0) + 1
  counts.set(norm, seen)
  const hash = createHash('sha256').update(`${norm}#${seen}`).digest('hex').slice(0, 10)
  return `${prefix}:${hash}`
}

/**
 * Tolerant Markdown parser for `directory.md`.
 * Never rejects minor formatting quirks: `#` -> chapter, `##` -> section,
 * `###`+ stays inside section prose, and `[evt_xxx]` refs become numbered citations.
 */
export function parseTopicDirectoryMd(
  filteredMarkdown: string,
  visibleEvents: readonly EventCard[],
  index: EventRefIndex = createEventRefIndex(visibleEvents),
): ParsedTopicDirectoryMd {
  const normalized = filteredMarkdown.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { chapters: [], allCitedEventIds: [] }

  const chapterKeyCounts = new Map<string, number>()
  const chapters: DirectoryMdChapter[] = []
  let currentChapter: DirectoryMdChapter | null = null
  let currentSection: DirectoryMdSection | null = null
  let currentSectionKeyCounts = new Map<string, number>()
  let sectionCitationMap = new Map<string, DirectoryMdCitation>()
  const allCited = new Set<string>()

  const ensureChapter = (title = '长期记忆地图'): DirectoryMdChapter => {
    if (currentChapter) return currentChapter
    currentSectionKeyCounts = new Map()
    const ch: DirectoryMdChapter = {
      id: stableMdKey('md-ch', title, chapterKeyCounts),
      title,
      description: '',
      sections: [],
      sourceEventIds: [],
    }
    chapters.push(ch)
    currentChapter = ch
    currentSection = null
    return ch
  }

  const startChapter = (title: string): DirectoryMdChapter => {
    currentChapter = null
    currentSection = null
    return ensureChapter(title)
  }

  const ensureSection = (title = '概览'): DirectoryMdSection => {
    const ch = ensureChapter()
    if (currentSection) return currentSection
    sectionCitationMap = new Map()
    const sec: DirectoryMdSection = {
      key: stableMdKey('md-sec', `${ch.id}:${title}`, currentSectionKeyCounts),
      title,
      blocks: [],
      citations: [],
      sourceEventIds: [],
    }
    ch.sections.push(sec)
    currentSection = sec
    return sec
  }

  const startSection = (title: string): DirectoryMdSection => {
    ensureChapter()
    currentSection = null
    return ensureSection(title)
  }

  const addBlock = (kind: DirectoryMdBlock['kind'], rawText: string, level?: number) => {
    const sec = ensureSection()
    const ch = ensureChapter()
    const blockCitations: DirectoryMdCitation[] = []
    const displayText = rawText.replace(EVENT_REF_PATTERN, (fullMatch, refId: string) => {
      const resolved = resolveEventByIdOrShortPrefix(index, refId)
      if (resolved.status !== 'matched' || !resolved.event) return fullMatch
      const event = resolved.event
      let citation = sectionCitationMap.get(event.id)
      if (!citation) {
        citation = {
          index: sec.citations.length + 1,
          rawRef: refId,
          eventId: event.id,
          title: event.title,
          summary: event.summary.slice(0, 280),
          createdAt: event.createdAt,
          updatedAt: event.updatedAt,
          status: event.status,
        }
        sectionCitationMap.set(event.id, citation)
        sec.citations.push(citation)
        sec.sourceEventIds.push(event.id)
        if (!ch.sourceEventIds.includes(event.id)) ch.sourceEventIds.push(event.id)
        allCited.add(event.id)
      }
      if (!blockCitations.some((item) => item.eventId === citation!.eventId)) {
        blockCitations.push(citation)
      }
      return `[[cite:${citation.index}:${citation.eventId}]]`
    })
    sec.blocks.push({
      kind,
      ...(level !== undefined ? { level } : {}),
      rawText,
      displayText: displayText.trim(),
      citations: blockCitations,
    })
  }

  const lines = normalized.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) { i++; continue }
    const h1 = /^#\s+(.+)$/.exec(line)
    if (h1) {
      startChapter(h1[1]!.trim())
      i++
      continue
    }
    const h2 = /^##\s+(.+)$/.exec(line)
    if (h2) {
      startSection(h2[1]!.trim())
      i++
      continue
    }
    const hDeep = /^(#{3,6})\s+(.+)$/.exec(line)
    if (hDeep) {
      addBlock('heading', hDeep[2]!.trim(), hDeep[1]!.length)
      i++
      continue
    }
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i++
      }
      const quoteText = quoteLines.join('\n').trim()
      const activeChapter = currentChapter as DirectoryMdChapter | null
      if (activeChapter && !currentSection && !activeChapter.description) {
        activeChapter.description = quoteText
      } else if (quoteText) {
        addBlock('quote', quoteText)
      }
      continue
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const itemLines = [line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')]
      i++
      while (i < lines.length && lines[i]!.trim() && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!) && !/^\s*>/.test(lines[i]!)) {
        itemLines.push(lines[i]!.trim())
        i++
      }
      addBlock('list-item', itemLines.join(' '))
      continue
    }
    const paraLines = [line.trim()]
    i++
    while (i < lines.length && lines[i]!.trim() && !/^#{1,6}\s+/.test(lines[i]!) && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!) && !/^\s*>/.test(lines[i]!)) {
      paraLines.push(lines[i]!.trim())
      i++
    }
    addBlock('paragraph', paraLines.join('\n'))
  }

  return { chapters, allCitedEventIds: [...allCited] }
}

interface MemoryStoreRecord {
  content: string
  updatedAt: string
  migrated: boolean
  backups: Array<TopicDirectoryMdBackup & { content: string }>
}

/**
 * Controlled disk store for each namespace's single `directory.md`.
 * Supports atomic writes, version optimistic locking, pre-write snapshots,
 * credential filtering, and an in-memory fallback when database === ':memory:'.
 */
export class TopicDirectoryMdStore {
  private readonly memoryRecords = new Map<string, MemoryStoreRecord>()
  private readonly memoryVersions = new Map<string, string>()
  private readonly contentCache = new Map<string, { signature: string; content: string; version: string; estimatedTokens: number }>()
  private readonly backupCache = new Map<string, TopicDirectoryMdBackup>()
  readonly targetBudget: number

  constructor(
    private readonly database: string,
    targetBudget = TOPIC_DIRECTORY_MD_TOKEN_BUDGET,
  ) {
    this.targetBudget = targetBudget
  }

  get isPersistent(): boolean {
    return this.database !== ':memory:'
  }

  directory(namespace: string): string {
    if (!this.isPersistent) throw new Error('长期记忆地图文件路径不可用：database 为 :memory:。')
    const key = namespace.trim()
    if (!key) throw new TypeError('必须提供有效的 namespace。')
    return join(dirname(resolve(this.database)), 'topics', `ns-${createHash('sha256').update(key).digest('hex')}`)
  }

  filePath(namespace: string): string | null {
    if (!this.isPersistent) return null
    return join(this.directory(namespace), 'directory.md')
  }

  private backupsDir(namespace: string): string {
    return join(this.directory(namespace), '.backups')
  }

  private migratedMarker(namespace: string): string {
    return join(this.directory(namespace), '.migrated')
  }

  async hasMigratedMarker(namespace: string): Promise<boolean> {
    if (!this.isPersistent) return this.memoryRecords.get(namespace)?.migrated === true
    try { await stat(this.migratedMarker(namespace)); return true } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }

  async readVersionSignature(namespace: string): Promise<string> {
    if (!this.isPersistent) {
      const rec = this.memoryRecords.get(namespace)
      return rec ? `${this.memoryVersions.get(namespace) ?? directoryMdVersion(rec.content)}|b:${rec.backups.map((backup) => backup.id).join(',')}` : 'missing'
    }
    const [file, names] = await Promise.all([
      stat(this.filePath(namespace)!).then((info) => `f:${info.mtimeMs}:${info.size}`).catch((error) => {
        if (isMissing(error)) return 'missing'
        throw error
      }),
      readdir(this.backupsDir(namespace)).catch((error) => { if (isMissing(error)) return []; throw error }),
    ])
    return `${file}|b:${names.filter((name) => name.endsWith('.json')).sort().join(',')}`
  }

  private async enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(fn)
    queues.set(key, next)
    try {
      return await next
    } finally {
      if (queues.get(key) === next) queues.delete(key)
    }
  }

  async listBackups(namespace: string): Promise<TopicDirectoryMdBackup[]> {
    if (!this.isPersistent) {
      const rec = this.memoryRecords.get(namespace)
      return (rec?.backups ?? []).map(({ content: _content, ...meta }) => meta)
    }
    const dir = this.backupsDir(namespace)
    try {
      const entries = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort().reverse()
      const prefix = `${namespace}\0`
      const present = new Set(entries.map((name) => prefix + name))
      for (const key of this.backupCache.keys()) if (key.startsWith(prefix) && !present.has(key)) this.backupCache.delete(key)
      const items: TopicDirectoryMdBackup[] = []
      for (const name of entries.slice(0, TOPIC_DIRECTORY_MD_MAX_BACKUPS)) {
        try {
          const key = prefix + name
          const cached = this.backupCache.get(key)
          if (cached) { items.push({ ...cached }); continue }
          const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as TopicDirectoryMdBackup & { content?: string }
          if (parsed && typeof parsed.id === 'string' && typeof parsed.createdAt === 'string') {
            const metadata = {
              id: parsed.id,
              createdAt: parsed.createdAt,
              reason: typeof parsed.reason === 'string' ? parsed.reason : 'edit',
              size: Number(parsed.size ?? parsed.content?.length ?? 0),
              version: typeof parsed.version === 'string' ? parsed.version : '',
            }
            this.backupCache.set(key, metadata)
            items.push({ ...metadata })
          }
        } catch { /* Ignore corrupted backup entry. */ }
      }
      return items
    } catch (error) {
      if (isMissing(error)) {
        const prefix = `${namespace}\0`
        for (const key of this.backupCache.keys()) if (key.startsWith(prefix)) this.backupCache.delete(key)
        return []
      }
      throw error
    }
  }

  private async saveBackup(namespace: string, previousContent: string, reason: string): Promise<string> {
    const id = `bk_${Date.now()}_${randomUUID().slice(0, 8)}`
    const createdAt = new Date().toISOString()
    const record = {
      id,
      createdAt,
      reason,
      size: previousContent.length,
      version: directoryMdVersion(previousContent),
      content: previousContent,
    }
    if (!this.isPersistent) {
      const existing = this.memoryRecords.get(namespace) ?? { content: '', updatedAt: createdAt, migrated: false, backups: [] }
      existing.backups.unshift(record)
      if (existing.backups.length > TOPIC_DIRECTORY_MD_MAX_BACKUPS) existing.backups.length = TOPIC_DIRECTORY_MD_MAX_BACKUPS
      this.memoryRecords.set(namespace, existing)
      return id
    }
    const dir = this.backupsDir(namespace)
    await mkdir(dir, { recursive: true })
    const target = join(dir, `${id}.json`)
    const temp = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(record), { flag: 'wx' })
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
    // Prune older snapshots beyond the retention cap.
    try {
      const files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort().reverse()
      for (const stale of files.slice(TOPIC_DIRECTORY_MD_MAX_BACKUPS)) {
        await rm(join(dir, stale), { force: true }).catch(() => {})
      }
    } catch { /* Best-effort prune. */ }
    return id
  }

  async read(namespace: string): Promise<TopicDirectoryMdSnapshot> {
    if (!this.isPersistent) {
      const rec = this.memoryRecords.get(namespace)
      const content = rec?.content ?? ''
      const estimatedTokens = estimateTokens(content)
      const backups = await this.listBackups(namespace)
      return {
        content,
        exists: Boolean(rec),
        version: rec ? directoryMdVersion(content) : null,
        estimatedTokens,
        targetBudget: this.targetBudget,
        overBudget: estimatedTokens > this.targetBudget,
        filePath: null,
        updatedAt: rec?.updatedAt ?? null,
        hasBackup: backups.length > 0,
        backups,
      }
    }
    const path = this.filePath(namespace)!
    try {
      const [info, backups] = await Promise.all([
        stat(path),
        this.listBackups(namespace),
      ])
      const signature = `${info.mtimeMs}:${info.size}`
      let cached = this.contentCache.get(namespace)
      if (!cached || cached.signature !== signature) {
        const content = await readFile(path, 'utf8')
        cached = { signature, content, version: directoryMdVersion(content), estimatedTokens: estimateTokens(content) }
        this.contentCache.set(namespace, cached)
      }
      const { content, version, estimatedTokens } = cached
      return {
        content,
        exists: true,
        version,
        estimatedTokens,
        targetBudget: this.targetBudget,
        overBudget: estimatedTokens > this.targetBudget,
        filePath: path,
        updatedAt: info.mtime.toISOString(),
        hasBackup: backups.length > 0,
        backups,
      }
    } catch (error) {
      if (!isMissing(error)) throw error
      this.contentCache.delete(namespace)
      const backups = await this.listBackups(namespace)
      return {
        content: '',
        exists: false,
        version: null,
        estimatedTokens: 0,
        targetBudget: this.targetBudget,
        overBudget: false,
        filePath: path,
        updatedAt: null,
        hasBackup: backups.length > 0,
        backups,
      }
    }
  }

  /**
   * Read-only helper for dashboard / readonly snapshots: if no `directory.md`
   * exists on disk yet and legacy topics exist, synthesizes an in-memory preview
   * without touching disk.
   */
  async readOrPreview(
    namespace: string,
    legacyTopics: readonly MemoryTopic[],
    visibleEvents: readonly EventCard[],
  ): Promise<TopicDirectoryMdSnapshot> {
    const current = await this.read(namespace)
    if (current.exists) return current
    if (this.isPersistent) {
      try {
        await stat(this.migratedMarker(namespace))
        return current
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    } else if (this.memoryRecords.get(namespace)?.migrated) {
      return current
    }
    const exported = exportLegacyTopicsToDirectoryMd(legacyTopics, visibleEvents)
    if (!exported) return current
    const estimatedTokens = estimateTokens(exported)
    return {
      ...current,
      content: exported,
      version: directoryMdVersion(exported),
      estimatedTokens,
      overBudget: estimatedTokens > this.targetBudget,
      migratedFromLegacy: true,
    }
  }

  /**
   * Idempotent one-shot zero-token migration from legacy topics to `directory.md`.
   * Runs at most once per namespace (tracked by `.migrated` marker).
   */
  async ensureMigrated(
    namespace: string,
    legacyTopics: readonly MemoryTopic[],
    visibleEvents: readonly EventCard[],
    seedWatermark?: () => Promise<unknown>,
    lossless = false,
  ): Promise<TopicDirectoryMdSnapshot> {
    const key = this.isPersistent ? this.filePath(namespace)! : `memory:${namespace}`
    return this.enqueue(key, async () => {
      const current = await this.read(namespace)
      if (current.exists) { await seedWatermark?.(); return current }
      if (this.isPersistent) {
        try {
          await stat(this.migratedMarker(namespace))
          await seedWatermark?.()
          return current
        } catch (error) {
          if (!isMissing(error)) throw error
        }
      } else if (this.memoryRecords.get(namespace)?.migrated) {
        await seedWatermark?.()
        return current
      }
      const exported = exportLegacyTopicsToDirectoryMd(legacyTopics, visibleEvents, lossless)
      if (!exported) { await seedWatermark?.(); return current }
      const nowIso = new Date().toISOString()
      if (!this.isPersistent) {
        this.memoryRecords.set(namespace, { content: exported, updatedAt: nowIso, migrated: true, backups: [] })
        this.memoryVersions.set(namespace, directoryMdVersion(exported))
      } else {
        const path = this.filePath(namespace)!
        await mkdir(dirname(path), { recursive: true })
        const temp = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, exported, { flag: 'wx' })
          // Publish without replacing a directory written by another process.
          try { await link(temp, path) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        } finally {
          await rm(temp, { force: true })
        }
        const marker = this.migratedMarker(namespace)
        const markerTemp = `${marker}.${randomUUID()}.tmp`
        try {
          await writeFile(markerTemp, `${nowIso}\n`, { flag: 'wx' })
          try { await link(markerTemp, marker) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        } finally { await rm(markerTemp, { force: true }) }
      }
      this.contentCache.delete(namespace)
      const next = await this.read(namespace)
      await seedWatermark?.()
      return { ...next, migratedFromLegacy: true }
    })
  }

  async write(
    namespace: string,
    args: TopicDirectoryMdWriteArgs,
    beforePublish?: () => Promise<void>,
  ): Promise<TopicDirectoryMdWriteResult> {
    if (args.kind !== 'edit' && args.kind !== 'write') {
      throw new TypeError('directory.md 操作 kind 必须是 edit 或 write。')
    }
    if (typeof args.content !== 'string') {
      throw new TypeError('content 必须是字符串。')
    }
    if (args.kind === 'edit' && (typeof args.old_text !== 'string' || !args.old_text)) {
      throw new TypeError('edit 操作必须提供非空的 old_text。')
    }
    if (args.content.length > TOPIC_DIRECTORY_MD_HARD_MAX_CHARS) {
      throw new RangeError(`directory.md 内容超出安全上限（${TOPIC_DIRECTORY_MD_HARD_MAX_CHARS} 字符），请精简后重试。`)
    }
    if (containsCredentials(`${args.content}\n${args.old_text ?? ''}`)) {
      throw new Error('未保存：内容疑似包含凭据或密钥，请删除敏感内容后重试。')
    }

    const key = this.isPersistent ? this.filePath(namespace)! : `memory:${namespace}`
    return this.enqueue(key, async () => {
      const current = await this.read(namespace)
      if (args.expectedVersion !== undefined && args.expectedVersion !== current.version) {
        throw new TopicDirectoryMdConflictError('VERSION_CONFLICT', current.version)
      }

      let updated: string
      if (args.kind === 'edit') {
        const original = current.content
        const needle = args.old_text!
        let matches = 0
        for (let pos = 0; ;) {
          const idx = original.indexOf(needle, pos)
          if (idx < 0) break
          matches++
          pos = idx + 1
        }
        if (matches === 0) {
          throw new TopicDirectoryMdConflictError('OLD_TEXT_NOT_FOUND', current.version, matches)
        }
        if (matches > 1) {
          throw new TopicDirectoryMdConflictError('OLD_TEXT_AMBIGUOUS', current.version, matches)
        }
        updated = original.replace(needle, () => args.content)
      } else {
        updated = args.content
      }

      if (updated.length > TOPIC_DIRECTORY_MD_HARD_MAX_CHARS) {
        throw new RangeError(`directory.md 内容超出安全上限（${TOPIC_DIRECTORY_MD_HARD_MAX_CHARS} 字符），请精简后重试。`)
      }
      if (updated && !updated.endsWith('\n')) updated = `${updated}\n`

      if (beforePublish) await beforePublish()

      let snapshotId: string | null = null
      if (current.exists && current.content !== updated) {
        snapshotId = await this.saveBackup(namespace, current.content, args.reason ?? args.kind)
      }

      const nowIso = new Date().toISOString()
      if (!this.isPersistent) {
        const prev = this.memoryRecords.get(namespace)
        this.memoryRecords.set(namespace, {
          content: updated,
          updatedAt: nowIso,
          migrated: true,
          backups: prev?.backups ?? [],
        })
      } else {
        const path = this.filePath(namespace)!
        await mkdir(dirname(path), { recursive: true })
        const temp = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, updated, { flag: 'wx' })
          await rename(temp, path)
        } finally {
          await rm(temp, { force: true })
        }
        await writeFile(this.migratedMarker(namespace), `${nowIso}\n`).catch(() => {})
      }

      this.contentCache.delete(namespace)
      const estimatedTokens = estimateTokens(updated)
      const overBudget = estimatedTokens > this.targetBudget
      const version = directoryMdVersion(updated)
      if (!this.isPersistent) this.memoryVersions.set(namespace, version)
      const note = overBudget
        ? `已保存。当前地图约 ${estimatedTokens} / ${this.targetBudget} tokens，略超建议体积，下次整理时可顺手合并精简零碎过程（保留各历史主题位置）。`
        : `已保存（约 ${estimatedTokens} / ${this.targetBudget} tokens）。`

      return {
        saved: true,
        operation: args.kind,
        version,
        snapshotId,
        estimatedTokens,
        targetBudget: this.targetBudget,
        overBudget,
        filePath: this.filePath(namespace),
        note,
      }
    })
  }

  async revertBackup(namespace: string, snapshotId?: string): Promise<TopicDirectoryMdWriteResult> {
    const key = this.isPersistent ? this.filePath(namespace)! : `memory:${namespace}`
    return this.enqueue(key, async () => {
      const current = await this.read(namespace)
      let targetContent: string | undefined
      if (!this.isPersistent) {
        const rec = this.memoryRecords.get(namespace)
        const found = snapshotId
          ? rec?.backups.find((item) => item.id === snapshotId)
          : rec?.backups.find((item) => item.content !== current.content)
        targetContent = found?.content
      } else {
        const dir = this.backupsDir(namespace)
        const files = (await readdir(dir).catch((error) => { if (isMissing(error)) return []; throw error }))
          .filter((name) => name.endsWith('.json'))
          .sort()
          .reverse()
        const candidates = snapshotId ? files.filter((name) => name === `${snapshotId}.json`) : files
        for (const targetFile of candidates) {
          try {
            const parsed = JSON.parse(await readFile(join(dir, targetFile), 'utf8')) as { content?: string }
            if (typeof parsed.content === 'string' && (snapshotId || parsed.content !== current.content)) {
              targetContent = parsed.content
              break
            }
          } catch (error) { if (snapshotId) throw error }
        }
      }
      if (targetContent === undefined) {
        throw new Error('没有可恢复的 directory.md 历史快照。')
      }

      const backupId = current.exists && current.content !== targetContent
        ? await this.saveBackup(namespace, current.content, 'before-revert')
        : null
      const nowIso = new Date().toISOString()
      if (!this.isPersistent) {
        const prev = this.memoryRecords.get(namespace)
        this.memoryRecords.set(namespace, {
          content: targetContent,
          updatedAt: nowIso,
          migrated: true,
          backups: prev?.backups ?? [],
        })
      } else {
        const path = this.filePath(namespace)!
        await mkdir(dirname(path), { recursive: true })
        const temp = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, targetContent, { flag: 'wx' })
          await rename(temp, path)
        } finally {
          await rm(temp, { force: true })
        }
      }

      this.contentCache.delete(namespace)
      const estimatedTokens = estimateTokens(targetContent)
      const overBudget = estimatedTokens > this.targetBudget
      if (!this.isPersistent) this.memoryVersions.set(namespace, directoryMdVersion(targetContent))
      return {
        saved: true,
        operation: 'write',
        version: directoryMdVersion(targetContent),
        snapshotId: backupId,
        estimatedTokens,
        targetBudget: this.targetBudget,
        overBudget,
        filePath: this.filePath(namespace),
        note: '已从快照恢复 directory.md。',
      }
    })
  }
}
