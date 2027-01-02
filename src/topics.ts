import { createHash } from 'node:crypto'
import { bm25Rank, estimateTokens, memoryTopicSectionContent, memoryTopicSectionTitle, memoryTopicSectionIdentity, normalizeMemoryTopicLabel, previewMemoryTitle, weightedSearchTokens, type EventCard, type MemoryTopic } from '@diqier/stratagate'

export function memoryTopicSectionKey(title: string): string {
  return memoryTopicSectionIdentity(title)
}

/** Paragraph evidence and directory membership are independent. */
export function memoryTopicSections(topic: Pick<MemoryTopic, 'overview' | 'sourceEventIds' | 'sections'>) {
  const memberPositions = new Map<string, number>()
  topic.sourceEventIds.forEach((id, index) => { if (!memberPositions.has(id)) memberPositions.set(id, index) })
  const content = memoryTopicSectionContent(topic)
  const sections = new Map<string, { key: string; title: string; paragraphs: MemoryTopic['overview']; sourceEventIds: string[] }>()
  const keyByLabel = new Map<string, string>()
  for (const membership of content.sections) {
    const label = normalizeMemoryTopicLabel(membership.title)
    const existingKey = keyByLabel.get(label)
    let key = existingKey ?? membership.id ?? memoryTopicSectionKey(membership.title)
    if (!existingKey && sections.has(key)) {
      // Distinct section titles must not silently collapse onto a colliding membership.id.
      key = memoryTopicSectionKey(membership.title)
      if (sections.has(key)) key = `${key}:${sections.size}`
    }
    const section = sections.get(key) ?? { key, title: membership.title, paragraphs: [], sourceEventIds: [] }
    for (const id of membership.sourceEventIds) section.sourceEventIds.push(id)
    sections.set(key, section)
    if (!existingKey) keyByLabel.set(label, key)
  }
  for (const part of content.overview) {
    const label = normalizeMemoryTopicLabel(memoryTopicSectionTitle(part))
    sections.get(keyByLabel.get(label)!)!.paragraphs.push(part)
  }
  // Membership preserves older members before appended Events. Proposal prose
  // can precede inherited prose, so its array order must not renumber the book.
  // Immutable section identity breaks shared-source ties independently of prose.
  return [...sections.values()].map((section) => ({
    section: { ...section,
      sourceEventIds: [...new Set(section.sourceEventIds)].sort((a, b) => memberPositions.get(a)! - memberPositions.get(b)!),
      paragraphs: [...section.paragraphs].sort((a, b) => {
        const first = (part: MemoryTopic['overview'][number]) => part.sourceEventIds.reduce((position, id) =>
          Math.min(position, memberPositions.get(id) ?? Infinity), Infinity)
        const last = (part: MemoryTopic['overview'][number]) => part.sourceEventIds.reduce((position, id) =>
          Math.max(position, memberPositions.get(id) ?? -1), -1)
        return first(a) - first(b) || last(a) - last(b) || JSON.stringify(a).localeCompare(JSON.stringify(b))
      }),
    },
    firstSourceIndex: section.sourceEventIds.reduce((first, id) => Math.min(first, memberPositions.get(id)!), Infinity),
  })).sort((a, b) => a.firstSourceIndex - b.firstSourceIndex || a.section.key.localeCompare(b.section.key))
    .map(({ section }) => section)
}

export function memoryTopicSectionNavigation(topic: Pick<MemoryTopic, 'overview' | 'sourceEventIds' | 'sections'>) {
  return memoryTopicSections(topic).map(({ sourceEventIds, paragraphs, ...section }) => ({
    ...section,
    sourceEventCount: sourceEventIds.length,
    paragraphs: paragraphs.map((part) => ({ kind: part.kind, text: part.text,
      ...(part.title === undefined ? {} : { title: part.title }),
      sourceEventCount: new Set(part.sourceEventIds).size,
    })),
  }))
}

export const MEMORY_DIRECTORY_TOKEN_BUDGET = 2_000
export const TOPIC_OVERVIEW_TOKEN_BUDGET = 2_400

const CATEGORIES = [
  { id: 'preferences', label: '偏好与要求' },
  { id: 'decisions', label: '决定与计划' },
  { id: 'work', label: '工作与结果' },
  { id: 'relationships', label: '交流与协作' },
  { id: 'other', label: '其他经历' },
] as const

export type TopicCategory = typeof CATEGORIES[number]['id']
export interface TopicListOptions {
  query?: string
  category?: string
  offset?: number
  limit?: number
}

function eventCategory(event: EventCard): TopicCategory {
  if (event.criticality !== 'routine') return 'preferences'
  if (['decision', 'plan', 'change', 'cancellation'].includes(event.temporal.eventType ?? '')) return 'decisions'
  if (['release', 'task_completed', 'migration', 'incident'].includes(event.temporal.eventType ?? '')) return 'work'
  if (['meeting', 'collaboration'].includes(event.temporal.eventType ?? '')) return 'relationships'
  return 'other'
}

