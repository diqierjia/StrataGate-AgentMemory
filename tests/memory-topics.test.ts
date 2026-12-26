import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  estimateTokens, memoryTopicEventFingerprint, StorageConflictError, StrataGate, TopicProjectionError, type MemoryTopic, type StrataGateSnapshot,
  type TopicProjectionContext, type TopicProjectionResult,
} from '@diqier/stratagate'
import { describe, expect, it, vi } from 'vitest'
import type { ResolvedConfig } from '../src/config.js'
import type { DshModelBridge } from '../src/llm.js'
import { StrataGateRuntime } from '../src/runtime.js'
import { SqliteStorage } from '@diqier/stratagate/sqlite'

interface SeedEvent {
  id: string
  title: string
  summary: string
  topic: string
}

interface TopicPage {
  namespace: string
  navigationOnly: true
  total: number
  offset: number
  nextOffset: number | null
  categories: Array<{ id: string; label: string; count: number }>
  topics: Array<Pick<MemoryTopic, 'id' | 'title' | 'description' | 'coverage' | 'isFallback'> & {
    category: string
    sourceEventCount: number
  }>
}

interface EventBatch {
  batchId: string
  evidenceRefs: string[]
  groups: Array<{ items: Array<{ id: string }> }>
}
const eventItems = (batch: EventBatch) => batch.groups.flatMap(group => group.items)

interface TopicEventBatch extends EventBatch {
  totalSourceEvents: number | null
  offset: number
  nextOffset: number | null
}

function makeSession(id: string, query = 'pnpm 部署', cwd = 'C:\\work\\memory-topics'): Session {
  return {
    id,
    header: { id, version: 0, createdAt: 0, cwd },
    snapshotEvents: () => [],
    eventAt: () => undefined,
    deriveMessages: () => [{
      id: `${id}-user`, role: 'user', content: [{ type: 'text', text: query }], source: { kind: 'user' },
    }],
  } as unknown as Session
}

function makeModels(): { models: DshModelBridge; topicCalls: ReturnType<typeof vi.fn> } {
  const topicCalls = vi.fn(async () => ({ topics: [] }))
  const models = {
    run: async <T>(_session: Session, operation: () => Promise<T>): Promise<T> => operation(),
    runDetached: async <T>(_sessionId: string, operation: () => Promise<T>): Promise<T> => operation(),
    // Read-path tests control projections explicitly; no background timer calls a real model.
    isReady: () => false,
    onAdaptersUpdated: () => () => {},
    summarizer: async () => ({ l0Title: '资料', l0Tags: [], l1Summary: '资料', l2Keypoints: [], shouldExtract: false }),
    extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
    graphProjector: async () => ({ reason: 'none', nodes: [], edges: [] }),
    topicProjector: topicCalls,
  } as unknown as DshModelBridge
  return { models, topicCalls }
}

function makeConfig(database: string, namespaceMode: 'session' | 'project' = 'session'): ResolvedConfig {
  return {
    database, namespaceMode, namespacePrefix: 'dsh', globalNamespace: 'global',
    blockTurnSize: 1, blockDecayLambda: 0.3, ingestSubagents: false, maxOutputTokens: 2048,
  }
}

async function seed(database: string, namespace: string, events: SeedEvent[], projectTopics = true): Promise<MemoryTopic[]> {
  const memory = await StrataGate.open({ database, namespace, blockTurnSize: 1 })
  try {
    await memory.appendTurn({ user: '历史资料来源', assistant: '已保存', threadId: 'historical-source' }, { deferDerivation: true })
    const block = memory.listBlocks()[0]!
    for (const event of events) await memory.addEvent({
      id: event.id, title: event.title, summary: event.summary,
      sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id],
    })
    if (projectTopics) {
      const byId = new Map(events.map((event) => [event.id, event]))
      while (true) {
        const context = await memory.claimNextTopicProjection()
        if (!context) break
        const groups = new Map<string, string[]>()
        for (const event of context.events) {
          const label = byId.get(event.id)!.topic
          groups.set(label, [...(groups.get(label) ?? []), event.id])
        }
        await memory.completeTopicProjection(context.jobId, {
          topics: [...groups].map(([title, sourceEventIds]) => ({
            ...(context.existingTopics.find((topic) => topic.title === title)?.id
              ? { topicId: context.existingTopics.find((topic) => topic.title === title)!.id }
              : {}),
            title, description: `包含${title}的讨论记录，需查看事件核实。`, sourceEventIds,
            overview: [{ kind: 'history' as const, text: `${title}记录过相关选择；当前状态需核实。`, sourceEventIds }],
          })),
        })
      }
    }
    expect(memory.listGraphNodes()).toHaveLength(0)
    return memory.listMemoryTopics()
  } finally {
    await memory.close()
  }
}