function categoryOf(topic: MemoryTopic, events: ReadonlyMap<string, EventCard>): TopicCategory {
  const counts = new Map<TopicCategory, number>()
  for (const id of topic.sourceEventIds) {
    const event = events.get(id)
    if (event) {
      const category = eventCategory(event)
      counts.set(category, (counts.get(category) ?? 0) + 1)
    }
  }
  // Fixed category order makes ties stable; a topic appears in exactly one branch.
  return [...CATEGORIES].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0]!.id
}

/** Chapters follow creation order; newly created topics append rather than
 * moving an existing chapter because their generated id sorts earlier. */
export function sortMemoryTopics(topics: readonly MemoryTopic[]): MemoryTopic[] {
  return [...topics].sort((a, b) => Number(a.isFallback === true) - Number(b.isFallback === true)
    || a.createdAt.localeCompare(b.createdAt)
    || a.id.localeCompare(b.id))
}

export function topicNavigation(topics: readonly MemoryTopic[], events: readonly EventCard[]) {
  const byId = new Map(events.map((event) => [event.id, event]))
  const entries = sortMemoryTopics(topics).map((topic) => ({
    id: topic.id,
    title: topic.title,
    description: topic.description,
    category: categoryOf(topic, byId),
    sourceEventCount: topic.sourceEventIds.length,
    coverage: topic.coverage,
    isFallback: topic.isFallback === true,
  }))
  const categories = CATEGORIES.map((category) => ({
    ...category,
    count: entries.filter((entry) => entry.category === category.id).length,
  })).filter(({ count }) => count > 0)
  return { entries, categories }
}

export function topicPage(topics: readonly MemoryTopic[], events: readonly EventCard[], options: TopicListOptions = {}) {
  const navigation = topicNavigation(topics, events)
  if (options.category && !CATEGORIES.some(({ id }) => id === options.category)) throw new TypeError('Unknown topic category')
  let entries = options.category ? navigation.entries.filter(({ category }) => category === options.category) : navigation.entries
  const query = options.query?.trim().slice(0, 500)
  if (query) entries = bm25Rank(entries, query, (entry) => weightedSearchTokens([[entry.title, 4], [entry.description, 2]]))
    .map(({ item }) => item)
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(20, Math.floor(options.limit!))) : 12
  const page = entries.slice(offset, offset + limit)
  return {
    navigationOnly: true as const,
    total: entries.length,
    offset,
    nextOffset: offset + page.length < entries.length ? offset + page.length : null,
    categories: navigation.categories,
    topics: page,
  }
}

function lineText(value: string, maximum: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, maximum)
}

export function renderDirectoryMdContext(
  filteredMarkdown: string,
  warehouseEvents: readonly EventCard[],
  budget = MEMORY_DIRECTORY_TOKEN_BUDGET,
): string {
  const body = filteredMarkdown.replace(/\r\n/g, '\n').trim()
  if (!body && warehouseEvents.length === 0) return ''
  const header = '[StrataGate 长期记忆地图]\n仅供导航，不是事实证据。正文中 [evt_xxx] 为代表性事件引用，需要核实具体事实请用 memory_read(action="event", id="evt_xxx") 或 memory_search(kind="events") 查完整历史。'
  const latestTitles = warehouseEvents
    .slice(0, 3)
    .map((event) => `「${previewMemoryTitle(event.title, 36)}」`)
    .join('、')
  const footer = warehouseEvents.length > 0
    ? `[近期未整理仓库] 自上次 Dreaming 以来新增 ${warehouseEvents.length} 条事件（暂未归入上方地图，可通过每日笔记或 memory_search 检索）${latestTitles ? `；最新：${latestTitles}` : ''}。`
    : ''
  const assemble = (content: string) => [header, content, footer].filter(Boolean).join('\n\n').trim()
  const complete = assemble(body)
  if (!body || estimateTokens(complete) <= budget) return complete

  const note = `…（当前地图超出 ${budget} tokens 软预算，后续 Dreaming 会自动精简；完整细节请直接用 memory_search 检索）`
  const lines = body.split('\n')
  const kept: string[] = []
  for (const line of lines) {
    const candidate = assemble([...kept, line, note].join('\n'))
    if (estimateTokens(candidate) > budget) break
    kept.push(line)
  }
  if (!kept.length) return assemble(note)
  return assemble([...kept, note].join('\n'))
}

export function renderMemoryDirectory(topics: readonly MemoryTopic[], events: readonly EventCard[]): string {
  const { entries, categories } = topicNavigation(topics, events)
  if (entries.length === 0) return ''
  const header = '[StrataGate 记忆目录]\n仅供导航，不是事实证据。需要主题脉络时用 memory_read(action=topics/topic)；需要事实证据可直接 memory_search(kind=events, topic_id)，也可直接搜索事件/图谱。'
  const byId = new Map(topics.map((topic) => [topic.id, topic]))
  const chapters = entries.map((entry) => ({
    ...entry,
    line: `- ${entry.id}：${previewMemoryTitle(entry.title, 64)}${entry.description ? `；${lineText(entry.description, 48)}` : ''}`,
    // Reuse the book's stable section order, including summary-free and legacy sections.
    sections: memoryTopicSections(byId.get(entry.id)!).map(({ title }) => `  - ${previewMemoryTitle(title, 64)}`),
  }))
  const render = (prefix: string, selected: Array<{ line: string; sections: string[] }>) =>
    `${prefix}\n${selected.flatMap(({ line, sections }) => [line, ...sections]).join('\n')}`.trim()
  const complete = render(header, chapters)
  if (estimateTokens(complete) <= MEMORY_DIRECTORY_TOKEN_BUDGET) return complete

  // Reserve the route to omitted chapters/sections before admitting any content.
  const branches = categories.map(({ id, label, count }) => `${id}（${label} ${count}）`).join('；')
  const navigation = `${header}\n共 ${entries.length} 项；分类：${branches}。目录已裁剪；完整目录用 memory_read(action=topics, category, offset) 分页；query 可查主题，小节用 memory_read(action=topic, id)。`
  let selected = chapters.map((chapter) => ({ ...chapter, sections: [] as string[] }))
  if (estimateTokens(render(navigation, selected)) > MEMORY_DIRECTORY_TOKEN_BUDGET) {
    selected = []
    const admit = (chapter: typeof chapters[number]) => {
      for (const line of [chapter.line, `- ${chapter.id}：${previewMemoryTitle(chapter.title, 64)}`]) {
        const candidate = { ...chapter, line, sections: [] as string[] }
        if (estimateTokens(render(navigation, [...selected, candidate])) <= MEMORY_DIRECTORY_TOKEN_BUDGET) {
          selected.push(candidate)
          return
        }
      }
    }
    // Keep category representatives reachable before filling other chapter entries.
    for (const category of categories) admit(chapters.find((chapter) => chapter.category === category.id)!)
    for (const chapter of chapters) if (!selected.some(({ id }) => id === chapter.id)) admit(chapter)
  }
  const order = new Map(entries.map(({ id }, index) => [id, index]))
  selected.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
  // Chapter titles/descriptions come first. Share remaining space across chapters,
  // admitting section titles in order without letting one large chapter consume it all.
  const sectionLines = new Map(chapters.map(({ id, sections }) => [id, sections]))
  const exhausted = new Set<string>()
  for (let index = 0; exhausted.size < selected.length; index++) {
    for (const chapter of selected) {
      if (exhausted.has(chapter.id)) continue
      const line = sectionLines.get(chapter.id)![index]
      if (line === undefined) { exhausted.add(chapter.id); continue }
      chapter.sections.push(line)
      if (estimateTokens(render(navigation, selected)) > MEMORY_DIRECTORY_TOKEN_BUDGET) {
        chapter.sections.pop()
        exhausted.add(chapter.id)
      }
    }
  }
  return render(navigation, selected)
}

export function boundedTopic(topic: MemoryTopic, envelope: Record<string, unknown> = {}) {
  // Keep lightweight section navigation, including summary-free sections.
  // Full membership relations remain behind server-side Event pagination.
  const { sections: _sections, ...summaryTopic } = topic
  const sectionIndex = memoryTopicSections(topic).map(({ title, sourceEventIds }) => ({ title, sourceEventCount: sourceEventIds.length }))
  const sections: typeof sectionIndex = []
  const overview: MemoryTopic['overview'] = []
  const sourceEventIds = topic.sourceEventIds.slice(0, 12)
  const result = (parts: MemoryTopic['overview'], selectedSections = sections) => ({
    ...summaryTopic, sourceEventIds, overview: parts,
    sections: selectedSections,
    totalSections: sectionIndex.length,
    omittedSections: sectionIndex.length - selectedSections.length,
    totalSourceEvents: topic.sourceEventIds.length,
    omittedSourceEvents: topic.sourceEventIds.length - sourceEventIds.length,
    omittedOverviewParagraphs: topic.overview.length - parts.length,
  })
  // The index is the route into Events even when no prose was generated.
  // Admit it first, with counts and the response envelope inside the budget.
  for (const section of sectionIndex) {
    if (estimateTokens(JSON.stringify({ ...envelope, topic: result(overview, [...sections, section]) })) > TOPIC_OVERVIEW_TOKEN_BUDGET) break
    sections.push(section)
  }
  for (const paragraph of topic.overview) {
    if (estimateTokens(JSON.stringify({ ...envelope, topic: result([...overview, paragraph]) })) <= TOPIC_OVERVIEW_TOKEN_BUDGET) overview.push(paragraph)
  }
  return result(overview)
}