/** Simulate a namespace created by the released pre-topic writer. */
function removeLegacyTopicState(database: string, namespace: string): void {
  const legacy = new DatabaseSync(database)
  try { legacy.prepare('DELETE FROM memory_topic_state WHERE namespace = ?').run(namespace) }
  finally { legacy.close() }
}

function adoption(snapshot: StrataGateSnapshot | null): unknown {
  expect(snapshot).not.toBeNull()
  return {
    events: [...snapshot!.events, ...snapshot!.agentEvents].map((event) => ({
      id: event.id, mentions: event.weight.mentionCount, adoptedAt: event.weight.lastAdoptedTurn,
    })),
    receipts: snapshot!.usageReceipts,
  }
}

function manualWorker(runtime: StrataGateRuntime): { runBackgroundNamespace: (namespace: string) => Promise<void> } {
  const controlled = runtime as unknown as {
    backgroundWorkerTimer: ReturnType<typeof setTimeout> | undefined
    runBackgroundNamespace: (namespace: string) => Promise<void>
  }
  if (controlled.backgroundWorkerTimer) clearTimeout(controlled.backgroundWorkerTimer)
  controlled.backgroundWorkerTimer = undefined
  return controlled
}

const deploymentEvents: SeedEvent[] = [
  { id: 'event-pnpm', title: 'pnpm 部署决定', summary: '历史部署采用 pnpm。', topic: '部署与迁移' },
  { id: 'event-migration', title: 'pnpm 迁移计划', summary: 'pnpm 迁移只是计划，尚未确认完成。', topic: '部署与迁移' },
  { id: 'event-other', title: 'pnpm 另一个项目', summary: '另一个项目也讨论过 pnpm。', topic: '其他项目资料' },
]

describe('memory topic runtime boundaries', () => {
  it('discovers events without graph nodes and reads navigation without model calls or adoption', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-navigation-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-navigation')
    const { models, topicCalls } = makeModels()
    const runtime = new StrataGateRuntime(makeConfig(database), models)
    try {
      const namespace = runtime.namespaceFor(session)
      const topics = await seed(database, namespace, deploymentEvents)
      const before = adoption(await runtime.adminSnapshot(namespace))
      const rendered = await runtime.buildMemoryDirectory(session)
      expect(rendered).toContain('部署与迁移')
      expect(rendered).toMatch(/导航|navigation/iu)
      const page = await runtime.listTopics(session) as TopicPage
      expect(page).toMatchObject({ namespace, navigationOnly: true, total: topics.length })
      expect(page.topics.map((topic) => topic.title)).toContain('部署与迁移')
      expect(page).not.toHaveProperty('batchId')
      expect(page).not.toHaveProperty('evidenceRefs')
      const topic = page.topics.find((item) => item.title === '部署与迁移')!
      const expanded = await runtime.expandTopic(session, topic.id)
      expect(expanded).toMatchObject({
        namespace, navigationOnly: true,
        topic: { id: topic.id, sourceEventIds: expect.arrayContaining(['event-pnpm', 'event-migration']) },
        eventRetrieval: { tool: 'memory_search', kind: 'events', topic_id: topic.id },
      })
      expect(expanded).not.toHaveProperty('batchId')
      expect(expanded).not.toHaveProperty('evidenceRefs')
      // The existing automatic Event retrieval remains available beside the directory.
      expect(await runtime.buildAutoContext(session)).toContain('pnpm')
      expect(adoption(await runtime.adminSnapshot(namespace))).toEqual(before)
      expect(topicCalls).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reads section navigation on cold and active paths without model calls, database writes or adoption', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-directory-readonly-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('directory-readonly')
    const { models, topicCalls } = makeModels()
    const modelSpies = [vi.spyOn(models, 'summarizer'), vi.spyOn(models, 'extractor'), vi.spyOn(models, 'graphProjector')]
    const runtime = new StrataGateRuntime(makeConfig(database), models)
    manualWorker(runtime)
    const save = vi.spyOn(SqliteStorage.prototype, 'save')
    let reader: DatabaseSync | undefined
    try {
      const namespace = runtime.namespaceFor(session)
      await seed(database, namespace, deploymentEvents.slice(0, 2), false)
      const writer = await StrataGate.open({ database, namespace })
      try {
        const context = (await writer.claimNextTopicProjection())!
        const sources = context.events.map(({ id }) => id)
        await writer.completeTopicProjection(context.jobId, { topics: [{
          title: 'StrataGate', description: '系统开发与发布事项', sourceEventIds: sources,
          sections: [{ title: '缺陷排查与修复', sourceEventIds: [sources[0]!] },
            { title: '版本发布与安装', sourceEventIds: [sources[1]!] }],
          overview: [{ kind: 'history', title: '缺陷排查与修复', text: '临时排查正文不应注入', sourceEventIds: [sources[0]!] }],
        }] })
      } finally { await writer.close() }
      reader = new DatabaseSync(database, { readOnly: true })
      const version = () => reader!.prepare('PRAGMA data_version').get()
      for (const active of [false, true]) {
        if (active) await runtime.listTopics(session)
        const before = await runtime.adminSnapshot(namespace)
        const previousVersion = version()
        save.mockClear()
        const rendered = await runtime.buildMemoryDirectory(session)
        expect(rendered).toContain('# StrataGate')
        expect(rendered).toContain('系统开发与发布事项')
        expect(rendered).toContain('## 缺陷排查与修复')
        expect(rendered).toContain('## 版本发布与安装')
        expect(await runtime.buildMemoryDirectory(session)).toBe(rendered)
        expect(version()).toEqual(previousVersion)
        expect(save).not.toHaveBeenCalled()
        expect(await runtime.adminSnapshot(namespace)).toEqual(before)
        expect(adoption(await runtime.adminSnapshot(namespace))).toEqual(adoption(before))
        expect(topicCalls).not.toHaveBeenCalled()
        for (const spy of modelSpies) expect(spy).not.toHaveBeenCalled()
      }
      const before = version()
      expect(await runtime.buildMemoryDirectory(makeSession('unknown-directory'))).toContain('其他有记忆的工作区')
      expect(version()).toEqual(before)
      // A pre-topic namespace stays pre-topic: reading must not persist bootstrap/migration state.
      removeLegacyTopicState(database, namespace)
      const legacyVersion = version()
      const legacyRuntime = new StrataGateRuntime(makeConfig(database), models)
      manualWorker(legacyRuntime)
      try { expect(await legacyRuntime.buildMemoryDirectory(session)).toContain('pnpm') }
      finally { await legacyRuntime.close() }
      expect(version()).toEqual(legacyVersion)
      expect(reader.prepare('SELECT namespace FROM memory_topic_state WHERE namespace = ?').get(namespace)).toBeUndefined()
    } finally {
      save.mockRestore()
      for (const spy of modelSpies) spy.mockRestore()
      reader?.close()
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('limits topic retrieval to its Event sources and retains the existing assessment/adoption gate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-evidence-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-evidence')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      const topics = await seed(database, namespace, deploymentEvents)
      const topic = topics.find((item) => item.title === '部署与迁移')!
      const before = (await runtime.adminSnapshot(namespace))!
      const batch = await runtime.searchEvents(session, 'pnpm', { topicId: topic.id }) as EventBatch
      expect(new Set(eventItems(batch).map(({ id }) => id))).toEqual(new Set(['event-pnpm', 'event-migration']))
      expect(batch.evidenceRefs.every((ref) => ref.startsWith('event:'))).toBe(true)
      expect(batch.evidenceRefs).not.toContain(`topic:${topic.id}`)
      await expect(runtime.recordUse(session, 'premature', batch.evidenceRefs, batch.batchId)).rejects.toThrow()
      await runtime.assess(session, {
        verdict: 'sufficient', evidence_refs: ['event:event-pnpm'],
        fit: '原事件记录了选择。', missing: '', next_strategy: 'answer',
      }, batch.batchId)
      await runtime.recordUse(session, 'selected-event', ['event:event-pnpm'], batch.batchId)
      const after = (await runtime.adminSnapshot(namespace))!
      const mentions = (snapshot: StrataGateSnapshot, id: string) => snapshot.events.find((event) => event.id === id)!.weight.mentionCount
      expect(mentions(after, 'event-pnpm')).toBe(mentions(before, 'event-pnpm') + 1)
      expect(mentions(after, 'event-migration')).toBe(mentions(before, 'event-migration'))
      expect(mentions(after, 'event-other')).toBe(mentions(before, 'event-other'))
      await expect(runtime.searchEvents(session, 'pnpm', { topicId: 'missing-topic' })).rejects.toThrow()
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('refreshes another connection\'s forgotten source before exposing directory titles, descriptions or overviews', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-forgetting-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-forgetting', '普通资料')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      const topics = await seed(database, namespace, [
        { id: 'secret', title: '私密代号海棠', summary: '海棠是私密来源。', topic: '海棠私密资料' },
        { id: 'public', title: '普通部署资料', summary: '普通部署资料仍可查看。', topic: '海棠私密资料' },
      ])
      const id = topics[0]!.id
      expect(await runtime.buildMemoryDirectory(session)).toContain('海棠')
      await runtime.expandTopic(session, id)
      const other = await StrataGate.open({ database, namespace })
      try { await other.forgetEvent('secret') } finally { await other.close() }
      expect(JSON.stringify((await runtime.adminSnapshot(namespace))!.memoryTopicState)).not.toContain('海棠')
      const adminEntries = await runtime.adminSnapshotEntries()
      expect(JSON.stringify(adminEntries.find((entry) => entry.namespace === namespace)!.snapshot.memoryTopicState)).not.toContain('海棠')
      expect(await runtime.buildMemoryDirectory(session)).not.toContain('海棠')
      const page = await runtime.listTopics(session) as TopicPage
      expect(JSON.stringify(page)).not.toContain('海棠')
      const expanded = await runtime.expandTopic(session, id)
      expect(JSON.stringify(expanded)).not.toContain('海棠')
      expect(expanded).toMatchObject({ topic: { sourceEventIds: ['public'], overview: [], isFallback: true } })
      expect((await runtime.listTopics(session, { query: '海棠' }) as TopicPage).topics).toEqual([])
      const forgottenAll = await StrataGate.open({ database, namespace })
      try { await forgottenAll.forgetEvent('public') } finally { await forgottenAll.close() }
      expect((await runtime.listTopics(session) as TopicPage).topics).toEqual([])
      await expect(runtime.expandTopic(session, id)).rejects.toThrow()
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('isolates equal Event ids and cached topics between project namespaces', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-isolation-'))
    const database = join(directory, 'memory.db')
    const runtime = new StrataGateRuntime(makeConfig(database, 'project'), makeModels().models)
    const first = makeSession('first', '项目资料', 'C:\\work\\project-a')
    const second = makeSession('second', '项目资料', 'C:\\work\\project-b')
    try {
      const firstNamespace = runtime.namespaceFor(first)
      const secondNamespace = runtime.namespaceFor(second)
      expect(firstNamespace).not.toBe(secondNamespace)
      const firstTopics = await seed(database, firstNamespace, [
        { id: 'same-id', title: '甲项目资料', summary: '甲项目私有内容。', topic: '甲项目主题' },
      ])
      await seed(database, secondNamespace, [
        { id: 'same-id', title: '乙项目资料', summary: '乙项目私有内容。', topic: '乙项目主题' },
      ])
      expect(await runtime.buildMemoryDirectory(first)).toContain('甲项目主题')
      expect(await runtime.buildMemoryDirectory(second)).not.toContain('甲项目主题')
      expect(JSON.stringify(await runtime.listTopics(second))).toContain('乙项目主题')
      expect(await runtime.expandTopic(second, firstTopics[0]!.id)).toMatchObject({ namespace: firstNamespace })
      const crossTopic = await runtime.searchEvents(second, '项目', { topicId: firstTopics[0]!.id }) as EventBatch
      expect(eventItems(crossTopic).map(event => event.id)).toContain('same-id')
      await expect(runtime.searchEvents(second, '项目', { topicId: firstTopics[0]!.id, scope: 'current' })).rejects.toThrow('Unknown or unavailable memory topic')

      runtime.applyLiveDefaultSearchScope('current')
      await expect(runtime.searchEvents(second, '项目', { topicId: firstTopics[0]!.id })).rejects.toThrow('Unknown or unavailable memory topic')
      const explicitAllTopic = await runtime.searchEvents(second, '项目', { topicId: firstTopics[0]!.id, scope: 'all' }) as EventBatch
      expect(eventItems(explicitAllTopic).map(event => event.id)).toContain('same-id')
      const explicitWorkspaceTopic = await runtime.searchEvents(second, '项目', { topicId: firstTopics[0]!.id, workspace: firstNamespace }) as EventBatch
      expect(eventItems(explicitWorkspaceTopic).map(event => event.id)).toContain('same-id')
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('bounds the default directory and exposes every omitted topic through pagination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-pagination-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-pagination', '目录')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      const events = Array.from({ length: 65 }, (_, index) => ({
        id: `entry-${index}`, title: `资料 ${index}`, summary: `讨论资料 ${index} 的历史选择。`,
        topic: `主题 ${index} ${'有来源的资料覆盖说明'.repeat(5)}`,
      }))
      await seed(database, namespace, events)
      const rendered = await runtime.buildMemoryDirectory(session)
      expect(estimateTokens(rendered)).toBeLessThanOrEqual(2_000)
      expect(rendered).toMatch(/软预算|memory_search/u)
      const collected = new Set<string>()
      let offset = 0
      for (let pages = 0; pages < 15; pages += 1) {
        const page = await runtime.listTopics(session, { offset, limit: 7 }) as TopicPage
        expect(page.total).toBe(events.length)
        expect(page.topics.length).toBeLessThanOrEqual(7)
        for (const topic of page.topics) {
          expect(collected.has(topic.id)).toBe(false)
          collected.add(topic.id)
        }
        if (page.nextOffset === null) break
        expect(page.nextOffset).toBeGreaterThan(offset)
        offset = page.nextOffset
      }
      expect(collected.size).toBe(events.length)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('paginates every source of a large topic and keeps later pages stable after adoption', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-event-pages-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-event-pages', '查看主题')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      const events = Array.from({ length: 25 }, (_, index) => ({
        id: `topic-source-${index}`, title: `部署记录 ${index}`, summary: `部署历史记录 ${index}。`, topic: '完整部署历史',
      }))
      const [topic] = await seed(database, namespace, events)
      const first = await runtime.searchEvents(session, '', { topicId: topic!.id, offset: 0, limit: 20 }) as TopicEventBatch
      expect(first).toMatchObject({ totalSourceEvents: 25, offset: 0, nextOffset: 20 })
      expect(eventItems(first)).toHaveLength(20)
      const secondBefore = await runtime.searchEvents(session, '', { topicId: topic!.id, offset: 20, limit: 20 }) as TopicEventBatch
      expect(secondBefore).toMatchObject({ totalSourceEvents: 25, offset: 20, nextOffset: null })
      expect(eventItems(secondBefore)).toHaveLength(5)
      expect(new Set([...eventItems(first), ...eventItems(secondBefore)].map(({ id }) => id)).size).toBe(25)
      await runtime.assess(session, {
        verdict: 'sufficient', evidence_refs: [first.evidenceRefs[0]!],
        fit: '采用这一原始事件。', missing: '', next_strategy: 'answer',
      }, first.batchId)
      await runtime.recordUse(session, 'first-page-adoption', [first.evidenceRefs[0]!], first.batchId)
      const secondAfter = await runtime.searchEvents(session, '', { topicId: topic!.id, offset: 20, limit: 20 }) as TopicEventBatch
      expect(eventItems(secondAfter).map(({ id }) => id)).toEqual(eventItems(secondBefore).map(({ id }) => id))
      const firstAfter = await runtime.searchEvents(session, '', { topicId: topic!.id, offset: 0, limit: 20 }) as TopicEventBatch
      expect(eventItems(firstAfter).map(({ id }) => id)).toEqual(eventItems(first).map(({ id }) => id))
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('exposes summary-free sections through the actual Agent expand path without full memberships', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-section-index-'));
    const database = join(directory, 'memory.db'); const session = makeSession('topic-section-index');
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models);
    try {
      const namespace = runtime.namespaceFor(session); await seed(database, namespace, deploymentEvents.slice(0, 2), false);
      const writer = await StrataGate.open({ database, namespace }); let topicId: string;
      try {
        const context = (await writer.claimNextTopicProjection())!; const sources = context.events.map(({ id }) => id);
        topicId = (await writer.completeTopicProjection(context.jobId, { topics: [{ title: '学术背景', description: '学术资料',
          sourceEventIds: sources, overview: [], sections: [
            { title: '研究方向', sourceEventIds: [sources[0]!] }, { title: '教育背景', sourceEventIds: [sources[1]!] },
          ],
        }] })).topicIds[0]!;
      } finally { await writer.close(); }
      const expanded = await runtime.expandTopic(session, topicId) as { topic: {
        overview: unknown[]; sections: Array<{ title: string; sourceEventCount: number }>; totalSections: number; omittedSections: number;
      } };
      expect(expanded.topic.overview).toEqual([]);
      expect(expanded.topic.sections).toEqual([{ title: '研究方向', sourceEventCount: 1 }, { title: '教育背景', sourceEventCount: 1 }]);
      expect(expanded.topic.totalSections).toBe(2); expect(expanded.topic.omittedSections).toBe(0);
      expect(expanded.topic.sections.every((section) => !('sourceEventIds' in section))).toBe(true);
      expect(estimateTokens(JSON.stringify(expanded))).toBeLessThanOrEqual(2_400);
    } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('bounds the whole expanded response and reports omitted overview paragraphs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-expanded-budget-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-expanded-budget')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      await seed(database, namespace, [deploymentEvents[0]!], false)
      const writer = await StrataGate.open({ database, namespace })
      let topicId: string
      try {
        const context = (await writer.claimNextTopicProjection())!
        const sourceEventIds = context.events.map(({ id }) => id)
        const result = await writer.completeTopicProjection(context.jobId, {
          topics: [{
            title: '主题'.repeat(60), description: '范围'.repeat(200), sourceEventIds,
            overview: Array.from({ length: 8 }, (_, index) => ({
              kind: 'scope' as const, text: `${index} ${'资料覆盖'.repeat(149)}`, sourceEventIds,
            })),
          }],
        })
        topicId = result.topicIds[0]!
      } finally { await writer.close() }
      const expanded = await runtime.expandTopic(session, topicId) as {
        topic: { overview: unknown[]; omittedOverviewParagraphs: number }
      }
      expect(estimateTokens(JSON.stringify(expanded))).toBeLessThanOrEqual(2_400)
      expect(expanded.topic.omittedOverviewParagraphs).toBeGreaterThan(0)
      expect(expanded.topic.overview.length + expanded.topic.omittedOverviewParagraphs).toBe(8)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('hides agent-dependent topic prose even when the model claims only passive sources', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-disabled-agent-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-disabled-agent')
    const runtime = new StrataGateRuntime({ ...makeConfig(database), agentMemoryRetrievalWeight: 0 }, makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      await seed(database, namespace, [deploymentEvents[0]!], false)
      const worker = await StrataGate.open({ database, namespace })
      try {
        const recorded = await worker.recordAgentEvent({
          content: '个人特别偏好海棠编辑器', category: 'preference', threadId: 'historical-source',
        })
        expect(recorded.eventId).toBeDefined()
        const context = await worker.claimNextTopicProjection()
        expect(context).not.toBeNull()
        expect(context!.events.map(({ id }) => id)).toContain(recorded.eventId)
        const sourceEventIds = ['event-pnpm']
        await worker.completeTopicProjection(context!.jobId, {
          topics: [{
            title: '海棠与部署混合资料', description: '海棠编辑器偏好及部署记录。', sourceEventIds,
            overview: [{ kind: 'history', text: '曾记录海棠偏好和 pnpm 部署。', sourceEventIds }],
          }, {
            title: '海棠偏好', description: '包含编辑器偏好。', sourceEventIds: [recorded.eventId!],
            overview: [{ kind: 'history', text: '曾记录海棠编辑器偏好。', sourceEventIds: [recorded.eventId!] }],
          }],
        })
      } finally { await worker.close() }
      const before = adoption(await runtime.adminSnapshot(namespace))
      expect(await runtime.buildMemoryDirectory(session)).not.toContain('海棠')
      const page = await runtime.listTopics(session) as TopicPage
      expect(JSON.stringify(page)).not.toContain('海棠')
      expect(page.topics).toEqual([expect.objectContaining({ isFallback: true, sourceEventCount: 1 })])
      const expanded = await runtime.expandTopic(session, page.topics[0]!.id)
      expect(expanded).toMatchObject({ topic: { sourceEventIds: ['event-pnpm'], overview: [], isFallback: true } })
      expect(JSON.stringify(expanded)).not.toContain('海棠')
      expect(adoption(await runtime.adminSnapshot(namespace))).toEqual(before)
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps pending and failed projections discoverable through fallback entries and ordinary Event search', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-fallback-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-fallback')
    const { models, topicCalls } = makeModels()
    const runtime = new StrataGateRuntime(makeConfig(database), models)
    try {
      const namespace = runtime.namespaceFor(session)
      await seed(database, namespace, [deploymentEvents[0]!], false)
      const worker = await StrataGate.open({ database, namespace })
      try {
        const context = await worker.claimNextTopicProjection()
        expect(context).not.toBeNull()
        await worker.failTopicProjection(context!.jobId, new Error('模拟模型失败'))
      } finally { await worker.close() }
      const before = adoption(await runtime.adminSnapshot(namespace))
      const page = await runtime.listTopics(session) as TopicPage
      expect(page.topics).toEqual([expect.objectContaining({ isFallback: true, sourceEventCount: 1 })])
      expect(await runtime.buildMemoryDirectory(session)).toContain('pnpm 部署决定')
      const batch = await runtime.searchEvents(session, 'pnpm') as EventBatch
      expect(eventItems(batch).map(({ id }) => id)).toEqual(['event-pnpm'])
      expect(adoption(await runtime.adminSnapshot(namespace))).toEqual(before)
      expect(topicCalls).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reads a pre-topic schema-12 database before any writer migration and keeps its original Events', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-old-schema-'))
    const database = join(directory, 'memory.db')
    const session = makeSession('topic-old-schema')
    const runtime = new StrataGateRuntime(makeConfig(database), makeModels().models)
    try {
      const namespace = runtime.namespaceFor(session)
      await seed(database, namespace, [deploymentEvents[0]!], false)
      const legacy = new DatabaseSync(database)
      try {
        // This table did not exist in the previously released schema 12.
        legacy.exec('DROP TABLE memory_topic_state')
      } finally { legacy.close() }
      const before = (await runtime.adminSnapshot(namespace))!
      expect(before.events.map(({ id }) => id)).toEqual(['event-pnpm'])
      expect((await runtime.adminSnapshotEntries()).find((entry) => entry.namespace === namespace)?.snapshot.events)
        .toEqual(before.events)
      expect(await runtime.buildMemoryDirectory(session)).toContain('pnpm 部署决定')
      const after = (await runtime.adminSnapshot(namespace))!
      expect(after.events).toEqual(before.events)
      expect(after.blocks.flatMap(({ l5Raw }) => l5Raw)).toEqual(before.blocks.flatMap(({ l5Raw }) => l5Raw))
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })


  it('keeps legacy topicProjector retired during background namespace polling while preserving search and directory.md', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stratagate-topic-retired-'))
    const database = join(directory, 'memory.db')
    const namespace = 'dsh:project:retired-topic-projector'
    const topicProjector = vi.fn(async () => ({ topics: [] }))
    const runtime = new StrataGateRuntime(makeConfig(database), {
      ...makeModels().models, isReady: () => true, topicProjector,
    } as unknown as DshModelBridge)
    const worker = manualWorker(runtime)
    try {
      await seed(database, namespace, Array.from({ length: 15 }, (_, index) => ({
        id: `offline-${index}`, title: `pnpm 部署记录 ${index}`, summary: `部署选择记录 ${index}。`, topic: '长期部署主题',
      })), false)
      await worker.runBackgroundNamespace(namespace)
      await worker.runBackgroundNamespace(namespace)
      expect(topicProjector).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
